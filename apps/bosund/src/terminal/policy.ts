import { isDeviceId, isProjectId } from "@bosun/identity";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type TerminalAccess = () => ReadonlyMap<string, ReadonlySet<string>>;
type TerminalPolicyMode = "account" | "disabled";

export interface LocalTerminalPolicy {
  localOverride: TerminalPolicyMode | null;
  machineFence: number;
  vetoes: ReadonlyMap<string, ReadonlySet<string>>;
  vetoFences: ReadonlyMap<string, ReadonlyMap<string, number>>;
}

interface TerminalVeto {
  active: boolean;
  fence: number;
}

interface StoredLocalPolicy {
  localOverride: TerminalPolicyMode | null;
  machineFence: number;
  vetoes: Map<string, Map<string, TerminalVeto>>;
}

const MAX_POLICY_BYTES = 64 * 1024;

function readPolicyFile<T>(path: string, empty: () => T, parse: (value: unknown) => T): T {
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd: number;
    try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty();
      throw new Error("无法读取终端授权文件");
    }
    try {
      const stat = fstatSync(fd);
      // An atomic update can unlink the file between open and fstat. Read its replacement.
      if (stat.nlink === 0) continue;
      if (!stat.isFile() || stat.uid !== process.geteuid?.() || stat.nlink !== 1 ||
          (stat.mode & 0o077) !== 0 || stat.size > MAX_POLICY_BYTES) throw new Error();
      const bytes = Buffer.alloc(stat.size + 1);
      if (readSync(fd, bytes, 0, bytes.length, 0) !== stat.size) throw new Error();
      return parse(JSON.parse(bytes.toString("utf8", 0, stat.size)));
    } catch {
      throw new Error("终端授权文件的权限或格式不正确");
    } finally {
      closeSync(fd);
    }
  }
  throw new Error("终端授权文件正在更新，请重试");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function loadTerminalAccess(path: string): Map<string, Set<string>> {
  return readPolicyFile(path, () => new Map(), value => {
    if (!isObject(value)) throw new Error();
    const policy = new Map<string, Set<string>>();
    for (const [project, clients] of Object.entries(value)) {
      if (!isProjectId(project) || !Array.isArray(clients) || !clients.every(isDeviceId)) throw new Error();
      policy.set(project, new Set<string>(clients));
    }
    return policy;
  });
}

function loadLocalTerminalPolicy(path: string): StoredLocalPolicy {
  return readPolicyFile<StoredLocalPolicy>(path, () => ({ localOverride: null, machineFence: 0, vetoes: new Map() }), value => {
    if (!isObject(value) || Object.keys(value).length !== 4) throw new Error();
    const { version, localOverride, machineFence, vetoes } = value;
    if (version !== 1 || (localOverride !== null && localOverride !== "account" && localOverride !== "disabled") ||
        !isCounter(machineFence) || !isObject(vetoes)) throw new Error();
    const byProject = new Map<string, Map<string, TerminalVeto>>();
    for (const [project, entries] of Object.entries(vetoes)) {
      if (!isProjectId(project) || !isObject(entries)) throw new Error();
      const byDevice = new Map<string, TerminalVeto>();
      for (const [device, entry] of Object.entries(entries)) {
        if (!isDeviceId(device) || !isObject(entry) || Object.keys(entry).length !== 2 ||
            typeof entry.active !== "boolean" || !isCounter(entry.fence) || entry.fence === 0) throw new Error();
        byDevice.set(device, { active: entry.active, fence: entry.fence });
      }
      byProject.set(project, byDevice);
    }
    return { localOverride, machineFence, vetoes: byProject };
  });
}

/** Missing local policy inherits the saved preference. Invalid local policy must fail closed. */
export function readLocalTerminalPolicy(path: string): LocalTerminalPolicy | undefined {
  try {
    const { localOverride, machineFence, vetoes: byProject } = loadLocalTerminalPolicy(path);
    const vetoes = new Map<string, Set<string>>();
    const vetoFences = new Map<string, Map<string, number>>();
    for (const [project, entries] of byProject) {
      const active = new Set<string>();
      const fences = new Map<string, number>();
      for (const [device, entry] of entries) {
        if (entry.active) active.add(device);
        fences.set(device, entry.fence);
      }
      if (active.size) vetoes.set(project, active);
      vetoFences.set(project, fences);
    }
    return { localOverride, machineFence, vetoes, vetoFences };
  } catch {
    return undefined;
  }
}

function advanceFence(fence: number): number {
  if (fence === Number.MAX_SAFE_INTEGER) throw new Error("终端策略版本已满");
  return fence + 1;
}

/** Caller holds the operator lock and serializes the saved preference read with signed writes. */
export function setLocalTerminalOverride(path: string, override: TerminalPolicyMode | null, preference: TerminalPolicyMode): void {
  const policy = loadLocalTerminalPolicy(path);
  if (policy.localOverride === override) return;
  if ((policy.localOverride ?? preference) === "account" && (override ?? preference) === "disabled") {
    policy.machineFence = advanceFence(policy.machineFence);
  }
  policy.localOverride = override;
  writeLocalTerminalPolicy(path, policy);
}

/** Only the operator CLI may change a veto. Clearing it retains the last withdrawal fence. */
export function setLocalTerminalVeto(path: string, project: string, device: string, active: boolean): void {
  if (!isProjectId(project) || !isDeviceId(device)) throw new Error("项目或设备 ID 无效");
  const policy = loadLocalTerminalPolicy(path);
  const entries = policy.vetoes.get(project) ?? new Map<string, TerminalVeto>();
  const previous = entries.get(device);
  if ((previous?.active ?? false) === active) return;
  const fence = previous?.fence ?? 0;
  entries.set(device, { active, fence: active ? advanceFence(fence) : fence });
  policy.vetoes.set(project, entries);
  writeLocalTerminalPolicy(path, policy);
}

function writeLocalTerminalPolicy(path: string, policy: StoredLocalPolicy): void {
  const vetoes = Object.fromEntries(Array.from(policy.vetoes, ([project, entries]) => [project, Object.fromEntries(entries)]));
  writePolicyFile(path, { version: 1, localOverride: policy.localOverride, machineFence: policy.machineFence, vetoes });
}

/** This file is local to the writer. An absent, unsafe or invalid file grants no access. */
export function readTerminalAccess(path: string): ReturnType<TerminalAccess> {
  try { return loadTerminalAccess(path); }
  catch { return new Map(); }
}

/** Caller holds the enrollment operator lock, including while checking the grant target. */
export function changeTerminalAccess(path: string, project: string, device: string, allow: boolean): void {
  if (!isProjectId(project) || !isDeviceId(device)) throw new Error("项目或设备 ID 无效");
  const policy = loadTerminalAccess(path);
  const devices = policy.get(project) ?? new Set<string>();
  if (devices.has(device) === allow) return;
  if (allow) devices.add(device);
  else devices.delete(device);
  if (devices.size) policy.set(project, devices);
  else policy.delete(project);
  writeTerminalAccess(path, policy);
}

/** Caller holds the operator lock and has verified that the legacy project is unpinned. */
export function clearTerminalProjectAccess(path: string, project: string): void {
  if (!isProjectId(project)) throw new Error("项目 ID 无效");
  const policy = loadTerminalAccess(path);
  if (policy.delete(project)) writeTerminalAccess(path, policy);
}

function writeTerminalAccess(path: string, policy: Map<string, Set<string>>): void {
  writePolicyFile(path, Object.fromEntries(Array.from(policy, ([id, clients]) => [id, [...clients]])));
}

function writePolicyFile(path: string, data: object): void {
  const bytes = JSON.stringify(data) + "\n";
  if (Buffer.byteLength(bytes) > MAX_POLICY_BYTES) throw new Error("终端授权清单已满");

  const staged = `${path}.${crypto.randomUUID()}.tmp`;
  const fd = openSync(staged, "wx", 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(staged, path);
    const dir = openSync(dirname(path), "r");
    try { fsyncSync(dir); } finally { closeSync(dir); }
  } finally {
    rmSync(staged, { force: true });
  }
}
