import { cleanup, mount, platform, Text } from "nsh";
import { watchIosRelay } from "../../src/enrollment/ios";
import { nativeEnrollment } from "../../src/enrollment/native";
import type { VerifiedEnrollment } from "../../src/enrollment/adapter";

function Fixture() {
  const control = process.env.BOSUN_IOS_FIXTURE_CONTROL;
  const adapter = nativeEnrollment(process.env.BOSUN_CLIENT_ACCOUNT_URL ?? process.env.BOSUN_CLIENT_RELAY_URL,
    watchIosRelay(), process.env.BOSUN_CLIENT_LIVE_RELAY_URL);
  const deadline = new AbortController();
  const signal = AbortSignal.any([deadline.signal, AbortSignal.timeout(60_000)]);
  let account: VerifiedEnrollment | undefined;
  let unsubscribe: (() => void) | undefined;
  cleanup(() => { deadline.abort(); unsubscribe?.(); account?.close(); });

  async function report(stage: string, value?: string) {
    const result = await fetch(control + "/event", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stage, value }), signal,
    });
    if (!result.ok) throw new Error("Fixture event failed");
  }

  let stage = "boot";
  void (async () => {
    if (platform.os !== "ios" || !control) throw new Error("Expected the iOS simulator");
    account = (await adapter.resume(signal)) ?? undefined;
    await report(stage, account ? "restored" : "fresh");
    if (!account) {
      stage = "sign-in";
      const email = "ios-simulator@example.test";
      await adapter.sendSignInCode!(email, signal);
      const response = await fetch(control + "/otp", { signal });
      if (!response.ok) throw new Error("Fixture OTP unavailable");
      const existing = await adapter.signIn(signal, { email, otp: await response.text() });
      if (existing.kind !== "existing") throw new Error("Expected the Mac account");
      try {
        stage = "pairing";
        const request = await existing.requestApproval(signal);
        try {
          await report("compare", request.sas);
          account = (await request.confirm(true, signal)) ?? undefined;
        } finally { request.close(); }
      } finally { existing.close(); }
    }
    if (!account || account.offerLocalMachine) throw new Error("Expected a remote client enrollment");
    const { source } = account;
    stage = "data-source";
    let cursor = 0;
    // Match the durable row position. The live view's revision counter resets on relaunch.
    while (cursor < 2) {
      signal.throwIfAborted();
      const [thread] = await source.threads();
      if (thread) {
        const rows = await source.timeline(thread.id, 10);
        const next = cursor + 1;
        if (rows.some(row => row.position.seq === next &&
            row.item.kind === "assistant" && row.item.md === `simulator fixture ${next}`)) {
          cursor = next;
          await report("projected", String(cursor));
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  })().catch(() => { void report("failed", stage).catch(() => {}); });

  return <Text>iOS simulator fixture</Text>;
}

mount(Fixture);
