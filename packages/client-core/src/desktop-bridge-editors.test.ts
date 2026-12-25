import { expect, test } from "bun:test";
import { DesktopBridgeDataSource } from "./index.ts";
import { readMachineReport } from "./machine-settings.ts";

function open(editors: boolean, answer: () => Response) {
  const actions: unknown[] = [];
  const bridge = new DesktopBridgeDataSource(
    { baseUrl: "http://127.0.0.1:45679", token: "t", client: "bosun-desktop", editors },
    { state: { connectionState: "connected", authState: { kind: "local_only" }, machines: [], projects: [], threads: [], attention: [], subtasks: [] }, threadDetails: {} } as never,
    {
      fetchImpl: (async (_url: unknown, init?: { body?: string }) => {
        if (!init?.body) return new Response("{}", { status: 404 });
        actions.push(JSON.parse(init.body));
        return answer();
      }) as never,
    },
  );
  return { bridge, actions };
}

test("the desktop app opens projects in the editors of this computer", async () => {
  let answer = () => Response.json({ ok: true, outcome: { kind: "editors", host: { machineId: "m", programs: {} } } });
  const { bridge, actions } = open(true, () => answer());
  const editors = bridge.editors!;
  expect(await editors.discover()).toMatchObject({ machineId: "m" });
  answer = () => Response.json({ ok: true, outcome: null });
  const request = { machineId: "m", editor: "vscode", root: "/a", path: "/a/b.ts", line: 2 } as const;
  await editors.openLocally(request);
  await editors.openRemote("zed://ssh/vm/a");
  await editors.saveCommand(["/bin/e", "--", "{path}"]);
  expect(actions).toEqual([
    { kind: "editors" },
    { kind: "openLocally", request },
    { kind: "openRemoteEditor", url: "zed://ssh/vm/a" },
    { kind: "saveCustomEditor", command: ["/bin/e", "--", "{path}"] },
  ]);
  answer = () => Response.json({ ok: false, code: "editor_path_unavailable", error: "x" }, { status: 422 });
  await expect(editors.openLocally(request)).rejects.toMatchObject({ code: "editor_path_unavailable" });
  bridge.close();
});

test("an older app has no editors", () => {
  const { bridge } = open(false, () => Response.json({}));
  expect(bridge.editors).toBeUndefined();
  bridge.close();
});

test("a machine says how it is reached over SSH", () => {
  expect(readMachineReport({ sshHost: "me@dev-vm.local", homeDirectory: "/home/me" })).toMatchObject({ sshHost: "me@dev-vm.local", homeDirectory: "/home/me" });
  const report = readMachineReport({ sshHost: "vm -o ProxyCommand=x", homeDirectory: "//host/share" });
  expect(report).not.toHaveProperty("sshHost");
  expect(report).not.toHaveProperty("homeDirectory");
});
