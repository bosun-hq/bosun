// Mobile Settings -> 用量权限: per-agent usage reading toggles.
import { Text, View } from "nsh";
import { USAGE_CONSENT_COPY } from "../../../data/usage-consent";
import type { Store } from "../../../store";
import { RuntimeLogo } from "../../RuntimeLogo";
import { Block, PageFrame, Rule, SwitchControl } from "./parts";

export function UsageConsentPage(props: { store: Store; onBack: () => void }) {
  const consent = props.store.usageConsent;
  const agents = consent.agents;
  return (
    <PageFrame title="用量权限" testID="settings-page:usage-consent" onBack={props.onBack}>
      <>
        <Block
          label={USAGE_CONSENT_COPY.settingsSectionTitle}
          footnote={USAGE_CONSENT_COPY.settingsSectionDescription}
          testID="settings-usage-consent"
        >
          <Each of={agents()} key={(agent) => agent.id}>
            {(agent, index) => (
              <>
                <If when={index() > 0}><Rule inset={54} /></If>
                <View
                  testID={`settings-usage-consent-row:${agent().id}`}
                  class="min-h-[60px] flex-row items-center gap-3 px-4 py-2.5"
                >
                  <View class="shrink-0">
                    <RuntimeLogo runtime={agent().label} size={24} />
                  </View>
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-[16px] font-medium leading-[21px] text-title">{agent().label}</Text>
                    <Text class="text-[13px] leading-[18px] text-description">{agent().subtitle}</Text>
                  </View>
                  <View class="shrink-0">
                    <SwitchControl
                      testID={`settings-usage-consent-toggle:${agent().id}`}
                      label={agent().label}
                      checked={consent.isRuntimeAllowed(agent().id)}
                      disabled={consent.saving()}
                      onChange={(checked) => void consent.setRuntimeAllowed(agent().id, checked)}
                    />
                  </View>
                </View>
              </>
            )}
          </Each>
        </Block>
        <If when={consent.error()}>
          {(msg) => <Text testID="settings-usage-consent-error" class="px-1 text-xs text-danger">{msg()}</Text>}
        </If>
      </>
    </PageFrame>
  );
}
