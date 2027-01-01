/** Machines that the server rents for this account. Only accounts that its operator allowed have them (protocol §11.8.2). */
export const CLOUD_MACHINES_PATH = "/v0/cloud-machines";

export type CloudAgent = "claude" | "codex";
export type CloudMachineState = "starting" | "running" | "sleeping" | "failed" | "deleting" | "unknown";
export type CloudMachineOperation = "list" | "create" | "start" | "stop" | "delete";
export interface CloudMachine {
  agent: CloudAgent;
  name: string;
  state: CloudMachineState;
  /** Why it failed, or why the last change to it did. */
  error?: string;
  /** Its device in the account, once it signed in. */
  device?: string;
}
export interface CloudMachineList { agents: CloudAgent[]; machines: CloudMachine[] }

export interface CloudMachinesPort {
  /** Resolves to nothing when this account cannot have such machines, or when the server has none. */
  list(): Promise<CloudMachineList | undefined>;
  change(operation: Exclude<CloudMachineOperation, "list">, agent: CloudAgent): Promise<CloudMachineList>;
}

export const CLOUD_AGENT_NAMES: Record<CloudAgent, string> = { claude: "Claude Code", codex: "Codex" };
const STATES: readonly string[] = ["starting", "running", "sleeping", "failed", "deleting", "unknown"] satisfies CloudMachineState[];
const ERRORS: Record<string, string> = {
  exists: "这个 Sandbox 已经创建过了。",
  full: "Sandbox 的名额已满，请联系管理员。",
  busy: "它正在处理上一个操作，请稍后再试。",
  unavailable: "Sandbox 服务的配置有变动，请联系管理员。",
  no_machine: "这个 Sandbox 已经不在了。",
  interrupted: "创建中断了，请重试。",
  limited: "Sandbox 服务给不了足够的内存或数据盘，请联系管理员。",
  join_failed: "Sandbox 已启动，但没能接入你的账号。请保持 Bosun 打开，然后重试。",
  start_failed: "没能启动，请重试。",
  stop_failed: "没能休眠，请重试。",
  start_timeout: "启动超时，请重试。",
  unreachable: "暂时连不上 Sandbox 服务，请稍后重试。",
  rate_limited: "操作太频繁，请稍后再试。",
  refused: "Sandbox 服务拒绝了请求，请联系管理员。",
  lost: "这个 Sandbox 已经不存在了。删除后可以重新创建。",
  delete_failed: "没能删除，服务器会自动重试。",
};
export const cloudMachineError = (code: string): string => ERRORS[code] ?? "操作没有完成，请重试。";

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? value as Record<string, unknown> : {};
const isAgent = (value: unknown): value is CloudAgent => value === "claude" || value === "codex";

function readList(raw: unknown): CloudMachineList {
  const { agents, machines } = record(raw);
  return {
    agents: Array.isArray(agents) ? agents.filter(isAgent) : [],
    machines: (Array.isArray(machines) ? machines.map(record) : []).flatMap(({ agent, name, state, error, device }) => isAgent(agent) ? [{
      agent, name: typeof name === "string" ? name : CLOUD_AGENT_NAMES[agent],
      state: STATES.includes(state as string) ? state as CloudMachineState : "unknown" as const,
      ...(typeof error === "string" && { error }), ...(typeof device === "string" && { device }),
    }] : []),
  };
}

/** `send` posts one request that this device signed. */
export function cloudMachinesPort(send: (request: { op: CloudMachineOperation; agent?: CloudAgent }) => Promise<{ status: number; body: unknown }>): CloudMachinesPort {
  return {
    async list() {
      const { status, body } = await send({ op: "list" });
      if (status === 404) return undefined;
      if (status !== 200) throw new Error(cloudMachineError(String(record(body).code)));
      return readList(body);
    },
    async change(op, agent) {
      const { status, body } = await send({ op, agent });
      if (status !== 200) throw new Error(cloudMachineError(status === 404 ? "unavailable" : String(record(body).code)));
      return readList(body);
    },
  };
}
