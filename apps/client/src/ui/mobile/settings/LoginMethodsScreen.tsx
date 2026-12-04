// 管理登录方式 on the iPhone: the same page and rules as the desktop's (ui/settings/LoginMethodsPage.tsx) over the same port, pushed from
// 账号与设备 and drawn in the phone's way: the nav header carries the title, what the desktop asks in dialogs is asked in bottom sheets,
// and the controls are the phone's 44pt ones. It exists only while the host supplied the port, and it never opens a web page.
import type { LoginMethodsPort } from "../../../enrollment/login-methods";
import { LoginMethodsPage } from "../../settings/LoginMethodsPage";
import { PageFrame } from "./parts";

export function LoginMethodsScreen(props: { port: LoginMethodsPort; onBack: () => void }) {
  return (
    <PageFrame title="登录方式" backLabel="账号与设备" testID="settings-page:login-methods" onBack={props.onBack}>
      <LoginMethodsPage port={props.port} presentation="sheet" />
    </PageFrame>
  );
}
