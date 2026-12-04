import { cleanup, host, mount, signal, Text, View } from "nsh";
import { provisioningRelay } from "../src/enrollment/provisioning-relay";

mount(() => {
  const result = signal("");
  const lifetime = new AbortController();
  const abort = lifetime.signal;
  cleanup(() => lifetime.abort());
  void (async () => {
    const relay = provisioningRelay(String(host.params.endpoint));
    await relay.sendCode("fixture@example.test", abort);
    const binding = await relay.signIn("fixture@example.test", "123456", abort);
    try {
      await binding.bind("{}", "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa", abort);
      result.set("bound");
    } finally { binding.close(); }
  })().catch(() => result.set("failed"));
  return <View>{result() ? <Text testID="native-account-result">{result()}</Text> : null}</View>;
});
