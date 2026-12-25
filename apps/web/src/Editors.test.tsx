import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DemoDataSource, type EditorHost, type EditorPort, type SubtaskItem } from "@bosun/client-core";
import { DetailsPanel } from "./components/DetailsPanel.tsx";
import { FilePanel } from "./components/FilePanel.tsx";
import { mapPlaceOf } from "./components/OrchestrationMapView.tsx";
import { parseCommand, remoteAddress, targetOf, whyNot, type EditorPlace } from "./editors/targets.ts";
import { PanelOpenersProvider } from "./state/panel-openers.ts";

const host: EditorHost = { machineId: "here", legacyMachineId: "old", home: "/home/me", programs: { vscode: "/bin/code", zed: "/bin/zed", gateway: "/bin/gateway" } };
const here: EditorPlace = { machine: { id: "here" }, root: "~/app" };
const there: EditorPlace = { machine: { id: "vm", sshHost: "me@vm", homeDirectory: "/home/vm" }, root: "~/app" };

describe("what an editor is asked to open", () => {
  it("only opens what is in the project's folder", () => {
    const open = (path: string, line?: number) => targetOf({ ...here, file: { path, ...(line === undefined ? {} : { line }) } }, host)?.path;
    expect(open("src/a.ts", 3)).toBe("/home/me/app/src/a.ts");
    expect(open("/home/me/app/a.ts")).toBe("/home/me/app/a.ts");
    for (const bad of ["../b.ts", "/etc/passwd", ".", "//x/y", "a\nb"]) expect(open(bad), bad).toBeUndefined();
    expect(open("a.ts", 0)).toBeUndefined();
    expect(targetOf({ machine: { id: "vm" }, root: "~/app" }, host)).toBeUndefined();
  });

  it("knows this computer only by what its daemon says", () => {
    expect(targetOf(here, host)?.local).toBe(true);
    expect(targetOf({ ...here, machine: { id: "old" } }, host)?.local).toBe(true);
    expect(targetOf(there, host)?.local).toBe(false);
    expect(targetOf({ ...here, root: "/app" }, { ...host, machineId: null })?.local).toBe(false);
    expect(targetOf({ machine: { id: "old" }, root: "/app" }, { ...host, machineId: "old" })?.local).toBe(false);
  });

  it("writes the address of a project on another machine", () => {
    const target = targetOf({ ...there, file: { path: "a b.ts", line: 7 } }, host)!;
    expect(remoteAddress("vscode", target)).toBe("vscode://vscode-remote/ssh-remote+me%40vm/home/vm/app/a%20b.ts:7:1");
    expect(remoteAddress("zed", target)).toBe("zed://ssh/me@vm/home/vm/app/a%20b.ts:7:1");
    expect(remoteAddress("gateway", targetOf(there, host)!)).toBe("jetbrains-gateway://connect#type=ssh&host=vm&projectPath=%2Fhome%2Fvm%2Fapp&user=me");
  });

  it("says why an editor cannot open it", () => {
    const of = (id: Parameters<typeof whyNot>[0], place: EditorPlace) => whyNot(id, targetOf(place, host), host);
    expect(of("vscode", here)).toBeUndefined();
    expect(of("cursor", here)).toBe("未在本机找到");
    expect(of("gateway", here)).toBe("仅支持远程项目");
    expect(of("custom", here)).toBe("请先配置自定义命令");
    expect(of("xcode", there)).toContain("SSH");
    expect(of("vscode", { ...there, machine: { id: "vm", homeDirectory: "/home/vm" } })).toContain("SSH 主机名");
    expect(of("vscode", { ...there, file: { path: "a:12" } })).toContain("冒号");
  });

  it("takes a command that keeps the path behind the options", () => {
    expect(parseCommand('["/bin/e","--","{path}"]')).toEqual(["/bin/e", "--", "{path}"]);
    for (const bad of ["", "{}", '["e","--","{path}"]', '["/bin/e","{path}","--","x"]', '["/bin/e","--","x"]', '["/bin/e","{path}"]']) {
      expect(parseCommand(bad), bad).toBeUndefined();
    }
  });
});

const failure = (code: string) => Object.assign(new Error(code), { code });

function setup() {
  const source = new DemoDataSource();
  const snapshot = source.thread("thr_web_push")!;
  const machine = source.machines().find(entry => entry.id === snapshot.summary.location.machineId)!;
  const port = {
    discover: vi.fn(async (): Promise<EditorHost> => ({ ...host, machineId: machine.id })),
    openLocally: vi.fn(async () => {}),
    openRemote: vi.fn(async () => {}),
    saveCommand: vi.fn(async () => {}),
  } satisfies EditorPort;
  Object.assign(source, { editors: port });
  return { source, snapshot, machine, port, root: targetOf({ machine, root: snapshot.summary.location.path }, { ...host, machineId: machine.id })!.root };
}

function openDetails({ source, snapshot, machine }: ReturnType<typeof setup>, subtasks: SubtaskItem[] = []) {
  const opened = { openDiff: vi.fn(), onOpenMap: vi.fn() };
  render(
    <PanelOpenersProvider value={{ openDiff: opened.openDiff }}>
      <DetailsPanel
        source={source} snapshot={snapshot} machine={machine} subtasks={subtasks} beside
        onClose={() => {}} onOpenMachineSettings={() => {}} onOpenThread={() => {}} onOpenArtifact={() => {}} onOpenMap={opened.onOpenMap}
      />
    </PanelOpenersProvider>,
  );
  return opened;
}

describe("the editor in the details", () => {
  beforeEach(() => localStorage.clear());

  it("opens the project and remembers the editor that was picked", async () => {
    const at = setup();
    openDetails(at);
    fireEvent.click(await screen.findByText("在 VS Code 中打开"));
    await waitFor(() => expect(at.port.openLocally).toHaveBeenCalledWith({ machineId: at.machine.id, editor: "vscode", root: at.root, path: at.root }));
    await waitFor(() => expect(screen.getByTestId("editor-dropdown")).toBeEnabled());
    fireEvent.click(screen.getByTestId("editor-dropdown"));
    expect(screen.getByTestId("editor:cursor")).toBeDisabled();
    expect(screen.getByTestId("editor:cursor")).toHaveTextContent("未在本机找到");
    fireEvent.click(screen.getByTestId("editor:zed"));
    expect(await screen.findByText("在 Zed 中打开")).toBeInTheDocument();
    expect(localStorage.getItem("bosun.web.editor.v1")).toBe("zed");
  });

  it("shows the folder, and says why that failed", async () => {
    const at = setup();
    at.port.openLocally.mockRejectedValueOnce(failure("editor_path_unavailable"));
    openDetails(at);
    fireEvent.click(await screen.findByTestId("reveal-folder"));
    expect(await screen.findByText("项目文件夹不存在")).toBeInTheDocument();
    expect(at.port.openLocally).toHaveBeenCalledWith({ machineId: at.machine.id, editor: "reveal", root: at.root, path: at.root });
  });

  it("opens a project of another machine over SSH, and has no folder to show", async () => {
    const at = setup();
    at.port.discover.mockResolvedValue(host);
    Object.assign(at.machine, { sshHost: "vm", homeDirectory: "/home/vm" });
    openDetails(at);
    fireEvent.click(await screen.findByText("在 VS Code 中打开"));
    await waitFor(() => expect(at.port.openRemote).toHaveBeenCalledWith(expect.stringMatching(/^vscode:\/\/vscode-remote\/ssh-remote\+vm\//)));
    expect(screen.queryByTestId("reveal-folder")).toBeNull();
  });

  it("keeps the user's own command", async () => {
    const at = setup();
    openDetails(at);
    await waitFor(() => expect(screen.getByTestId("editor-dropdown")).toBeEnabled());
    fireEvent.click(screen.getByTestId("editor-dropdown"));
    fireEvent.click(screen.getByTestId("configure-editor"));
    const dialog = await screen.findByTestId("custom-editor");
    const type = (value: string) => {
      fireEvent.change(within(dialog).getByTestId("custom-editor-command"), { target: { value } });
      fireEvent.click(within(dialog).getByTestId("save-custom-editor"));
    };
    type("code {path}");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("JSON 参数数组");
    type('["/bin/e","--","{path}"]');
    await waitFor(() => expect(at.port.saveCommand).toHaveBeenCalledWith(["/bin/e", "--", "{path}"]));
    expect(await screen.findByText("用自定义命令打开")).toBeInTheDocument();
  });

  it("has no editor row in a browser", () => {
    const at = setup();
    Object.assign(at.source, { editors: undefined });
    openDetails(at);
    expect(screen.queryByTestId("open-editor")).toBeNull();
  });

  it("opens a file from the file list with the modifier key, and the shown one with its button", async () => {
    const at = setup();
    render(<FilePanel source={at.source} snapshot={at.snapshot} subtasks={[]} openTabs={[]} onClose={() => {}} tab={{ kind: "files", threadId: at.snapshot.summary.id, path: "README.md", line: 2 }} />);
    fireEvent.click(await screen.findByTestId("file-open-editor"));
    await waitFor(() => expect(at.port.openLocally).toHaveBeenLastCalledWith({ machineId: at.machine.id, editor: "vscode", root: at.root, path: `${at.root}/README.md`, line: 2 }));
    at.port.openLocally.mockRejectedValueOnce(failure("bosund_unavailable"));
    const file = (await screen.findAllByTestId(/^file-node:.*\.\w+$/))[0]!;
    fireEvent.click(file, { ctrlKey: true, metaKey: true });
    expect(await screen.findByText(/无法连接本机 bosund/)).toBeInTheDocument();
  });
});

describe("the tasks in the details", () => {
  const { source } = setup();
  const all = source.subtasks();
  const waiting = all.find(task => task.dependsOn?.length)!;
  const siblings = all.filter(task => task.parentThreadId === waiting.parentThreadId);

  it("shows what a task waits for", () => {
    const at = setup();
    openDetails(at, [...siblings, { ...waiting, id: "lost", dependsOn: ["没有这个任务"] }]);
    const graph = screen.getByTestId("task-dependency-graph");
    expect(within(graph).getByTestId(`task-edge:${waiting.id}:${waiting.dependsOn![0]}`)).not.toHaveTextContent("状态未知");
    expect(within(graph).getByTestId("task-edge:lost:没有这个任务")).toHaveTextContent("状态未知");
  });

  it("finds the thread in the map", () => {
    expect(mapPlaceOf(waiting.parentThreadId, all)?.nodeId).toMatch(/^(?:lead|task):/);
    const child = { ...waiting, id: "x", childThreadId: "thr_child", parentThreadId: "thr_top" };
    const deeper = { ...waiting, id: "y", childThreadId: "thr_deep", parentThreadId: "thr_child" };
    expect(mapPlaceOf("thr_deep", [child, deeper])).toEqual({ rootId: "thr_top", nodeId: "task:y" });
    expect(mapPlaceOf("thr_top", [child, deeper])).toEqual({ rootId: "thr_top", nodeId: "lead:thr_top" });
    expect(mapPlaceOf("thr_other", [child, deeper])).toBeUndefined();
  });

  it("opens the map and the changes", () => {
    const at = setup();
    at.snapshot.summary.id = waiting.parentThreadId;
    at.snapshot.changedFiles = ["src/a.ts"];
    const opened = openDetails(at, siblings);
    fireEvent.click(screen.getByText("在编排图中查看"));
    expect(opened.onOpenMap).toHaveBeenCalledWith(mapPlaceOf(waiting.parentThreadId, all));
    fireEvent.click(screen.getByText("src/a.ts"));
    expect(opened.openDiff).toHaveBeenCalledWith(waiting.parentThreadId, "src/a.ts");
  });
});
