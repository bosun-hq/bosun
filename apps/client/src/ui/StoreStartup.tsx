import { signal, Text, View, type JSX } from "nsh";
import type { DataSource } from "../data/source";
import { decisionGuard } from "./decisionGuard";
import { Button } from "./kit";

const messages = {
  STORE_BUSY: "Bosun 的另一个实例正在使用本地数据库。关闭该实例后重试。",
  STORE_OPENING: "本地数据库仍在打开。请稍后重试。",
  STORE_TIMEOUT: "打开本地数据库超时。请检查系统凭据存储后重试。",
  STORE_CREDENTIAL_LOCKED: "无法访问本地数据库密钥。请解锁系统凭据存储或允许 Bosun 访问密钥后重试。",
  STORE_CREDENTIAL_MISSING: "找不到本地数据库密钥。",
  STORE_UNREADABLE: "无法用现有密钥读取本地数据库。",
  STORE_RESET_NOT_ALLOWED: "本地数据库状态已变化。请重试打开。",
  UNKNOWN: "无法打开本地消息数据库。",
} as const;

type Failure = keyof typeof messages;
type StartupState =
  | { kind: "loading"; resetting: boolean }
  | { kind: "error"; failure: Failure }
  | { kind: "ready"; source: DataSource | null };

function failureOf(error: unknown): Failure {
  const code = String(error).match(/\bSTORE_[A-Z_]+\b/)?.[0];
  return code && Object.hasOwn(messages, code) ? code as Failure : "UNKNOWN";
}

async function withTimeout<T>(operation: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("STORE_TIMEOUT")), timeoutMs); }),
      operation(),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function StoreStartup(props: {
  open: () => Promise<DataSource | null>;
  reset: () => Promise<void>;
  render: (source: DataSource | null) => JSX.Element;
  timeoutMs?: number;
}) {
  const state = signal<StartupState>({ kind: "loading", resetting: false });
  const confirming = signal(false);
  // 确认重置 deletes local data: it waits out the press delay from the moment the confirmation shows, and a press decides only with its press-down on it.
  const resetGuard = decisionGuard({ key: () => `store-reset|${confirming()}` });
  const timeout = props.timeoutMs ?? 8_000;
  const load = async (reset: boolean) => {
    state.set({ kind: "loading", resetting: reset });
    confirming.set(false);
    try {
      if (reset) await withTimeout(props.reset, timeout);
      state.set({ kind: "ready", source: await withTimeout(props.open, timeout) });
    } catch (cause) {
      state.set({ kind: "error", failure: failureOf(cause) });
    }
  };
  void load(false);

  const ready = () => {
    const current = state();
    return current.kind === "ready" ? current : null;
  };
  const failure = () => {
    const current = state();
    return current.kind === "error" ? current.failure : null;
  };
  const recoverable = () => failure() === "STORE_CREDENTIAL_MISSING" || failure() === "STORE_UNREADABLE";
  const loadingText = () => {
    const current = state();
    return current.kind === "loading" && current.resetting ? "正在重置本地数据库…" : "正在打开消息…";
  };

  return (
    <If when={ready()} else={
      <View class="flex-1 items-center justify-center px-6 bg-background">
        <View class="w-full max-w-[480px] items-center gap-3">
          <If when={failure()} else={<Text testID="store-loading" class="text-sm text-body">{loadingText()}</Text>}>
            {(reason) => (
              <>
                <Text testID={`store-error:${reason()}`} class="text-center text-sm text-body">{messages[reason()]}</Text>
                <If when={recoverable()}>
                  <Text class="text-center text-sm text-description">
                    重置会删除本地设置、未同步的草稿和未确认的命令。已同步的历史可在重新连接后恢复。
                  </Text>
                </If>
                <View class="flex-row justify-center gap-2">
                  <If when={confirming()} else={
                    <>
                      <Button testID="store-retry" label={reason() === "STORE_CREDENTIAL_LOCKED" ? "解锁后重试" : "重试"}
                        onPress={() => { if (failure()) void load(false); }} />
                      <If when={recoverable()}>
                        <Button testID="store-reset" label="重置本地数据库…" onPress={() => confirming.set(true)} />
                      </If>
                    </>
                  }>
                    <Button testID="store-reset-cancel" label="取消" onPress={() => confirming.set(false)} />
                    <Button testID="store-reset-confirm" label="确认重置" variant="primary" disabled={resetGuard.locked()} viewRef={resetGuard.rowRef} onLayout={resetGuard.onLayout}
                      press={resetGuard.press("confirm", () => { if (recoverable() && confirming()) void load(true); })} />
                  </If>
                </View>
              </>
            )}
          </If>
        </View>
      </View>
    }>
      {(value) => props.render(value().source)}
    </If>
  );
}

/** The cached projection holds no threads yet: nothing to show, and nothing invented in its place. */
export function StoreEmpty() {
  return (
    <View class="flex-1 items-center justify-center bg-background px-6">
      <Text testID="store-empty" class="text-sm text-description">本地还没有消息历史</Text>
    </View>
  );
}

/** The entry of a platform without the signed session: the cached history, or an honest empty state. */
export function CachedStartup(props: {
  open: () => Promise<DataSource | null>;
  reset: () => Promise<void>;
  render: (source: DataSource) => JSX.Element;
  timeoutMs?: number;
}) {
  return (
    <StoreStartup
      open={props.open}
      reset={props.reset}
      {...(props.timeoutMs !== undefined && { timeoutMs: props.timeoutMs })}
      render={(source) => source ? props.render(source) : <StoreEmpty />}
    />
  );
}
