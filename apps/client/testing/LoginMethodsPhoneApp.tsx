// 管理登录方式 in its phone presentation (bottom sheets, 44pt pills) over the scripted port, on a desktop target so the headless suite can
// run it (the iPhone shell itself needs an iOS target: MobileSettings.test.tsx). `login=` as in SettingsTestApp. Synthetic data only.
import { cleanup, host, mount, signal, Text, View } from "nsh";
import { fakeLoginMethods, sampleMethods } from "../src/data/fakeLoginMethods";
import { PageFrame } from "../src/ui/mobile/settings/parts";
import { LoginMethodsPage } from "../src/ui/settings/LoginMethodsPage";

mount(() => {
  const mode = (host.params.login as string | undefined) ?? "1";
  const fake = fakeLoginMethods({
    canAddPasskey: false,
    methods: sampleMethods(),
    ...(mode === "unsupported" && { support: "unsupported" as const }),
    ...(mode === "forbidden" && { support: "forbidden" as const }),
    ...(mode === "reauth" && { support: "supported" as const, reauth: { email: "user@example.test" } }),
    ...(mode === "stepup" && { support: "supported" as const, stepUp: { email: "user@example.test" } }),
    ...(mode === "stagedpending" && { support: "supported" as const, staged: "pending" as const, stepUp: { email: "user@example.test" } }),
  });
  const tick = signal(0);
  const poll = setInterval(() => tick.update(value => value + 1), 100);
  cleanup(() => clearInterval(poll));
  return <View class="flex-1">
    <PageFrame title="登录方式" backLabel="账号与设备" testID="settings-page:login-methods" onBack={() => {}}>
      <LoginMethodsPage port={fake} presentation="sheet" />
    </PageFrame>
    <Text testID="login-fake-state">{(tick(), fake.calls.map(call => call.op + (call.detail ? `:${call.detail}` : "")).join(" "))}</Text>
  </View>;
});
