import React from "react";
import { ProtocolError } from "@bosun/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  DemoDataSource,
  DesktopBridgeDataSource,
  type BosunDataSource,
  type Machine,
  type MachineInviteCandidate,
  type MachineInviteHandle,
  type MachineInviteSasPrompt,
} from "@bosun/client-core";
import { App } from "./App.tsx";
import { ConnectMachineDialog } from "./components/ConnectMachineDialog.tsx";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
  fireEvent(window, new Event("resize"));
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeOnboardingSource(opts: { machines?: Machine[]; connected?: boolean } = {}) {
  const base = new DemoDataSource();
  let machinesList: Machine[] = opts.machines ? [...opts.machines] : [];
  let connected = opts.connected ?? true;
  const listeners = new Set<(ev: { type: string }) => void>();
  const invites: Array<{
    locator: string;
    closed: boolean;
    sasDeferred: Deferred<MachineInviteSasPrompt>;
    candidateDeferred: Deferred<MachineInviteCandidate | null>;
    confirmDeferred: Deferred<{ device: string; name: string; platform: string }>;
  }> = [];
  const refreshMachines = vi.fn(async () => {
    for (const l of listeners) l({ type: "machines" });
  });

  let seq = 0;
  const inviteMachine = vi.fn(async (): Promise<MachineInviteHandle> => {
    seq += 1;
    const locator = `Loc${String(seq).padStart(19, "A")}`;
    const sasDeferred = deferred<MachineInviteSasPrompt>();
    const candidateDeferred = deferred<MachineInviteCandidate | null>();
    const confirmDeferred = deferred<{ device: string; name: string; platform: string }>();
    const record = { locator, closed: false, sasDeferred, candidateDeferred, confirmDeferred };
    invites.push(record);
    return {
      locator,
      relayOrigin: "wss://beta.bosun.test",
      command: `bosun join --invite ${locator} --relay 'wss://beta.bosun.test'`,
      expiresAt: Date.now() + 5 * 60_000,
      close: () => {
        record.closed = true;
      },
      compare: () => sasDeferred.promise,
    };
  });

  const source: BosunDataSource = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
    connection: () => (connected ? "connected" : "offline"),
    machines: () => machinesList,
    threads: () => (machinesList.length === 0 ? [] : base.threads()),
    subtasks: () => (machinesList.length === 0 ? [] : base.subtasks()),
    attentionItems: () => [],
    subscribe: (listener: (ev: { type: string }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    inviteMachine,
    refreshMachines,
  });

  return {
    source,
    invites,
    inviteMachine,
    refreshMachines,
    addOnlineMachine(machine: Machine) {
      machinesList = [...machinesList, machine];
      for (const l of listeners) l({ type: "machines" });
    },
    setConnected(next: boolean) {
      connected = next;
      for (const l of listeners) l({ type: "connection" });
    },
  };
}

describe("ConnectMachineDialog & all onboarding entry points", () => {
  it("opens real onboarding dialog from NewThread zero-machine pill while preserving unsent draft", async () => {
    setViewportWidth(1280);
    const { source, invites } = makeOnboardingSource({ machines: [] });

    render(<App initialSource={source} initialSignedIn />);
    const textarea = await screen.findByTestId("composer-input");
    fireEvent.change(textarea, { target: { value: "保留的草稿内容" } });

    fireEvent.click(screen.getByTestId("new-thread-machine-btn"));
    expect(await screen.findByTestId("connect-machine-guide")).toBeTruthy();
    expect(await screen.findByTestId("connect-machine-waiting")).toBeTruthy();
    expect(screen.getByTestId("connect-invite-command").textContent).toContain("bosun join --invite");
    expect(screen.getByTestId("connect-invite-command").textContent).toContain("wss://beta.bosun.test");
    expect(invites).toHaveLength(1);

    // Closing dialog revokes active invite and leaves unsent draft intact.
    fireEvent.click(screen.getByTestId("connect-machine-guide-close"));
    await waitFor(() => expect(screen.queryByTestId("connect-machine-guide")).toBeNull());
    expect(invites[0]!.closed).toBe(true);
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("保留的草稿内容");
  });

  it("opens real onboarding dialog from Tasks zero-machine button and Settings (desktop + mobile) with Escape isolation", async () => {
    setViewportWidth(1280);
    const { source, invites } = makeOnboardingSource({ machines: [] });

    render(<App initialSource={source} initialSignedIn />);

    // 1. Tasks empty state -> Connect Machine dialog opens directly
    fireEvent.click(screen.getByTestId("sidebar-tasks-btn"));
    fireEvent.click(await screen.findByTestId("tasks-connect-machine-btn"));
    expect(await screen.findByTestId("connect-machine-waiting")).toBeTruthy();
    fireEvent.click(screen.getByTestId("connect-machine-guide-close"));
    await waitFor(() => expect(screen.queryByTestId("connect-machine-guide")).toBeNull());

    // 2. Desktop Settings -> Machines -> Connect Machine -> Escape closes ONLY modal, keeping Settings open!
    fireEvent.click(screen.getByTestId("sidebar-settings-btn"));
    fireEvent.click(await screen.findByTestId("settings-nav:machines"));
    fireEvent.click(await screen.findByTestId("settings-connect-machine-btn"));
    expect(await screen.findByTestId("connect-machine-guide")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("connect-machine-guide")).toBeNull());
    expect(screen.getByTestId("chat-settings")).toBeTruthy();
    expect(invites.every(inv => inv.closed)).toBe(true);

    // 3. Mobile 390px Settings -> Connect Machine opens in BottomSheet
    cleanup();
    setViewportWidth(390);
    const mobile = makeOnboardingSource({ machines: [] });
    render(<App initialSource={mobile.source} initialSignedIn />);
    fireEvent.click(screen.getByTestId("tab:settings"));
    fireEvent.click(await screen.findByTestId("settings-connect-machine-btn"));
    expect(await screen.findByTestId("connect-machine-guide")).toBeTruthy();
    expect(await screen.findByTestId("connect-machine-waiting")).toBeTruthy();
  });

  it("switches Linux/macOS downloads, toggles install+join vs existing CLI, revokes on regenerate, and completes SAS + approval -> online", async () => {
    const { source, invites, addOnlineMachine, refreshMachines } = makeOnboardingSource({ machines: [] });
    const onClose = vi.fn();
    const onMachinePaired = vi.fn();
    const release = {
      releaseUrl: "https://github.com/bosun-dev/bosun/releases/download/v0.1.4-beta.1/",
      version: "0.1.4-beta.1",
    };

    render(
      <ConnectMachineDialog
        open
        desktop
        source={source}
        cliRelease={release}
        onClose={onClose}
        onMachinePaired={onMachinePaired}
      />,
    );

    expect(await screen.findByTestId("connect-machine-waiting")).toBeTruthy();
    expect(screen.getByTestId("connect-verified-downloads")).toBeTruthy();

    // Platform switch updates archive URL cleanly
    fireEvent.click(screen.getByTestId("connect-platform:linux-x64"));
    expect(screen.getByTestId("connect-download-archive").getAttribute("href")).toBe(
      "https://github.com/bosun-dev/bosun/releases/download/v0.1.4-beta.1/bosun-0.1.4-beta.1-linux-x64.tar.gz",
    );
    fireEvent.click(screen.getByTestId("connect-platform:darwin-arm64"));
    expect(screen.getByTestId("connect-download-archive").getAttribute("href")).toBe(
      "https://github.com/bosun-dev/bosun/releases/download/v0.1.4-beta.1/bosun-0.1.4-beta.1-darwin-arm64.tar.gz",
    );

    // Command mode toggle between install+join and existing CLI
    expect(screen.getByTestId("connect-invite-command").textContent).toContain("install.sh");
    expect(screen.getByTestId("connect-invite-command").textContent).not.toContain("| sh");
    fireEvent.click(screen.getByTestId("connect-mode:existing_cli"));
    expect(screen.getByTestId("connect-invite-command").textContent).toBe(
      `bosun join --invite ${invites[0]!.locator} --relay 'wss://beta.bosun.test'`,
    );

    // Regenerate revokes old invite and creates a fresh locator
    fireEvent.click(screen.getByTestId("connect-invite-regenerate"));
    await waitFor(() => expect(invites).toHaveLength(2));
    expect(invites[0]!.closed).toBe(true);
    expect(invites[1]!.closed).toBe(false);
    expect(screen.getByTestId("connect-invite-command").textContent).toContain(invites[1]!.locator);

    // Machine joins -> SAS verification stage
    const activeInv = invites[1]!;
    const confirmSas = vi.fn(async (matches: boolean) => (matches ? activeInv.candidateDeferred.promise : null));
    await act(async () => {
      activeInv.sasDeferred.resolve({
        sas: "482913",
        stopped: new Promise(() => {}),
        expiresAt: Date.now() + 180_000,
        close: () => {
          activeInv.closed = true;
        },
        confirm: confirmSas,
      });
    });

    expect(await screen.findByTestId("connect-machine-sas")).toBeTruthy();
    expect(screen.getByTestId("connect-sas-digits").textContent).toBe("482 913");

    // Approve SAS -> candidate approval stage
    fireEvent.click(screen.getByTestId("connect-sas-approve"));
    const confirmCandidate = vi.fn(() => activeInv.confirmDeferred.promise);
    await act(async () => {
      activeInv.candidateDeferred.resolve({
        device: "dev-linux-worker-01",
        name: "gpu-worker-01",
        platform: "linux",
        role: "machine",
        stopped: new Promise(() => {}),
        expiresAt: Date.now() + 150_000,
        close: () => {
          activeInv.closed = true;
        },
        confirm: confirmCandidate,
        decline: async () => {},
      });
    });

    expect(await screen.findByTestId("connect-machine-confirm")).toBeTruthy();
    expect(screen.getByTestId("connect-candidate-name").textContent).toBe("gpu-worker-01");
    expect(screen.getByTestId("connect-candidate-device").textContent).toBe("dev-linux-worker-01");

    // Approve candidate -> paired stage & live online status reflection
    fireEvent.click(screen.getByTestId("connect-confirm-approve"));
    await act(async () => {
      activeInv.confirmDeferred.resolve({
        device: "dev-linux-worker-01",
        name: "gpu-worker-01",
        platform: "linux",
      });
    });

    expect(await screen.findByTestId("connect-machine-paired")).toBeTruthy();
    expect(onMachinePaired).toHaveBeenCalledWith("dev-linux-worker-01");
    expect(screen.getByTestId("connect-paired-status").textContent).toContain("正在等待守护进程上报在线状态");

    // Machine publishes discovery online -> status reflects live runtimes immediately
    await act(async () => {
      addOnlineMachine({
        id: "dev-linux-worker-01",
        name: "gpu-worker-01",
        os: "Linux",
        online: true,
        lastSeen: "刚刚",
        projects: [],
        runtimes: [
          {
            id: "claude",
            version: "1.0.0",
            accountCount: 1,
            login: "logged_in",
            healthy: true,
            limits: [],
          },
        ],
      });
    });
    expect(screen.getByTestId("connect-paired-status").textContent).toContain("在线 · 1 个可用运行时");

    fireEvent.click(screen.getByTestId("connect-paired-refresh"));
    expect(refreshMachines).toHaveBeenCalled();
  });

  it("supports Homebrew, curl, and existing CLI modes when cliRelease is null and handles offline retry cleanly", async () => {
    const { source, invites, setConnected, inviteMachine } = makeOnboardingSource({ machines: [], connected: false });

    render(
      <ConnectMachineDialog
        open
        desktop
        source={source}
        cliRelease={null}
        onClose={() => {}}
      />,
    );

    expect(await screen.findByTestId("connect-machine-offline")).toBeTruthy();
    expect(screen.queryByTestId("connect-verified-downloads")).toBeNull();
    expect(inviteMachine).not.toHaveBeenCalled();

    setConnected(true);
    fireEvent.click(screen.getByTestId("connect-machine-retry-btn"));
    expect(await screen.findByTestId("connect-machine-waiting")).toBeTruthy();

    // macOS defaults to Homebrew install + join + launchd service registration.
    fireEvent.click(screen.getByTestId("connect-platform:darwin-arm64"));
    expect(screen.getByTestId("connect-invite-command").textContent).toBe(
      `brew install bosun-hq/tap/bosun && bosun join --invite ${invites[0]!.locator} --relay 'wss://beta.bosun.test' && bosun service install --bin "$(brew --prefix bosun)/bin/bosun"`,
    );
    expect(screen.getByTestId("connect-release-unhosted-note").textContent).toContain("/Applications/Bosun.app/Contents/Helpers/bosun");

    // macOS also supports curl mode using verified latest install.sh (without piping into sh).
    fireEvent.click(screen.getByTestId("connect-mode:curl"));
    expect(screen.getByTestId("connect-invite-command").textContent).toContain(
      "https://github.com/bosun-hq/bosun/releases/latest/download/install.sh",
    );
    expect(screen.getByTestId("connect-invite-command").textContent).not.toContain("| sh");
    expect(screen.getByTestId("connect-invite-command").textContent).toContain(
      `&& ~/.local/bin/bosun join --invite ${invites[0]!.locator} --relay 'wss://beta.bosun.test'`,
    );

    // Linux defaults to curl mode, and also supports Homebrew (--headless) mode.
    fireEvent.click(screen.getByTestId("connect-platform:linux-x64"));
    expect(screen.getByTestId("connect-invite-command").textContent).toContain(
      "https://github.com/bosun-hq/bosun/releases/latest/download/install.sh",
    );
    expect(screen.getByTestId("connect-release-unhosted-note").textContent).toContain("Linux (x86_64)");

    fireEvent.click(screen.getByTestId("connect-mode:homebrew"));
    expect(screen.getByTestId("connect-invite-command").textContent).toBe(
      `brew install bosun-hq/tap/bosun && bosun join --invite ${invites[0]!.locator} --relay 'wss://beta.bosun.test' && bosun service install --headless --bin "$(brew --prefix bosun)/bin/bosun"`,
    );

    // Switching to existing CLI shows the direct bosun join command.
    expect(screen.getByTestId("connect-command-mode")).toBeTruthy();
    fireEvent.click(screen.getByTestId("connect-mode:existing_cli"));
    expect(screen.getByTestId("connect-invite-command").textContent).toBe(
      `bosun join --invite ${invites[0]!.locator} --relay 'wss://beta.bosun.test'`,
    );
    expect(screen.queryByTestId("connect-verified-downloads")).toBeNull();
  });

  it.each([
    [new ProtocolError("pair_closed", "relay connection closed during pairing"), "连接已断开，机器没有加入。请重新生成命令。"],
    [new ProtocolError("invalid", "unexpected rendezvous response"), "机器配对未能完成，请重试。"],
    [new TypeError("Failed to fetch"), "机器配对未能完成，请重试。"],
  ])("says in Chinese why pairing stopped (%s)", async (error, text) => {
    const { source, inviteMachine } = makeOnboardingSource({ machines: [], connected: true });
    inviteMachine.mockRejectedValue(error);
    render(<ConnectMachineDialog open desktop source={source} cliRelease={null} onClose={() => {}} />);
    const alert = await screen.findByTestId("connect-machine-error");
    expect(alert).toHaveTextContent(text);
    expect(alert).not.toHaveTextContent(error.message);
  });

  describe("in the desktop app", () => {
    const machine = { device: "dev_box", name: "build-box", platform: "linux" };
    const digits = { stage: "digits", digits: "012345" };
    const confirm = { stage: "confirm", ...machine };
    type Stage = Record<string, string>;
    const openInDesktop = (machineInvites: boolean, stages: (Stage | Promise<Stage>)[] = [digits, confirm, { stage: "paired", ...machine }]) => {
      const kinds: string[] = [];
      const source = new DesktopBridgeDataSource(
        { baseUrl: "http://127.0.0.1:45679", token: "t", client: "bosun-desktop", machineInvites },
        {
          state: {
            connectionState: "connected", authState: { accountId: "acc_desk", deviceId: "dev_desk" },
            machines: [], projects: [], threads: [], attention: [], subtasks: [],
            usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
          },
          threadDetails: {},
        } as unknown as ConstructorParameters<typeof DesktopBridgeDataSource>[1],
        {
          fetchImpl: async (_url, init) => {
            const { kind } = JSON.parse(String(init?.body)) as { kind: string };
            kinds.push(kind);
            const outcome = kind === "createMachineInvite"
              ? { id: "inv_1", locator: "A".repeat(22), relayUrl: "wss://relay.bosun.test/ws", expiresAt: Date.now() + 300_000 }
              : kind === "pollMachineInvite" ? { invite: await stages.shift() } : {};
            return Response.json({ ok: true, outcome });
          },
        },
      );
      const { unmount } = render(<ConnectMachineDialog open desktop source={source} cliRelease={null} onClose={() => {}} />);
      return { kinds, close: () => { unmount(); source.close(); } };
    };

    it("pairs a machine through the host", async () => {
      const { close } = openInDesktop(true);
      expect((await screen.findByTestId("connect-sas-digits")).textContent).toBe("012 345");
      fireEvent.click(screen.getByTestId("connect-sas-approve"));
      expect((await screen.findByTestId("connect-candidate-name")).textContent).toBe("build-box");
      fireEvent.click(screen.getByTestId("connect-confirm-approve"));
      expect((await screen.findByTestId("connect-machine-paired")).textContent).toContain("build-box 已加入账号");
      close();
    });

    it.each([["connect-sas-digits", [digits]], ["connect-candidate-name", [digits, confirm]]])(
      "says at once that the machine went away (%s)", async (shown, stages) => {
        const gone = deferred<Stage>();
        const { kinds, close } = openInDesktop(true, [...stages, gone.promise]);
        await screen.findByTestId("connect-sas-digits");
        if (stages.length > 1) fireEvent.click(screen.getByTestId("connect-sas-approve"));
        await screen.findByTestId(shown);
        gone.resolve({ stage: "failed", code: "pair_closed" });
        expect(await screen.findByTestId("connect-machine-error")).toHaveTextContent("连接已断开，机器没有加入。请重新生成命令。");
        await waitFor(() => expect(kinds.at(-1)).toBe("cancelMachineInvite"));
        close();
      });

    it("says that a host without machine invites cannot do it", async () => {
      const { kinds, close } = openInDesktop(false);
      expect((await screen.findByTestId("connect-machine-unsupported")).textContent).toContain("当前会话不支持直接生成邀请码");
      expect(kinds).toEqual([]);
      close();
    });
  });
});
