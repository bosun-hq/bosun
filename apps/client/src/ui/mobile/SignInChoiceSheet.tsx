// The phone's "how to sign in": the same commands and copy buttons as the desktop dialog, in the shell's choice sheet.
// There is no terminal on the phone, and no input of any kind.
import { View } from "nsh";
import type { RuntimeSummary } from "@bosun/identity";
import { runtimeNames } from "../../data/runtime-labels";
import { SignInSteps } from "../SignInSheet";
import { ChoiceSheet } from "./ChoiceSheet";

export function SignInChoiceSheet(props: { machineName: string; runtime: RuntimeSummary["id"]; onClose: () => void }) {
  return (
    <ChoiceSheet open title={`登录 ${runtimeNames[props.runtime]}`} choices={[]} selected={null} onSelect={() => {}} onClose={props.onClose}>
      <View testID="sign-in-sheet" class="pb-2">
        <SignInSteps machineName={props.machineName} runtime={props.runtime} touch />
      </View>
    </ChoiceSheet>
  );
}
