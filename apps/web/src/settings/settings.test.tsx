import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  CommandRejection, DemoDataSource, demoLoginMethods, LoginMethodsFailure, profileOf, type DeviceRemovalOutcome, type DeviceRosterItem, type LoginMethodsPort,
} from "@bosun/client-core";
import { afterEach, expect, it, vi } from "vitest";
import { AccountPage } from "./AccountPage.tsx";
import { LoginMethodsPage } from "./LoginMethodsPage.tsx";
import { MachinePage } from "./MachinePage.tsx";
import { RuntimesPage } from "./RuntimesPage.tsx";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
const device = (id: string, more: Partial<DeviceRosterItem> = {}): DeviceRosterItem =>
  ({ device: id, name: id, role: "machine", platform: "Linux", addedAt: 1, current: false, online: true, securityCode: ["AB12"], ...more });

function account(more: object) {
  const source = Object.assign(new DemoDataSource(), {
    mode: "live", relayUrl: "wss://own.example/ws", devices: () => [device("mac", { role: "client", current: true }), device("box")], ...more,
  });
  const onSignOut = vi.fn();
  render(<AccountPage source={source} onSignOut={onSignOut} onOpenLoginMethods={() => {}} />);
  return onSignOut;
}

async function methods(change: Partial<LoginMethodsPort> = {}) {
  const { port } = demoLoginMethods(() => {});
  const all = { ...port, email: "user@example.test", ...change };
  render(<LoginMethodsPage port={all} />);
  await screen.findByTestId("login-email");
  return all;
}
/** Goes through 验证身份 with a code that is right. */
async function verify() {
  await screen.findByTestId("login-verify-dialog");
  await act(async () => click("login-verify-send"));
  type("login-verify-otp", "123456");
  await act(async () => click("login-verify-confirm"));
  await waitFor(() => expect(screen.queryByTestId("login-verify-dialog")).toBeNull());
}

it("says who is signed in and how, with the address masked", () => {
  const { list } = demoLoginMethods(() => {});
  account({ account: () => profileOf(list()) });
  expect(screen.getByTestId("settings-account-name")).toHaveTextContent("Demo");
  expect(screen.getByTestId("settings-account-email")).toHaveTextContent("us***@example.test");
  expect(screen.getByTestId("settings-account-methods")).toHaveTextContent("登录方式：邮箱、通行密钥、GitHub");
});

it("signs out only after the person confirms", () => {
  const signOut = account({});
  click("switch-signin-btn");
  click("settings-signout-cancel");
  expect(signOut).not.toHaveBeenCalled();
  click("switch-signin-btn");
  click("settings-signout-confirm");
  expect(signOut).toHaveBeenCalledOnce();
});

it("removes a device, says why it could not, and offers it again", async () => {
  let answer = (_: DeviceRemovalOutcome) => {};
  const removeDevice = vi.fn(() => new Promise<DeviceRemovalOutcome>(resolve => { answer = resolve; }));
  account({ removeDevice });
  // This device leaves by signing out.
  click("settings-device-menu:mac");
  expect(screen.queryByTestId("settings-device-remove:mac")).toBeNull();
  click("settings-device-menu:box");
  click("settings-device-remove:box");
  click("settings-remove-confirm");
  expect(removeDevice).toHaveBeenCalledWith("box");
  expect(screen.getByTestId("settings-active-device:box")).toHaveTextContent("正在移除…");
  await act(async () => answer({ kind: "refused", text: "这台机器正在写入。", retry: true }));
  expect(screen.getByTestId("settings-active-device:box")).toHaveTextContent("这台机器正在写入。");
  click("settings-device-retry:box");
  expect(screen.getByTestId("settings-remove-dialog")).toBeInTheDocument();
});

it("asks before it drops a name that was typed", async () => {
  const renameMachine = vi.fn(async () => {});
  account({ renameMachine });
  click("settings-device-menu:box");
  click("settings-device-rename:box");
  type("settings-rename-input", "build box");
  fireEvent.keyDown(window, { key: "Escape" });
  click("discard-keep");
  await act(async () => click("settings-rename-save"));
  expect(renameMachine).toHaveBeenCalledWith("box", "build box");
  expect(screen.queryByTestId("settings-rename-dialog")).toBeNull();
});

it("links and unlinks a third-party account once the person proved who they are", async () => {
  await methods();
  await act(async () => click("login-google-link"));
  // The link goes on by itself after the verification.
  await verify();
  expect(await screen.findByTestId("login-google-unlink")).toBeInTheDocument();
  click("login-google-unlink");
  click("login-unlink-cancel");
  expect(screen.getByTestId("login-google-unlink")).toBeInTheDocument();
  click("login-google-unlink");
  await act(async () => click("login-unlink-confirm"));
  expect(await screen.findByTestId("login-google-link")).toBeInTheDocument();
});

it("waits for a link that is finished in the browser, and reads the list again when the person comes back", async () => {
  const linked = demoLoginMethods(() => {}).list();
  const before = { ...linked, methods: linked.methods.filter(method => method.kind !== "github") };
  const tab = { opener: {}, location: { href: "" }, close: vi.fn() };
  vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  let list = before;
  await methods({ opensLinks: false, list: async () => list, link: async () => "https://account.example/link" });
  await act(async () => click("login-github-link"));
  expect(tab.location.href).toBe("https://account.example/link");
  expect(screen.getByTestId("login-github")).toHaveTextContent("请在浏览器里完成关联");
  list = linked;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(await screen.findByTestId("login-github-unlink")).toBeInTheDocument();
});

const unlinked = { ...demoLoginMethods(() => {}).list(), methods: [{ kind: "email" as const, id: "email", address: "user@example.test" }] };
const newTab = () => ({ opener: {}, location: { href: "" }, close: vi.fn() });

it.each(["github", "google"] as const)("opens no page for %s before the person proved who they are", async provider => {
  const tab = newTab();
  const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  let verified = false;
  const link = vi.fn(async () => {
    if (!verified) throw new LoginMethodsFailure("reauth_required");
    return "https://account.example/link";
  });
  await methods({ opensLinks: false, list: async () => unlinked, link, verifyCode: async (_, code) => {
    if (code === "000000") throw new LoginMethodsFailure("invalid_code");
    verified = true;
  } });
  // Called off.
  await act(async () => click(`login-${provider}-link`));
  await act(async () => click("login-verify-cancel"));
  await waitFor(() => expect(screen.queryByTestId("login-verify-dialog")).toBeNull());
  expect(screen.getByTestId(`login-${provider}-link`)).toBeEnabled();
  // A wrong code.
  await act(async () => click(`login-${provider}-link`));
  await act(async () => click("login-verify-send"));
  type("login-verify-otp", "000000");
  await act(async () => click("login-verify-confirm"));
  expect(screen.getByTestId("login-verify-error")).toBeInTheDocument();
  expect(open).not.toHaveBeenCalled();
  expect(link).toHaveBeenCalledTimes(2);
  type("login-verify-otp", "123456");
  await act(async () => click("login-verify-confirm"));
  await waitFor(() => expect(tab.location.href).toBe("https://account.example/link"));
  expect(open).toHaveBeenCalledOnce();
  expect(tab.opener).toBeNull();
  expect(screen.getByTestId(`login-${provider}`)).toHaveTextContent("请在浏览器里完成关联");
});

it("opens no page when a link could not start, and none after the page was left", async () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  let answer = (_: string) => {};
  const link = vi.fn<LoginMethodsPort["link"]>().mockRejectedValueOnce(new LoginMethodsFailure("offline"))
    .mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  await methods({ opensLinks: false, list: async () => unlinked, link });
  await act(async () => click("login-github-link"));
  expect(screen.getByTestId("login-methods-notice")).toHaveTextContent("关联没有开始");
  await act(async () => click("login-github-link"));
  cleanup();
  await act(async () => answer("https://account.example/link"));
  expect(open).not.toHaveBeenCalled();
});

it("offers the page when the browser keeps it from opening", async () => {
  const tab = newTab();
  const open = vi.spyOn(window, "open").mockReturnValueOnce(null).mockReturnValue(tab as unknown as Window);
  await methods({ opensLinks: false, list: async () => unlinked, link: async () => "https://account.example/link" });
  await act(async () => click("login-github-link"));
  expect(screen.getByTestId("login-github")).toHaveTextContent("浏览器没有自动打开 GitHub");
  await act(async () => click("login-github-open"));
  expect(open).toHaveBeenCalledTimes(2);
  expect(tab.location.href).toBe("https://account.example/link");
  expect(screen.getByTestId("login-github")).toHaveTextContent("请在浏览器里完成关联");
});

it("leaves the browser to the app that opens links itself", async () => {
  const open = vi.spyOn(window, "open");
  await methods({ opensLinks: true, list: async () => unlinked, link: async () => undefined });
  await act(async () => click("login-github-link"));
  expect(open).not.toHaveBeenCalled();
  expect(screen.getByTestId("login-github")).toHaveTextContent("请在浏览器里完成关联");
});

it("calls a sign-in off only when the server says so, not when an older server doesn't say", async () => {
  const email = { kind: "email" as const, id: "email", address: "a@b.co" };
  await methods({ list: async () => ({ methods: [email] }) });
  expect(screen.getByTestId("login-github")).toHaveTextContent("没有关联。这个服务器的版本较旧");
  expect(screen.getByTestId("login-github")).not.toHaveTextContent("没有开启");
  cleanup();
  await methods({ list: async () => ({ methods: [email], linkable: [] }) });
  expect(screen.getByTestId("login-github")).toHaveTextContent("没有开启这种登录方式");
});

it("never takes away the only way to sign in", async () => {
  const unlink = vi.fn(async () => {});
  await methods({
    unlink,
    list: async () => ({ linkable: [], methods: [{ kind: "email", id: "email", address: "a@b.co", canSignIn: false }, { kind: "github", id: "g" }] }),
  });
  click("login-github-unlink");
  expect(screen.getByTestId("login-blocked-body")).toHaveTextContent("唯一的登录方式");
  expect(unlink).not.toHaveBeenCalled();
});

it("changes the address with a code, and keeps the dialog when the code is wrong", async () => {
  await methods();
  click("login-email-change");
  type("login-email-input", "new@example.test");
  await act(async () => click("login-email-send"));
  await verify();
  click("login-email-change");
  type("login-email-input", "new@example.test");
  await act(async () => click("login-email-send"));
  type("login-email-otp", "000000");
  await act(async () => click("login-email-confirm"));
  expect(screen.getByTestId("login-email-error")).toHaveTextContent("验证码不正确");
  type("login-email-otp", "123456");
  await act(async () => click("login-email-confirm"));
  await waitFor(() => expect(screen.getByTestId("login-email")).toHaveTextContent("ne***@example.test"));
});

it.each([["unsupported", "login-methods-unsupported"], ["forbidden", "login-methods-forbidden"], ["offline", "login-methods-error"]] as const)(
  "says what is wrong when the list cannot be read: %s", async (kind, id) => {
    const { port } = demoLoginMethods(() => {});
    render(<LoginMethodsPage port={{ ...port, list: async () => { throw new LoginMethodsFailure(kind); } }} />);
    expect(await screen.findByTestId(id)).toBeInTheDocument();
  });

it("turns an agent off on its machine, and says why it could not", async () => {
  const source = new DemoDataSource();
  const machine = source.machines().find(m => m.id === "dev_macbook_pro")!;
  const setRuntimeEnabled = vi.fn(async () => { throw new Error("设置刚刚改过，请再试一次。"); });
  render(<RuntimesPage source={Object.assign(source, { setRuntimeEnabled })} machine={machine} onSelectMachine={() => {}} />);
  const toggle = screen.getByTestId("runtime-enabled:claude");
  expect(toggle).toBeChecked();
  await act(async () => fireEvent.click(toggle));
  expect(setRuntimeEnabled).toHaveBeenCalledWith("dev_macbook_pro", "claude", false);
  expect(screen.getByRole("alert")).toHaveTextContent("设置刚刚改过，请再试一次。");
  expect(toggle).toBeEnabled();
});

it("does not call an agent signed in while its machine is offline", () => {
  const source = new DemoDataSource();
  const machine = source.machines().find(m => m.id === "dev_macbook_pro")!;
  const { rerender } = render(<RuntimesPage source={source} machine={machine} onSelectMachine={() => {}} />);
  const row = () => screen.getByTestId("settings-runtime:claude");
  expect(row()).toHaveTextContent("已登录");
  expect(row()).not.toHaveTextContent("机器离线");
  rerender(<RuntimesPage source={source} machine={{ ...machine, online: false }} onSelectMachine={() => {}} />);
  expect(row()).toHaveTextContent("机器离线 · 上次已登录");
  expect(row().querySelector("i[data-tone]")).toHaveAttribute("data-tone", "off");
});

it("renames a machine that can be reached", async () => {
  const renameMachine = vi.fn(async () => {});
  const source = Object.assign(new DemoDataSource(), { renameMachine });
  const machine = source.machines().find(m => m.online)!;
  const { rerender } = render(<MachinePage source={source} machine={machine} />);
  click("settings-machine-rename");
  type("settings-rename-input", "build box");
  await act(async () => click("settings-rename-save"));
  expect(renameMachine).toHaveBeenCalledWith(machine.id, "build box");
  rerender(<MachinePage source={source} machine={{ ...machine, online: false }} />);
  expect(screen.getByTestId("settings-machine-rename")).toBeDisabled();
});

it("uninstalls only from this computer, after a confirmation, and says when it did not work", async () => {
  const uninstall = vi.fn().mockRejectedValueOnce(new Error("服务正忙")).mockResolvedValue(undefined);
  const source = Object.assign(new DemoDataSource(), { uninstall });
  const machine = { ...source.machines()[0]!, isLocal: true };
  const { rerender } = render(<MachinePage source={source} machine={{ ...machine, isLocal: false }} />);
  expect(screen.queryByTestId("settings-uninstall")).not.toBeInTheDocument();
  rerender(<MachinePage source={source} machine={machine} />);
  click("settings-uninstall");
  expect(uninstall).not.toHaveBeenCalled();
  click("settings-uninstall-confirm");
  expect(await screen.findByTestId("settings-uninstall-error")).toHaveTextContent("服务正忙");
  click("settings-uninstall-confirm");
  await waitFor(() => expect(uninstall).toHaveBeenCalledTimes(2));
});

it("signs an agent in with a key, clears the field, and offers the way back", async () => {
  const source = new DemoDataSource();
  const machine = () => source.machines().find(m => m.supportsRuntimeSignIn && m.online && m.runtimes.some(rt => rt.id === "claude"))!;
  const signInRuntime = vi.spyOn(source, "signInRuntime");
  const page = () => <RuntimesPage source={source} machine={{ ...machine() }} onSelectMachine={() => {}} />;
  const { rerender } = render(page());
  click("settings-runtime:claude");
  expect(screen.getByTestId("runtime-sign-in:claude")).toHaveTextContent("现在使用订阅账号");
  expect(screen.queryByTestId("runtime-sign-in-plan:claude")).toBeNull();
  expect(screen.getByTestId("runtime-key:claude")).toHaveAttribute("type", "password");

  signInRuntime.mockRejectedValueOnce(new Error("没有找到"));
  await act(async () => click("runtime-key-environment:claude"));
  expect(screen.getByTestId("runtime-result:claude")).toHaveTextContent("没有找到");

  type("runtime-key:claude", " sk-ant-test ");
  await act(async () => click("runtime-key-save:claude"));
  expect(signInRuntime).toHaveBeenLastCalledWith(machine().id, "claude", { method: "api_key", key: "sk-ant-test" });
  expect(screen.getByTestId("runtime-key:claude")).toHaveValue("");
  rerender(page());
  expect(screen.getByTestId("runtime-sign-in:claude")).toHaveTextContent("现在使用 API 密钥");
  await act(async () => click("runtime-sign-in-plan:claude"));
  rerender(page());
  expect(screen.getByTestId("runtime-sign-in:claude")).toHaveTextContent("现在使用订阅账号");
});

it("tries an address of one's own before it is used, and goes back to the agent's own sign-in", async () => {
  const source = new DemoDataSource();
  const machine = () => source.machines().find(m => m.supportsRuntimeSignIn && m.online && m.runtimes.some(rt => rt.id === "codex"))!;
  const signInRuntime = vi.spyOn(source, "signInRuntime");
  const page = () => <RuntimesPage source={source} machine={{ ...machine() }} onSelectMachine={() => {}} />;
  const { rerender } = render(page());
  click("settings-runtime:codex");
  fireEvent.click(screen.getByText("自定义地址"));
  type("runtime-url:codex", "https://gateway.example.com/v1");
  type("runtime-key:codex", "sk-test");
  expect(screen.getByTestId("runtime-test:codex")).toBeDisabled();
  type("runtime-models:codex", "big， small, big");
  const typed = { method: "custom", key: "sk-test", url: "https://gateway.example.com/v1", models: ["big", "small"] };
  await act(async () => click("runtime-test:codex"));
  expect(signInRuntime).toHaveBeenLastCalledWith(machine().id, "codex", { ...typed, test: true });
  expect(screen.getByTestId("runtime-result:codex")).toHaveTextContent("连接正常big 已经回复");
  expect(screen.getByTestId("runtime-result:codex")).toHaveAttribute("data-tone", "ok");

  // Each state looks and is announced in its own way.
  let refuse = (_: Error) => {};
  signInRuntime.mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; }));
  await act(async () => click("runtime-test:codex"));
  expect(screen.getByRole("status")).toHaveAttribute("data-tone", "busy");
  await act(async () => refuse(new CommandRejection("gateway_refused_key", "这个地址不接受这把密钥。", { detail: "HTTP 401: bad key ***" })));
  expect(screen.getByRole("alert")).toHaveTextContent("连接失败这个地址不接受这把密钥。对方返回：HTTP 401: bad key ***");
  expect(screen.getByRole("alert")).toHaveAttribute("data-tone", "error");
  type("runtime-models:codex", "big small");
  expect(screen.queryByTestId("runtime-result:codex")).toBeNull();
  expect(screen.getByTestId("runtime-key:codex")).toHaveValue("sk-test");

  await act(async () => click("runtime-key-save:codex"));
  expect(signInRuntime).toHaveBeenLastCalledWith(machine().id, "codex", typed);
  rerender(page());
  expect(screen.getByTestId("runtime-sign-in:codex")).toHaveTextContent("现在使用自定义地址 gateway.example.com");
  expect(screen.getByTestId("runtime-key:codex")).toHaveValue("");
  await act(async () => click("runtime-sign-in-own:codex"));
  rerender(page());
  expect(screen.getByTestId("runtime-sign-in:codex")).toHaveTextContent("现在使用订阅账号");
});

it("offers the models that an address of one's own lists, and still takes typed names", async () => {
  const source = new DemoDataSource();
  const machine = source.machines().find(m => m.supportsGatewayModels && m.online && m.runtimes.some(rt => rt.id === "claude"))!;
  const gatewayModels = vi.spyOn(source, "gatewayModels");
  const { rerender } = render(<RuntimesPage source={source} machine={machine} onSelectMachine={() => {}} />);
  click("settings-runtime:claude");
  fireEvent.click(screen.getByText("自定义地址"));
  type("runtime-url:claude", "https://gateway.example.com");
  expect(screen.getByTestId("runtime-models-list:claude")).toBeDisabled();
  type("runtime-key:claude", "sk-test");
  const address = { key: "sk-test", url: "https://gateway.example.com" };

  gatewayModels.mockRejectedValueOnce(new Error("没有返回模型列表"));
  await act(async () => click("runtime-models-list:claude"));
  expect(gatewayModels).toHaveBeenLastCalledWith(machine.id, "claude", address);
  expect(screen.getByTestId("runtime-result:claude")).toHaveTextContent("没有返回模型列表");
  type("runtime-models:claude", "typed");

  const many = Array.from({ length: 20 }, (_, n) => `m${n}`);
  gatewayModels.mockResolvedValueOnce(many);
  type("runtime-models-path:claude", "/list");
  await act(async () => click("runtime-models-list:claude"));
  expect(gatewayModels).toHaveBeenLastCalledWith(machine.id, "claude", { ...address, path: "/list" });
  type("runtime-models-search:claude", "M7");
  expect(screen.getAllByRole("checkbox")).toHaveLength(1);
  fireEvent.click(screen.getByLabelText("m7"));
  expect(screen.getByTestId("runtime-models:claude")).toHaveValue("typed, m7");
  type("runtime-models:claude", "m7");
  expect(screen.getByLabelText(/m7/)).toBeChecked();
  type("runtime-models-search:claude", "");
  for (const model of many.slice(8, 20)) fireEvent.click(screen.getByLabelText(model));
  for (const model of ["m0", "m1", "m2"]) fireEvent.click(screen.getByLabelText(model));
  expect(screen.getByLabelText("m3")).toBeDisabled();
  fireEvent.click(screen.getByLabelText(/^m7/));
  expect(screen.getByTestId("runtime-models:claude")).toHaveValue([...many.slice(8, 20), "m0", "m1", "m2"].join(", "));

  // The list belongs to the address it came from.
  type("runtime-url:claude", "https://other.example.com");
  expect(screen.queryByTestId("runtime-models-listed:claude")).toBeNull();
  rerender(<RuntimesPage source={source} machine={{ ...machine, supportsGatewayModels: false }} onSelectMachine={() => {}} />);
  expect(screen.queryByTestId("runtime-models-list:claude")).toBeNull();
  expect(screen.getByTestId("runtime-models:claude")).toBeInTheDocument();
});

it("asks before a key replaces the sign-in that Codex has on the machine", async () => {
  const source = new DemoDataSource();
  const machine = () => source.machines().find(m => m.supportsRuntimeSignIn && m.online && m.runtimes.some(rt => rt.id === "codex"))!;
  const signInRuntime = vi.spyOn(source, "signInRuntime");
  const page = () => <RuntimesPage source={source} machine={{ ...machine() }} onSelectMachine={() => {}} />;
  const { rerender } = render(page());
  click("settings-runtime:codex");
  type("runtime-key:codex", "sk-test");

  // Each way in asks, and leaving the question changes nothing.
  for (const start of [
    () => fireEvent.keyDown(screen.getByTestId("runtime-key:codex"), { key: "Enter" }),
    () => click("runtime-key-save:codex"),
    () => click("runtime-key-environment:codex"),
  ]) {
    await act(async () => start());
    expect(screen.getByTestId("runtime-replace-dialog")).toHaveTextContent("终端里的 Codex");
    await act(async () => click("runtime-replace-cancel"));
    await waitFor(() => expect(screen.queryByTestId("runtime-replace-dialog")).toBeNull());
    expect(screen.getByTestId("runtime-key:codex")).toHaveValue("sk-test");
  }
  expect(signInRuntime).not.toHaveBeenCalled();

  signInRuntime.mockRejectedValueOnce(new Error("不接受这把密钥"));
  await act(async () => click("runtime-key-save:codex"));
  await act(async () => click("runtime-replace-confirm"));
  expect(signInRuntime).toHaveBeenLastCalledWith(machine().id, "codex", { method: "api_key", key: "sk-test" });
  expect(screen.getByTestId("runtime-result:codex")).toHaveTextContent("不接受这把密钥");
  expect(screen.getByTestId("runtime-key:codex")).toHaveValue("sk-test");

  await act(async () => click("runtime-key-environment:codex"));
  await act(async () => click("runtime-replace-confirm"));
  expect(signInRuntime).toHaveBeenLastCalledWith(machine().id, "codex", { method: "environment" });

  // Without a sign-in there is nothing to replace.
  Object.assign(machine().runtimes.find(rt => rt.id === "codex")!, { login: "logged_out", apiKeyAuth: undefined });
  rerender(page());
  type("runtime-key:codex", "sk-other");
  await act(async () => click("runtime-key-save:codex"));
  expect(screen.queryByTestId("runtime-replace-dialog")).toBeNull();
  expect(signInRuntime).toHaveBeenLastCalledWith(machine().id, "codex", { method: "api_key", key: "sk-other" });
});

it("shows the code for a sign-in with ChatGPT, and no sign-in where the machine is too old", async () => {
  const source = new DemoDataSource();
  const machine = source.machines().find(m => m.supportsRuntimeSignIn && m.online && m.runtimes.some(rt => rt.id === "codex"))!;
  await source.signInRuntime(machine.id, "codex", { method: "environment" });
  const { rerender } = render(<RuntimesPage source={source} machine={machine} onSelectMachine={() => {}} />);
  click("settings-runtime:codex");
  await act(async () => click("runtime-sign-in-plan:codex"));
  expect(screen.getByTestId("runtime-sign-in-code:codex")).toHaveTextContent("DEMO-12345");
  rerender(<RuntimesPage source={source} machine={{ ...machine, supportsRuntimeSignIn: false }} onSelectMachine={() => {}} />);
  expect(screen.queryByTestId("runtime-sign-in:codex")).toBeNull();
  expect(screen.getByTestId("runtime-copy-signin:codex")).toBeInTheDocument();
});
