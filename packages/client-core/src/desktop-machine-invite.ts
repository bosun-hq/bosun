import { waitForPair } from "@bosun/identity";
import { ProtocolError } from "@bosun/protocol";
import { machineInviteCommand } from "./machine-onboarding.ts";
import type { MachineInviteCandidate, MachineInviteHandle, MachineInviteSasPrompt } from "./types.ts";

type Outcome = Record<string, unknown>;
type Dispatch = (action: Record<string, unknown>, init?: { keepalive?: boolean }) => Promise<Outcome>;

/** One step of `MachineInviteStage` in the engine. */
type Stage = { stage: "waiting" | "digits" | "confirm" | "paired" | "failed" } & Outcome;

/** Codes without a text of their own in the dialog. The errors of the host and of the relay are English and for logs. */
export const PAIRING_ERROR_TEXT: Readonly<Record<string, string>> = {
  cancelled: "本次机器配对已取消，请重新生成命令。",
  pair_closed: "与目标机器的连接已断开，机器没有加入。请重新生成命令。",
  revoked: "这台机器已被移出账号，不能用原来的身份重新加入。",
  revoked_device: "当前设备已被移出账号，不能添加机器。",
  fork: "设备列表出现冲突，暂时不能添加机器。",
  rate_limit: "请求过于频繁，请稍后再试。",
};

const failure = (code: string) => new ProtocolError(code, PAIRING_ERROR_TEXT[code] ?? "机器配对未能完成，请重试。");

const text = (value: unknown): string => {
  if (typeof value !== "string" || !value) throw failure("failed");
  return value;
};

/**
 * The browser's `inviteMachine` for the desktop app. The engine holds the room, the keys and the
 * channel. This page shows each step and sends back what the person answers.
 */
export async function inviteMachineOnDesktop(dispatch: Dispatch, signal?: AbortSignal): Promise<MachineInviteHandle> {
  const send: Dispatch = async (action, init) => {
    try {
      return await dispatch(action, init);
    } catch (err) {
      throw failure(err instanceof ProtocolError ? err.code : "failed");
    }
  };

  signal?.throwIfAborted();
  const created = await send({ kind: "createMachineInvite" });
  const id = text(created.id);
  const lifetime = new AbortController();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    globalThis.removeEventListener?.("pagehide", close);
    signal?.removeEventListener("abort", close);
    lifetime.abort(failure("cancelled"));
    // The page can be on its way out, so the request must outlive it.
    void send({ kind: "cancelMachineInvite", id }, { keepalive: true }).catch(() => {});
  };
  // A reload drops the dialog, but not the engine that holds the room.
  globalThis.addEventListener?.("pagehide", close);
  signal?.addEventListener("abort", close, { once: true });
  if (signal?.aborted) {
    close();
    signal.throwIfAborted();
  }

  const { expiresAt, relayUrl } = created;
  const locator = String(created.locator);
  const command = typeof relayUrl === "string" ? machineInviteCommand(locator, relayUrl) : null;
  if (!command || typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) {
    close();
    throw new ProtocolError("invalid_relay", "当前服务器地址格式不支持生成机器配对命令");
  }

  /** Runs one step. Whatever ends it early also ends the invite, and so does the `last` step. */
  const step = async <T,>(
    outer: AbortSignal | undefined,
    run: (active: AbortSignal) => Promise<T>,
    last = false,
  ): Promise<T> => {
    const active = outer ? AbortSignal.any([outer, lifetime.signal]) : lifetime.signal;
    active.throwIfAborted();
    let goesOn = false;
    try {
      const result = await waitForPair(run(active), active);
      goesOn = !last;
      return result;
    } finally {
      if (!goesOn) close();
    }
  };

  /** Waits until the engine has left the stage `seen`. */
  const after = async (seen: Stage["stage"], active: AbortSignal): Promise<Stage> => {
    for (;;) {
      active.throwIfAborted();
      const { invite } = await send({ kind: "pollMachineInvite", id, seen });
      const next = invite as Stage | undefined;
      if (next?.stage !== seen) return next ?? { stage: "failed", code: "failed" };
    }
  };

  const expect = async (stage: Stage["stage"], seen: Stage["stage"], active: AbortSignal): Promise<Stage> => {
    const next = await after(seen, active);
    if (next.stage === stage) return next;
    throw failure(next.stage === "failed" && typeof next.code === "string" ? next.code : "failed");
  };

  const refuse = async (question: Record<string, unknown>, seen: Stage["stage"], active: AbortSignal): Promise<void> => {
    // The machine is told of the refusal before the room closes. It may also have refused first.
    const code = await send({ kind: "answerMachineInvite", id, ...question, accept: false })
      .then(() => after(seen, active))
      .then(end => end.code, (err: ProtocolError) => err.code);
    if (code !== "declined") throw failure(typeof code === "string" ? code : "failed");
  };

  const once = () => {
    let done = false;
    return () => {
      if (done) throw new ProtocolError("invalid", "配对确认已提交");
      done = true;
    };
  };

  const candidate = (shown: Stage): MachineInviteCandidate => {
    const machine = { device: text(shown.device), name: text(shown.name), platform: text(shown.platform) };
    const decide = once();
    return {
      ...machine,
      role: "machine",
      expiresAt,
      close,
      confirm: confirmSignal => {
        decide();
        return step(confirmSignal, async active => {
          await send({ kind: "answerMachineInvite", id, machine: machine.device, accept: true });
          const paired = await expect("paired", "confirm", active);
          if (paired.device !== machine.device) throw failure("failed");
          return machine;
        }, true);
      },
      decline: declineSignal => {
        decide();
        return step(declineSignal, active => refuse({ machine: machine.device }, "confirm", active), true);
      },
    };
  };

  const startComparing = once();
  return {
    locator,
    command,
    relayOrigin: new URL(relayUrl as string).origin,
    expiresAt,
    close,
    compare: async (compareSignal): Promise<MachineInviteSasPrompt> => {
      startComparing();
      const { digits: sas } = await step(compareSignal, active => expect("digits", "waiting", active));
      if (typeof sas !== "string" || !/^\d{6}$/.test(sas)) {
        close();
        throw new ProtocolError("failed", "配对验证码格式无效");
      }
      const decide = once();
      return {
        sas,
        expiresAt,
        close,
        confirm: async (matches, decisionSignal) => {
          decide();
          return step(decisionSignal, async active => {
            if (!matches) {
              await refuse({}, "digits", active);
              return null;
            }
            await send({ kind: "answerMachineInvite", id, accept: true });
            return candidate(await expect("confirm", "digits", active));
          }, !matches);
        },
      };
    },
  };
}
