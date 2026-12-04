// 全部批准 on the iPhone: two or more approvals of the exact same scope wait in the open thread, so one row above the composer offers
// to approve them together. It is the desktop bar's own logic (`ui/cards/ApprovalBatchBar`): 全部批准 only opens a confirmation that
// lists every request, 确认批准 N 项 signs exactly that snapshot with this device's key, each request on its own with its own bind.
// Only the layout differs here: 44pt pills and the label over its buttons. The thread page puts it above the composer.
import type { Store } from "../../../store";
import { ApprovalBatchBar } from "../../cards/ApprovalBatchBar";

export function MobileApprovalBatchBar(props: { store: Store }) {
  return <ApprovalBatchBar store={props.store} mobile />;
}
