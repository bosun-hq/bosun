import { expect, open, test } from "nsh/test";
import { defaultStagingRelayUrl } from "../../packages/identity/src/staging-relay-default";

// NSH's request and response objects run against the test runner's intercepted replies.
const origin = new URL(defaultStagingRelayUrl.replace(/^wss:/, "https:")).origin;
const pair = "__Secure-better-auth.session_token=fixture-session";
const session = pair + "; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax";
const extra = "__Secure-fixture=other; Expires=Wed, 09 Jun 2027 10:18:14 GMT; Path=/; HttpOnly; Secure";

for (const [label, setCookie] of [["single session", session], ["folded headers", extra + ", " + session]]) {
  test("native sign-in reads " + label + " and sends only the session on lookup and binding", async () => {
    const app = await open("./testing/EnrollmentNativeAccountApp.tsx", {
      host: { params: { endpoint: defaultStagingRelayUrl } },
      network: {
        [`POST ${origin}/api/auth/email-otp/send-verification-otp`]: { body: { success: true } },
        [`POST ${origin}/api/auth/sign-in/email-otp`]: {
          headers: { "Set-Cookie": setCookie },
          body: { user: { id: "fixture-user" } },
        },
        [`GET ${origin}/v0/accounts`]: request => new Headers(request.headers).get("Cookie") === pair
          ? { body: "null", headers: { "Content-Type": "application/json" } } : { status: 401 },
        [`POST ${origin}/v0/accounts`]: request => new Headers(request.headers).get("Cookie") === pair
          ? { body: { accountId: "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa" } } : { status: 401 },
      },
    });
    await app.waitFor("id:native-account-result");
    expect(app.texts()).toContain("bound");
    const requests = app.requests();
    expect(requests.map(request => new Headers(request.headers).get("Cookie"))).toEqual(["", "", pair, pair]);
  });
}
