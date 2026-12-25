import { expect, test } from "bun:test";
import { DesktopBridgeDataSource } from "./index.ts";

function open(authState: unknown, answer: () => Response | Promise<Response> = () => Response.json({ ok: true, outcome: {} })) {
  const actions: unknown[] = [];
  const bridge = new DesktopBridgeDataSource(
    { baseUrl: "http://127.0.0.1:45679", token: "t", client: "bosun-desktop", artifactExternalBrowser: false },
    { state: { connectionState: "connected", authState, machines: [], projects: [], threads: [], attention: [], subtasks: [] }, threadDetails: {} } as never,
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
const signedIn = { accountId: "acc_desk", deviceId: "dev_desk" };

test("the desktop app removes a device and says what came of it", async () => {
  let answer = () => Response.json({ ok: true, outcome: {} });
  const { bridge, actions } = open(signedIn, () => answer());
  expect(await bridge.removeDevice!("dev_old")).toEqual({ kind: "done" });
  expect(actions).toEqual([{ kind: "removeDevice", device: "dev_old" }]);
  answer = () => Response.json({ ok: false, error: "x", code: "cutoff_unrepresentable" }, { status: 400 });
  expect(await bridge.removeDevice!("dev_old")).toMatchObject({ kind: "refused", retry: true });
  // The relay may already have taken the removal.
  answer = () => Response.json({ ok: false, error: "Relay error: timed out" }, { status: 400 });
  expect(await bridge.removeDevice!("dev_old")).toEqual({ kind: "uncertain" });
  bridge.close();
});

test("without an account there is no device to remove", () => {
  const { bridge } = open({ kind: "local_only" });
  expect(bridge.removeDevice).toBeUndefined();
  bridge.close();
});
