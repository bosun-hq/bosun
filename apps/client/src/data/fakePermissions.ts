// An in-memory PermissionSource for tests and the demo source: every machine advertises the full set.
import type { MachineId } from "./types";
import type { ManagedPermissionRule, PermissionCaps, PermissionMode, PermissionRule, PermissionSource, RuleInput } from "./permissions";

const FULL: PermissionCaps = {
  modes: ["read_only", "approval_required", "auto_edit", "full_access"],
  scopes: ["once", "session", "project", "machine"], rules: true, cap: "full_access",
};

export function createFakePermissions(machines: readonly MachineId[], seed: readonly ManagedPermissionRule[] = []): PermissionSource & {
  /** Test hook: replace what a machine advertises (null: unknown). Applies to every runtime. */
  setCaps(machine: MachineId, caps: PermissionCaps | null): void;
  /** Test hook: the mode a thread was last set to. */
  modeOf(thread: string): PermissionMode | undefined;
  /** Test hook: make the next setMode reject as busy. */
  busy: { value: boolean };
} {
  const caps = new Map<MachineId, PermissionCaps | null>(machines.map((m) => [m, FULL]));
  const modes = new Map<string, PermissionMode>();
  const busy = { value: false };
  let rules = [...seed];
  let next = 1;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((listener) => listener());
  return {
    busy,
    caps: (machine) => caps.get(machine) ?? null,
    setCaps(machine, value) { caps.set(machine, value); emit(); },
    modeOf: (thread) => modes.get(thread),
    async rules(machine) { return { rules: rules.filter((rule) => rule.machine === machine), next: null }; },
    async editRule(machine, input: RuleInput, replace) {
      const existing = replace && rules.find((rule) => rule.id === replace.rule && rule.machine === machine);
      if (replace && !existing) throw Object.assign(new Error("unknown_rule"), { code: "unknown_rule" });
      // Remembered approvals and derived MCP trust are never edited by a client.
      if (existing && "kind" in existing) throw Object.assign(new Error("not_editable"), { code: "not_editable" });
      if (existing && existing.revision !== replace!.revision) throw Object.assign(new Error("stale_rule"), { code: "stale_rule" });
      const rule = {
        ...input, id: existing?.id ?? `rule_${next++}`, revision: (existing?.revision ?? 0) + 1, machine,
        source: { device: "fake-device", at: Date.now() },
      } as PermissionRule;
      rules = existing ? rules.map((r) => (r === existing ? rule : r)) : [...rules, rule];
      emit();
      return rule;
    },
    async revoke(machine, id, revision) {
      const existing = rules.find((rule) => rule.id === id && rule.machine === machine);
      if (!existing) throw Object.assign(new Error("unknown_rule"), { code: "unknown_rule" });
      if (existing.revision !== revision) throw Object.assign(new Error("stale_rule"), { code: "stale_rule" });
      rules = rules.filter((rule) => rule !== existing);
      emit();
    },
    async setMode(_machine, thread, mode) {
      if (busy.value) throw Object.assign(new Error("busy"), { code: "busy" });
      modes.set(thread, mode);
      emit();
      return mode;
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
