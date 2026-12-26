import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DemoDataSource, type Machine } from "@bosun/client-core";
import { ProtocolError } from "@bosun/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopSettingsPage, type DesktopSettingsSection } from "../components/DesktopSettingsPage.tsx";
import { PreferencesProvider } from "../state/preferences.tsx";

beforeEach(() => localStorage.clear());
afterEach(cleanup);

function open(section: DesktopSettingsSection, change?: (source: DemoDataSource, laptop: Machine) => void) {
  const source = new DemoDataSource();
  const laptop = source.machines()[0]!;
  change?.(source, laptop);
  const none = () => {};
  const page = () => (
    <PreferencesProvider>
      <DesktopSettingsPage source={source} accountKey="a" initialSection={section} initialMachineId={laptop.id} onClose={none} onOpenUsage={none} onSwitchToSignIn={none} />
    </PreferencesProvider>
  );
  const view = render(page());
  source.subscribe(() => act(() => view.rerender(page())));
  return { source, laptop, tools: source.machineTools! };
}
const click = (id: string) => fireEvent.click(screen.getByTestId(id));

it("turns an agent's usage off on every machine, and says when that failed", async () => {
  const { source, tools } = open("usage-sources", source => {
    for (const machine of source.machines()) machine.usageConsent = { decided: true, allowedRuntimes: ["claude", "codex"], revision: 1 };
  });
  const set = vi.spyOn(tools, "setUsageConsent").mockRejectedValueOnce(new Error("no answer"));
  click("settings-usage-consent-toggle:claude");
  expect(await screen.findByTestId("settings-usage-consent-error")).toHaveTextContent("请重试");
  click("settings-usage-consent-toggle:claude");
  await waitFor(() => expect(source.machines().some(m => m.online && m.usageConsent?.allowedRuntimes.includes("claude"))).toBe(false));
  expect(set).toHaveBeenCalled();
});

it("adds a usage source only over a safe address", async () => {
  const { laptop, tools } = open("usage-sources");
  const add = vi.spyOn(tools, "addUsageSource");
  click("usage-source-add");
  const url = screen.getByTestId("usage-source-url");
  fireEvent.change(url, { target: { value: "http://relay.test/usage" } });
  fireEvent.change(screen.getByTestId("usage-source-key"), { target: { value: "secret" } });
  click("usage-source-save");
  expect(screen.getByTestId("usage-source-error")).toBeInTheDocument();
  expect(add).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByTestId("usage-source-save")).toBeEnabled());
  fireEvent.change(url, { target: { value: "https://relay.test/usage" } });
  click("usage-source-save");
  await waitFor(() => expect(screen.queryByTestId("usage-source-dialog")).toBeNull());
  expect(add).toHaveBeenCalledWith(laptop.id, { url: "https://relay.test/usage", header: "Authorization", key: "Bearer secret", runtime: "all", fields: { balance: "balance" } });
  expect(await screen.findByText("relay.test")).toBeInTheDocument();
});

it("removes a project after saying what stays", async () => {
  const { laptop, source } = open("projects");
  const name = laptop.projects[0]!.name;
  const menu = screen.getAllByTestId(/^project-menu:/).find(entry => entry.getAttribute("aria-label")?.startsWith(name))!;
  fireEvent.click(menu);
  fireEvent.click(screen.getAllByTestId(/^project-remove:/)[0]!);
  const dialog = screen.getByTestId("project-remove-dialog");
  expect(dialog).toHaveTextContent(`移除项目“${name}”？`);
  click("project-remove-confirm");
  await waitFor(() => expect(screen.queryByTestId("project-remove-dialog")).toBeNull());
  expect(source.machines()[0]!.projects.some(project => project.name === name)).toBe(false);
});

it("keeps a scratch folder that the machine refused to delete, and says why", async () => {
  const { tools } = open("projects", source => {
    vi.spyOn(source.machineTools!, "scratchDirectories").mockResolvedValue([{ thread: "thr_a", bytes: 10, state: "idle" }]);
  });
  const menus = await screen.findAllByTestId(/^scratch-menu:/);
  vi.spyOn(tools, "removeScratchDirectory").mockRejectedValueOnce(new ProtocolError("busy", "busy"));
  fireEvent.click(menus[0]!);
  fireEvent.click(screen.getByTestId(/^scratch-remove:/));
  click("scratch-remove-confirm");
  expect(await screen.findByTestId("scratch-remove-error")).toBeInTheDocument();
  expect(screen.getAllByTestId(/^scratch-row:/)).toHaveLength(menus.length);
});

it("lists rules by where they apply, and revokes one", async () => {
  open("permissions");
  const group = await screen.findByTestId(/^permission-group:.*:machine$/);
  expect(group).toHaveTextContent("Bash(rm -rf:*)");
  expect(screen.getByRole("heading", { name: "本会话" })).toBeInTheDocument();
  click("permission-revoke:rule_rm");
  await waitFor(() => expect(within(group).queryByText("Bash(rm -rf:*)")).toBeNull());
});

it("asks before a tool may always run, and before a ban is lifted", async () => {
  const { laptop, tools } = open("mcp");
  const set = vi.spyOn(tools, "setMcpTool");
  const pick = (tool: string, label: string) => fireEvent.click(within(screen.getByTestId(`mcp-tool:mcp_github:${tool}`)).getByText(label));
  pick("create_pull_request", "始终允许");
  expect(set).not.toHaveBeenCalled();
  click("mcp-allow-confirm");
  await waitFor(() => expect(set).toHaveBeenCalledWith(laptop.id, "mcp_github", "create_pull_request", { setting: "always_allow", expectedRisk: "write" }));
  pick("list_issues", "禁止");
  await waitFor(() => expect(set).toHaveBeenLastCalledWith(laptop.id, "mcp_github", "list_issues", { setting: "deny" }));
  click("mcp-revoke:mcpr_2");
  click("mcp-revoke-confirm");
  await waitFor(() => expect(screen.queryByTestId("mcp-rule:mcpr_2")).toBeNull());
});

it("says why an MCP change was refused and keeps the reported value", async () => {
  const { tools } = open("mcp");
  vi.spyOn(tools, "setMcpTool").mockRejectedValueOnce(new ProtocolError("unavailable", "x"));
  fireEvent.click(within(screen.getByTestId("mcp-tool:mcp_github:list_issues")).getByText("每次询问"));
  expect(await screen.findByTestId("mcp-note:mcp_github:list_issues")).toHaveTextContent("机器现在无法处理");
  expect(within(screen.getByTestId("mcp-tool:mcp_github:list_issues")).getByText("始终允许").closest("button")).toHaveAttribute("aria-checked", "true");
});
