import { commandDigest } from "@bosun/protocol";
import type { ApprovalItem } from "./types";

type Endpoint = { readonly host: string; readonly port: number; readonly protocol?: string };
export type NetworkApproval = { readonly endpoint: Endpoint; readonly actionHash: string } | {
  readonly endpoint?: undefined;
  readonly hosts: readonly string[];
  readonly ports: readonly number[];
  readonly ambiguous: boolean;
  readonly protocol?: string;
};

const validHost = (host: unknown): host is string =>
  typeof host === "string" && host.length > 0 && !/[\s\p{Cc}\p{Cf}]/u.test(host);
const validPort = (port: unknown): port is number =>
  typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;

/** The action lists hosts and ports separately. Only the single-host, single-port shape establishes a pair. */
export function projectNetworkApproval(action: Record<string, unknown>): NetworkApproval {
  const { hosts, ports, network } = action;
  const details = network && typeof network === "object" && !Array.isArray(network)
    ? network as Record<string, unknown> : {};
  const { host: boundHost, port: boundPort, protocol: rawProtocol } = details;
  const protocol = typeof rawProtocol === "string" && /^[a-z][a-z0-9+._-]*$/i.test(rawProtocol)
    ? rawProtocol : undefined;
  if (Array.isArray(hosts) && hosts.length === 1 && validHost(hosts[0]) &&
      Array.isArray(ports) && ports.length === 1 && validPort(ports[0]) &&
      (boundHost === undefined || boundHost === hosts[0]) &&
      (boundPort === undefined || boundPort === ports[0]) &&
      (rawProtocol === undefined || protocol)) {
    return {
      endpoint: { host: hosts[0], port: ports[0], ...(protocol && { protocol }) },
      actionHash: commandDigest(action),
    };
  }
  const knownHosts = Array.isArray(hosts) ? hosts.filter(validHost) : [];
  const knownPorts = Array.isArray(ports) ? ports.filter(validPort) : [];
  const ambiguous = knownHosts.length > 0 && knownPorts.length > 0 &&
    (knownHosts.length > 1 || knownPorts.length > 1);
  return { hosts: knownHosts, ports: knownPorts, ambiguous, ...(protocol && { protocol }) };
}

export function formatNetworkEndpoint({ host, port, protocol }: Endpoint): string {
  const address = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const endpoint = `${address}:${port}`;
  return protocol ? `${protocol} ${endpoint}` : endpoint;
}

export function networkApprovalLines(item: ApprovalItem): string[] {
  const network = item.network;
  if (network?.endpoint) return [formatNetworkEndpoint(network.endpoint)];

  const hosts = network?.hosts ?? item.hosts ?? (item.target?.kind === "network" ? item.target.hosts : []);
  const ports = network?.ports ?? [];
  return [
    ...(hosts.length ? [`主机：${hosts.join("、")}`] : []),
    ...(ports.length ? [`端口：${ports.join("、")}`] : []),
    ...(network?.protocol ? [`协议：${network.protocol}`] : []),
    network?.ambiguous ? "主机与端口对应关系不明确，需逐项审批" : "网络端点信息不完整，需逐项审批",
  ];
}
