// 需要密钥 on the iPhone (Mobile-Secret-Request; protocol §3.3 secret_request): the agent asks for a credential. The value is typed
// in a secure field and handed to the data source, which seals it to the target machine; it never enters an item, the
// timeline or a log, and the card forgets it as it is sent. 安全保存 and 拒绝 are 50pt pills.
//
// Data gap: the board's last line ends "保存前需要面容 ID。" The platform has no biometric prompt reachable from nsh
// (no module in nsh 0.6.1, none in ext/), so that requirement is not drawn and nothing pretends to check it.
import { signal, Text, token, View } from "nsh";
import { deletable, formatSecretLifetime, offeredDeliveries } from "../../../data/secrets";
import type { SecretDelivery, SecretItem } from "../../../data/types";
import type { Store } from "../../../store";
import { CHILD_SECRET_FAILED, CHILD_SECRET_WAIT, declineSecretRequest, deliveryLabel, deliveryText, host, look, saveSecret, savedText, secretDecisionKey, secretDelivery, secretField, secretInactiveText, setSecretFields, useSecretState } from "../../cards/SecretCard";
import { Icon } from "../../kit";
import { openExternalLink } from "../../web-url";
import { decisionGuard } from "../../decisionGuard";
import { touch } from "../touch";
import { Caption, CardBadge, CardButton, CardField, LinkRow, PhoneCard } from "./kit";

/** The line under the buttons: what happens to the value with this delivery. The board's wording for the broker; the
 * desktop card's own text for a delivery that weakens isolation, so it is never described as safer than it is. */
export function secretNote(item: SecretItem, delivery: SecretDelivery | null, machine = item.machine): string {
  return delivery === "use"
    ? `只加密发给 ${machine}，${formatSecretLifetime(item)}；不进入对话记录，也不发给模型。`
    : deliveryText(item, delivery, machine);
}

function Waiting(props: { item: () => SecretItem; store: Store }) {
  const s = props.store;
  const id = () => props.item().id;
  const value = () => secretField(s, props.item(), "value", "");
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
          <If when={host(url())} else={<Caption>地址无法确认，不提供链接。</Caption>}>
            <LinkRow testID={`secret-url:${id()}`} tone="info" label={`打开 ${host(url())} ↗`} onPress={() => { openExternalLink(url()); }} />
          </If>
        )}
      </If>
      <CardField large masked testID={`secret-input:${id()}`} label={props.item().label} placeholder="粘贴 key" value={value()}
        onChange={(next) => setSecretFields(s, props.item(), { value: next })} onSubmit={save} />
      <View role="radiogroup" accessibilityLabel="交付方式" testID={`secret-deliveries:${id()}`}>
        <Each of={offeredDeliveries(props.item())} key={(d) => d}>
          {(d) => (
            <View ref={touch(`secret-delivery:${id()}:${d()}`)} role="radio" testID={`secret-delivery:${id()}:${d()}`}
              accessibilityLabel={deliveryLabel(props.item(), d())} accessibilityState={{ checked: delivery() === d() }}
              onPress={() => setSecretFields(s, props.item(), { delivery: d() })} class="flex-row items-center gap-2.5" style={{ minHeight: 44 }}>
              <View class="items-center justify-center rounded-full border-[1.5px]"
                classList={{ "border-primary bg-primary": delivery() === d(), "border-border": delivery() !== d() }} style={{ width: 20, height: 20 }}>
                <If when={delivery() === d()}><Icon name="check" size={12} color={token("primary-foreground")} /></If>
              </View>
              <Text class="min-w-0 flex-1 text-[15px] leading-5 text-subtitle">{deliveryLabel(props.item(), d())}</Text>
            </View>
          )}
        </Each>
      </View>
      <View ref={guard.rowRef} onLayout={guard.onLayout} class="flex-row gap-2">
        <CardButton large grow variant="primary" testID={`secret-save:${id()}`} label="安全保存" disabled={!value() || !delivery() || disabled()}
          press={guard.press("save", () => saveSecret(s, props.item()))} />
        <CardButton large testID={`secret-decline:${id()}`} label="拒绝" disabled={disabled()}
          press={guard.press("decline", () => declineSecretRequest(s, props.item()), { narrow: true })} />
      </View>
      <If when={s.card(id(), "decisionFailed", false)}><Caption tone="warning">{CHILD_SECRET_FAILED}</Caption></If>
      <Caption testID={`secret-note:${id()}`} tone={reduced() ? "warning" : "description"}>{secretNote(props.item(), delivery(), s.machineLabel(props.item().machine))}</Caption>
    </>
  );
}

export function MobileSecretCard(props: { item: () => SecretItem; store: Store }) {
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
    <PhoneCard
      testID={`secret:${id()}`}
      label={`需要密钥：${childBlocked() ? "无法在此回答" : look[st()].text}`}
      ring={st() === "waiting" && !historical() ? "info" : "neutral"}
      icon="key"
      title={["需要密钥", props.item().runtime].filter(Boolean).join(" · ")}
      badge={<CardBadge large text={childBlocked() ? "无法在此回答" : historical() ? "历史密钥请求" : look[st()].text} tone={historical() ? "muted" : look[st()].tone} />}
    >
      <Text class="text-[17px] font-semibold leading-6 text-title">{props.item().label}</Text>
      <If when={st() === "waiting"}>
        <Text class="text-[15px] leading-[21px] text-subtitle">{props.item().reason}</Text>
        <If when={canResolve()}><Waiting item={props.item} store={s} /></If>
        <If when={childBlocked()}><Caption>{CHILD_SECRET_WAIT}</Caption></If>
      </If>
      <If when={st() === "saved"}>
        <View class="flex-row items-start gap-2">
          <View class="pt-0.5"><Icon name="check" size={14} color={token("success-fg")} /></View>
          <Text class="min-w-0 flex-1 text-[15px] leading-5 text-subtitle">{props.item().resolution ?? ""}</Text>
        </View>
        <View class="flex-row flex-wrap items-center gap-2">
          <View class="shrink rounded-md bg-fill-weak px-2 py-1">
            <Text class="text-[13px] text-subtitle">{saved().chip}</Text>
          </View>
          <If when={saved().lifetime}>{(l) => <Text class="text-[13px] text-description">{l()}</Text>}</If>
        </View>
        <If when={!s.readOnly() && props.item().provided && deletable(props.item().provided!.delivery) ? saved().deleteLabel : null}>
          {(label) => <View class="self-start"><CardButton testID={`secret-delete:${id()}`} label={label()} variant="plain" disabled={deleting()} onPress={removeSaved} /></View>}
        </If>
      </If>
      <If when={st() === "declined"}>
        <Text class="text-[15px] leading-[21px] text-subtitle">{`你拒绝了，${props.item().runtime} 收到「用户拒绝提供」，会换一种方式继续或停下来问你。`}</Text>
      </If>
      <If when={st() === "expired" || st() === "cancelled"}>
        <Text class="text-[15px] leading-[21px] text-subtitle">{secretInactiveText(props.item(), st() === "expired" ? "expired" : "cancelled")}</Text>
      </If>
      <If when={st() === "deleted"}>
        <Text class="text-[15px] leading-[21px] text-subtitle">{props.item().resolution ?? "已删除"}</Text>
      </If>
    </PhoneCard>
  );
}
