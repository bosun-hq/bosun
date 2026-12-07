// 需要密钥 (secret_request, docs/protocol.md §3.3; Desktop-Secret-Request): the agent asks for a
// credential. The value is typed here, masked, and handed to the data source, which seals it to the
// target machine (the fake drops it). It never enters an item, the timeline or a log.
//
// The request offers up to three deliveries (src/data/secrets.ts). With more than one they show as
// a single-choice group: `use` (bosund's HTTP broker; the agent never sees the value) is
// preselected when offered; `runtime_login` and `file` weaken isolation and must be selected explicitly.
// After a runtime login the credential lives in the runtime's own store: Bosun cannot expire or
// delete it. There is no re-request button: the protocol has no command for it.
import { effect, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { defaultDelivery, deletable, formatSecretLifetime, offeredDeliveries } from "../../data/secrets";
import type { SecretDelivery, SecretItem } from "../../data/types";
import type { Store } from "../../store";
import { decisionGuard } from "../decisionGuard";
import { Badge, Button, Icon, IconButton, ink, TaskCard, type Tone } from "../kit";
import { measured } from "../measure";
import { Indicator, Origin } from "./parts";
import { openExternalLink, parseWebUrl } from "../web-url";
import { cardFocus } from "../waitingWalk";

export const CHILD_SECRET_WAIT = "此子会话无法填写或拒绝密钥请求。";
export const CHILD_SECRET_FAILED = "未能确认密钥请求的处理结果。";

export const secretDecisionKey = (s: Store, item: SecretItem) =>
  JSON.stringify([s.loadedId(), item.id, item.state, item.binding]);

/** A secret or an explicit delivery choice typed for one child request never prefills its replacement. */
export function secretField<T>(s: Store, item: SecretItem, field: string, fallback: T): T {
  if (s.readOnlyChild() && s.card(item.id, "requestKey", "") !== secretDecisionKey(s, item)) return fallback;
  return s.card<T>(item.id, field, fallback);
}

export function setSecretFields(s: Store, item: SecretItem, fields: Record<string, unknown>): void {
  if (s.readOnlyChild()) {
    const requestKey = secretDecisionKey(s, item);
    if (s.card(item.id, "requestKey", "") !== requestKey) s.clearCard(item.id);
    s.setCard(item.id, { ...fields, requestKey });
  } else {
    s.setCard(item.id, fields);
  }
}

export const look: Record<SecretItem["state"], { text: string; tone: Tone }> = {
  waiting: { text: "等你填写", tone: "info" },
  saved: { text: "已保存", tone: "success" },
  declined: { text: "已拒绝", tone: "neutral" },
  expired: { text: "已过期", tone: "muted" },
  deleted: { text: "已删除", tone: "muted" },
  cancelled: { text: "已取消", tone: "muted" },
};

/** The host of an address an agent supplied, as `URL` reads it (punycode, no login): empty for an address that is not a plain http(s) one,
 * which gets no button (an address with a login, `https://good.com@evil.com`, would show a host that is not the one asked). */
export const host = (url: string) => {
  const web = parseWebUrl(url);
  return web.ok ? web.host : "";
};
export const runtimeOf = (item: SecretItem) => item.login?.runtime ?? item.runtime;

/** The option's title in the delivery group. */
export function deliveryLabel(item: SecretItem, d: SecretDelivery): string {
  if (d === "use") return `由 bosund 代为调用 ${item.consumer?.host ?? ""}（推荐）`;
  if (d === "runtime_login") return `交给 ${runtimeOf(item)} 保存，之后由 ${runtimeOf(item)} 管理`;
  return "存成本机文件";
}

/** What happens to the value with this delivery: shown before saving. */
export function deliveryText(item: SecretItem, d: SecretDelivery | null, machine = item.machine): string {
  const keep = formatSecretLifetime(item);
  if (d === "use") return `只加密发给 ${machine}，值只在 bosund 内存里，由它代为调用 ${item.consumer?.host ?? ""}，${keep}。智能体拿不到这个值，也不会进入对话记录。`;
  if (d === "runtime_login") {
    const r = runtimeOf(item);
    return `只加密发给 ${machine}，交给 ${r} 登录后由 ${r} 自己保存。之后 Bosun 无法让它过期或删除，需在 ${r} 中退出登录才能清除；${r} 的凭据文件通常同一用户运行的工具都能读到。`;
  }
  if (d === "file") return `只加密发给 ${machine}，存成本机私密文件，${keep}。不进入对话记录，也不会发给模型；同一用户运行的工具都能读到这个文件。`;
  return "请选择一种交付方式，选好才能保存。";
}

/** What Bosun still holds after saving, and what deleting it removes. */
export function savedText(item: SecretItem): { chip: string; lifetime: string | null; deleteLabel: string | null } {
  const d = item.provided?.delivery;
  const r = runtimeOf(item);
  if (d === "runtime_login") return { chip: `已交给 ${r} 保存，需在 ${r} 中退出登录才能清除`, lifetime: null, deleteLabel: null };
  if (d === "file") return { chip: "文件 · 0600 · 同一用户的工具可读", lifetime: item.provided?.deleteIn ?? null, deleteLabel: "立即删除" };
  return { chip: `代为调用 · ${item.consumer?.host ?? ""}`, lifetime: item.provided?.deleteIn ?? null, deleteLabel: "立即删除" };
}

/** The delivery on this card: an explicit choice here, else `use` when offered; never seeded from anything else. */
export function secretDelivery(s: Store, item: SecretItem): SecretDelivery | null {
  const picked = secretField<SecretDelivery | null>(s, item, "delivery", null);
  return picked && offeredDeliveries(item).includes(picked) ? picked : defaultDelivery(item);
}

/** Disable the card even if the writer's expiry record cannot reach the client yet. */
export function useSecretState(item: () => SecretItem, store: Store) {
  const expired = signal(false);
  effect(() => {
    const current = item();
    const until = current.state === "waiting" ? current.expiresAt : current.state === "saved" ? current.provided?.deleteAt : undefined;
    expired.set(false);
    if (until === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const remaining = until - Date.now();
      if (remaining > 0) {
        timer = setTimeout(tick, Math.min(remaining, 2_147_483_647));
      } else {
        store.clearCard(current.id);
        expired.set(true);
      }
    };
    tick();
    return () => clearTimeout(timer);
  });
  return () => expired() ? "expired" : item().state;
}

export function secretInactiveText(item: SecretItem, state: "expired" | "cancelled"): string {
  if (state === "expired") return item.provided ? "已交付的密钥已到期。" : "请求已过期。请让智能体重新请求。";
  if (item.cancelReason === "runtime_restarted") return "运行时已重启。请让智能体重新请求。";
  if (item.cancelReason === "runtime_switched") return "运行时已切换。请让智能体重新请求。";
  return "请求已取消。";
}

/** 安全保存: hands the typed value to the store, which seals it to the target machine. The value leaves the client
 * state as it is sent; it never enters an item, the timeline or a log. */
export function saveSecret(s: Store, item: SecretItem): void {
  const v = secretField(s, item, "value", "");
  const d = secretDelivery(s, item);
  if (!v || !d) return;
  if (s.readOnlyChild()) {
    void s.resolveChildSecret(item, { value: v, delivery: d });
    return;
  }
  s.clearCard(item.id);
  void s.provideSecret(item.id, v, d);
}

/** 拒绝: the agent hears "用户拒绝提供"; nothing typed is sent. */
export function declineSecretRequest(s: Store, item: SecretItem): void {
  if (s.readOnlyChild()) {
    void s.resolveChildSecret(item, { decline: true });
    return;
  }
  s.clearCard(item.id);
  void s.declineSecret(item.id);
}

function Waiting(props: { item: () => SecretItem; store: Store }) {
  const s = props.store;
  const id = () => props.item().id;
  const value = () => secretField(s, props.item(), "value", "");
  const shown = () => secretField(s, props.item(), "shown", false);
  const delivery = () => secretDelivery(s, props.item());
  const reduced = () => delivery() !== "use";
  // 安全保存 and 拒绝 answer the request: pressed down and released on the same button of this request, after the card has settled.
  const guard = decisionGuard({ key: () => secretDecisionKey(s, props.item()) });
  const disabled = () => guard.locked() || s.deciding(id());
  const save = () => { if (!disabled()) saveSecret(s, props.item()); };
  return (
    <>
      <If when={props.item().url}>
        {(url) => (
          <If when={host(url())} else={<Text testID={`secret-url:${id()}`} class="text-xs text-description">地址无法确认，不提供链接</Text>}>
            <View class="self-start">
              <Button
                testID={`secret-url:${id()}`}
                label={`打开 ${host(url())}`}
                compact
                leading={<Icon name="external" size={14} />}
                onPress={() => { openExternalLink(url()); }}
              />
            </View>
          </If>
        )}
      </If>
      <View ref={guard.rowRef} onLayout={guard.onLayout} class="flex-row items-center gap-2">
        <View
          class="h-9 min-w-0 flex-1 flex-row items-center gap-1.5 rounded-[10px] bg-surface pl-3 pr-1"
          classList={{ "border-2 border-info-fg": !!value(), "border border-border": !value() }}
        >
          <Input
            testID={`secret-input:${id()}`}
            accessibilityLabel={props.item().label}
            placeholder="sk-…"
            masked={!shown()}
            autoCorrect={false}
            autoCapitalize="none"
            value={value()}
            onChange={({ value }) => setSecretFields(s, props.item(), { value })}
            onSubmit={save}
            class="flex-1 font-mono text-[13px] text-body placeholder:text-helper"
          />
          <IconButton
            testID={`secret-eye:${id()}`}
            icon={shown() ? "eyeOff" : "eye"}
            label={shown() ? "隐藏" : "显示"}
            size={28}
            onPress={() => setSecretFields(s, props.item(), { shown: !shown() })}
          />
        </View>
        <Button testID={`secret-save:${id()}`} label="安全保存" variant="primary" disabled={!value() || !delivery() || disabled()}
          press={guard.press("save", () => saveSecret(s, props.item()))} />
        <Button
          testID={`secret-decline:${id()}`}
          label="拒绝"
          variant="tertiary"
          disabled={disabled()}
          press={guard.press("decline", () => declineSecretRequest(s, props.item()), { narrow: true })}
        />
      </View>
      <If when={s.card(id(), "decisionFailed", false)}>
        <Text class="text-xs text-warning-fg">{CHILD_SECRET_FAILED}</Text>
      </If>
      <View role="radiogroup" accessibilityLabel="交付方式" testID={`secret-deliveries:${id()}`} class="gap-1">
        <Each of={offeredDeliveries(props.item())} key={(d) => d}>
          {(d) => (
            <View
              ref={measured(`p5:sec-radio:${id()}:${d()}`)}
              role="radio"
              testID={`secret-delivery:${id()}:${d()}`}
              accessibilityLabel={deliveryLabel(props.item(), d())}
              accessibilityState={{ checked: delivery() === d() }}
              onPress={() => setSecretFields(s, props.item(), { delivery: d() })}
              class="max-w-full flex-row items-start gap-2 self-start"
            >
              <View class="shrink-0" testID={delivery() === d() ? `secret-chosen:${id()}:${d()}` : undefined}>
                <Indicator checked={delivery() === d()} multi={false} />
              </View>
              <Text class="min-w-0 shrink text-xs leading-[18px] text-subtitle">{deliveryLabel(props.item(), d())}</Text>
            </View>
          )}
        </Each>
      </View>
      <View class="flex-row items-start gap-1.5">
        <View class="mt-px">
          <Icon name="shield" size={13} color={reduced() ? ink.warningFg : ink.description} />
        </View>
        <Text
          testID={`secret-note:${id()}`}
          class="flex-1 text-xs leading-4"
          classList={{ "text-warning-fg": reduced(), "text-description": !reduced() }}
        >
          {deliveryText(props.item(), delivery(), s.machineLabel(props.item().machine))}
        </Text>
      </View>
    </>
  );
}

export function SecretCard(props: { item: () => SecretItem; store: Store }) {
  const s = props.store;
  const st = useSecretState(props.item, s);
  const canResolve = () => st() === "waiting" && s.canResolveSecret(props.item());
  const historical = () => st() === "waiting" && !canResolve();
  const childBlocked = () => historical() && (s.readOnlyChild() || props.item().unavailable);
  const id = () => props.item().id;
  const saved = () => savedText(props.item());
  const deleting = signal(false);
  const removeSaved = () => {
    if (deleting()) return;
    deleting.set(true);
    void s.deleteSecret(id()).finally(() => deleting.set(false));
  };
  return (
    <TaskCard
      testID={`secret:${id()}`}
      focusRequest={st() === "waiting" && canResolve() ? cardFocus(s, id) : undefined}
      label={`需要密钥：${childBlocked() ? "无法在此回答" : look[st()].text}`}
      ring={st() === "waiting" && !historical() ? "info" : "neutral"}
      icon="key"
      header={<Origin what="需要密钥" machine={s.machineLabel(props.item().machine)} runtime={props.item().runtime} />}
      badge={<Badge text={childBlocked() ? "无法在此回答" : historical() ? "历史密钥请求" : look[st()].text} tone={historical() ? "muted" : look[st()].tone} />}
    >
      <Text class="text-sm font-semibold text-title">{props.item().label}</Text>
      <If when={st() === "waiting"}>
        <Text class="text-[13px] leading-5 text-subtitle">{props.item().reason}</Text>
        <If when={canResolve()}><Waiting item={props.item} store={s} /></If>
        <If when={childBlocked()}><Text class="text-xs text-description">{CHILD_SECRET_WAIT}</Text></If>
      </If>
      <If when={st() === "saved"}>
        <View class="flex-row items-center gap-2">
          <View class="shrink-0"><Icon name="check" size={14} color={ink.successFg} /></View>
          <Text class="min-w-0 flex-1 text-[13px] text-subtitle">{props.item().resolution ?? ""}</Text>
        </View>
        <View class="flex-row flex-wrap items-center gap-2">
          <View class="min-w-0 max-w-full shrink rounded-md bg-fill-weak px-2 py-1">
            <Text class="min-w-0 shrink text-xs text-subtitle">{saved().chip}</Text>
          </View>
          <If when={saved().lifetime}>{(l) => <Text class="shrink-0 text-xs text-description">{l()}</Text>}</If>
          <View class="flex-1" />
          <If when={!s.readOnly() && props.item().provided && deletable(props.item().provided!.delivery) ? saved().deleteLabel : null}>
            {(label) => <Button testID={`secret-delete:${id()}`} label={label()} variant="tertiary" compact disabled={deleting()} onPress={removeSaved} />}
          </If>
        </View>
      </If>
      <If when={st() === "declined"}>
        <Text class="text-[13px] text-subtitle">{`你拒绝了，${props.item().runtime} 收到「用户拒绝提供」，会换一种方式继续或停下来问你。`}</Text>
      </If>
      <If when={st() === "expired" || st() === "cancelled"}>
        <Text class="text-[13px] text-subtitle">{secretInactiveText(props.item(), st() === "expired" ? "expired" : "cancelled")}</Text>
      </If>
      <If when={st() === "deleted"}>
        <Text class="text-[13px] text-subtitle">{props.item().resolution ?? "已删除"}</Text>
      </If>
    </TaskCard>
  );
}
