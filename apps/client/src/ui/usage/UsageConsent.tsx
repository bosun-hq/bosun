// First-visit Usage consent screen and revisit-after-deny view (shared by desktop and mobile).
import { computed, signal, Text, View } from "nsh";
import type { RuntimeId } from "../../data/runtime-registry";
import { USAGE_CONSENT_COPY } from "../../data/usage-consent";
import type { Store } from "../../store";
import { RuntimeLogo } from "../RuntimeLogo";
import { Toggle } from "../settings/parts";
import { SwitchControl } from "../mobile/settings/parts";
import { TOUCH } from "../mobile/kit";

export function UsageConsentPrompt(props: { store: Store; mobile?: boolean }) {
  const consent = props.store.usageConsent;
  const off = signal<ReadonlySet<RuntimeId>>(new Set());
  const agents = consent.agents;
  const isOn = (id: RuntimeId) => !off().has(id);
  const toggle = (id: RuntimeId, next: boolean) => {
    off.update((prev) => {
      const copy = new Set(prev);
      if (next) copy.delete(id);
      else copy.add(id);
      return copy;
    });
  };
  const selected = computed(() => agents().map((a) => a.id).filter((id) => !off().has(id)));
  const allowDisabled = () => consent.saving() || selected().length === 0;
  const denyDisabled = () => consent.saving();
  const hint = () => (props.mobile ? USAGE_CONSENT_COPY.settingsHintMobile : USAGE_CONSENT_COPY.settingsHintDesktop);

  return (
    <View
      testID="usage-consent-prompt"
      class={`w-full self-center gap-5 ${props.mobile ? "pt-6 pb-4" : "max-w-[440px] py-10"}`}
    >
      <View class="items-center gap-2 px-2">
        <Text
          role="header"
          testID="usage-consent-title"
          class={`text-center font-semibold text-title ${props.mobile ? "text-[22px] leading-7" : "text-xl leading-7"}`}
        >
          {USAGE_CONSENT_COPY.title}
        </Text>
        <Text
          testID="usage-consent-desc"
          class={`text-center text-description ${props.mobile ? "text-[15px] leading-[22px]" : "text-sm leading-5"}`}
        >
          {USAGE_CONSENT_COPY.body}
        </Text>
      </View>

      <View class="gap-2.5">
        <View
          testID="usage-consent-list"
          class={`overflow-hidden rounded-2xl border border-hairline ${props.mobile ? "bg-fill-weak" : "bg-surface"}`}
        >
          <Each of={agents()} key={(agent) => agent.id}>
            {(agent, index) => (
              <View
                testID={`usage-consent-row:${agent().id}`}
                class={`flex-row items-center gap-3 px-4 ${props.mobile ? "min-h-[68px] py-3" : "min-h-[64px] py-3"}`}
                classList={{ "border-t border-hairline": index() > 0 }}
              >
                <View class="shrink-0">
                  <RuntimeLogo runtime={agent().label} size={24} testID={`usage-consent-logo:${agent().id}`} />
                </View>
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class={`font-medium text-title ${props.mobile ? "text-[16px] leading-[21px]" : "text-sm leading-5"}`}>
                    {agent().label}
                  </Text>
                  <Text class={`text-description ${props.mobile ? "text-[13px] leading-[18px]" : "text-xs leading-4"}`}>
                    {agent().subtitle}
                  </Text>
                </View>
                <View class="shrink-0">
                  <If
                    when={props.mobile}
                    else={
                      <Toggle
                        id={`usage-consent-toggle:${agent().id}`}
                        label={agent().label}
                        value={isOn(agent().id)}
                        disabled={consent.saving()}
                        onChange={(checked) => toggle(agent().id, checked)}
                      />
                    }
                  >
                    <SwitchControl
                      testID={`usage-consent-toggle:${agent().id}`}
                      label={agent().label}
                      checked={isOn(agent().id)}
                      disabled={consent.saving()}
                      onChange={(checked) => toggle(agent().id, checked)}
                    />
                  </If>
                </View>
              </View>
            )}
          </Each>
        </View>
        <Text testID="usage-consent-settings-hint" class="px-1 text-[13px] leading-[18px] text-description">
          {hint()}
        </Text>
      </View>

      <If when={consent.error()}>
        {(msg) => <Text testID="usage-consent-error" class="text-center text-xs text-danger">{msg()}</Text>}
      </If>

      <View class="gap-2.5 pt-1">
        <View
          role="button"
          testID="usage-consent-allow"
          accessibilityLabel={USAGE_CONSENT_COPY.allow}
          accessibilityState={{ disabled: allowDisabled() }}
          disabled={allowDisabled()}
          onPress={() => {
            if (!allowDisabled()) void consent.submit(selected());
          }}
          class="w-full items-center justify-center rounded-full bg-primary px-5 active:opacity-85"
          classList={{ "opacity-40": allowDisabled() }}
          style={{ minHeight: props.mobile ? TOUCH : 40 }}
        >
          <Text class={`font-semibold text-primary-foreground ${props.mobile ? "text-[16px]" : "text-sm"}`}>
            {consent.saving() ? USAGE_CONSENT_COPY.saving : USAGE_CONSENT_COPY.allow}
          </Text>
        </View>
        <View
          role="button"
          testID="usage-consent-deny"
          accessibilityLabel={USAGE_CONSENT_COPY.deny}
          accessibilityState={{ disabled: denyDisabled() }}
          disabled={denyDisabled()}
          onPress={() => {
            if (!denyDisabled()) void consent.deny();
          }}
          class="w-full items-center justify-center rounded-full bg-fill-weak px-5 active:bg-fill"
          classList={{ "opacity-40": denyDisabled() }}
          style={{ minHeight: props.mobile ? TOUCH : 40 }}
        >
          <Text class={`font-medium text-title ${props.mobile ? "text-[16px]" : "text-sm"}`}>
            {USAGE_CONSENT_COPY.deny}
          </Text>
        </View>
      </View>
    </View>
  );
}

export function UsageConsentDenied(props: { store: Store; mobile?: boolean; onOpenSettings?: () => void }) {
  const body = () => (props.mobile ? USAGE_CONSENT_COPY.deniedBodyMobile : USAGE_CONSENT_COPY.deniedBodyDesktop);
  const openSettings = () => {
    if (props.onOpenSettings) {
      props.onOpenSettings();
    } else {
      props.store.openSettingsSection(props.mobile ? "usage-consent" : "usage-sources");
    }
  };
  return (
    <View
      testID="usage-consent-denied"
      class={`w-full self-center items-center gap-4 ${props.mobile ? "px-2 py-12" : "max-w-[440px] py-14"}`}
    >
      <Text role="header" testID="usage-consent-denied-title" class="text-center text-lg font-semibold text-title">
        {USAGE_CONSENT_COPY.deniedTitle}
      </Text>
      <Text testID="usage-consent-denied-desc" class="text-center text-sm leading-5 text-description">
        {body()}
      </Text>
      <View
        role="button"
        testID="usage-consent-open-settings"
        accessibilityLabel={USAGE_CONSENT_COPY.openSettings}
        onPress={openSettings}
        class="mt-1 items-center justify-center rounded-full border border-border bg-surface px-5 active:bg-fill-weak"
        style={{ minHeight: props.mobile ? TOUCH : 36 }}
      >
        <Text class="text-sm font-medium text-title">{USAGE_CONSENT_COPY.openSettings}</Text>
      </View>
    </View>
  );
}
