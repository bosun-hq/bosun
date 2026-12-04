import { Text } from "nsh";
import { secretStrengthWarning } from "../data/secret-strength";

const copy = {
  short: "密钥少于 12 个字符。代为调用时，响应中的相同文本可能导致请求被拒绝。",
  low_entropy: "密钥的字符变化较少。代为调用时，响应中的相似文本可能导致请求被拒绝。",
};

export function SecretValueWarning(props: { id: string; value: () => string; enabled: () => boolean }) {
  const warning = () => props.enabled() ? secretStrengthWarning(props.value()) : null;
  return (
    <If when={warning()}>
      {(message) => (
        <Text testID={`secret-strength-warning:${props.id}`} class="text-xs leading-4 text-warning-fg">
          {copy[message()]}
        </Text>
      )}
    </If>
  );
}
