import { signal } from "nsh";
import type { Onboarding } from "./Onboarding";
import { Button } from "../kit";
import { Actions, Body, EnrollmentDialog } from "./parts";

export function EmailReset(props: { form: Onboarding }) {
  const confirming = signal(false);
  return <If when={props.form.canResetByEmail()}>
    <Button testID="email-reset-open" label="通过邮箱重置" variant="tertiary" disabled={props.form.task.busy()} onPress={() => confirming.set(true)} />
    <If when={confirming()}>
      <EnrollmentDialog id="email-reset-dialog" title="重置此账号？" busy={false} close={() => confirming.set(false)} hideClose>
        <Body>此前同步的加密记录将被丢弃，无法再从账号恢复。其他设备将被移除，需要重新登录。这台设备上的本地线程会保留。</Body>
        <Actions>
          <Button testID="email-reset-cancel" label="取消" onPress={() => confirming.set(false)} />
          <Button testID="email-reset-confirm" label="确认重置" variant="primary" onPress={() => { confirming.set(false); props.form.resetByEmail(); }} />
        </Actions>
      </EnrollmentDialog>
    </If>
  </If>;
}
