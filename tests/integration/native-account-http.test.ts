import { expect, test } from "bun:test";
import { appleAccountFetch, readNativeAccountCookie, requestNativeAccount } from "../../apps/client/src/enrollment/native-account-http";

test("Apple account HTTP preserves explicit cookies and returns native Set-Cookie values", async () => {
  const options: unknown[] = [];
  const send = appleAccountFetch({
    begin(...arguments_) {
      options.push(arguments_);
      return {
        async response() {
          return {
            status: 200,
            headers: [
              ["Content-Type", "application/json"],
              ["Set-Cookie", "other=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT, better-auth.session_token=synthetic; Path=/; HttpOnly"],
            ],
            body: btoa(JSON.stringify({ ok: true })),
          };
        },
        cancel() {},
      };
    },
  });
  const url = "https://account.example.test/api/auth/sign-in/email-otp";
  const response = await requestNativeAccount(send, url, {
    method: "POST", body: "{}",
    headers: { "Cookie": "explicit=synthetic", "Content-Type": "application/json" },
  });
  expect(options).toEqual([[url, "POST", [["content-type", "application/json"], ["cookie", "explicit=synthetic"]], "{}"]]);
  expect(readNativeAccountCookie(response, "better-auth.session_token")).toBe("better-auth.session_token=synthetic");
  expect(await response.json()).toEqual({ ok: true });
});

test("Apple account HTTP preserves a no-content status and rejects a redirect", async () => {
  let status = 204;
  const send = appleAccountFetch({
    begin: () => ({
      async response() {
        return {
          status, headers: status === 302 ? [["location", "https://other.example.test/"]] : [],
          body: "",
        };
      },
      cancel() {},
    }),
  });
  const url = "https://account.example.test/health";
  const response = await requestNativeAccount(send, url);
  expect(response.status).toBe(204);
  expect(response.body).toBe(null);
  status = 302;
  await expect(requestNativeAccount(send, url)).rejects.toThrow("redirect");
});

test("Apple account HTTP cancels the native request and returns the caller's abort reason", async () => {
  let begin = 0;
  let cancel = 0;
  const send = appleAccountFetch({
    begin() {
      begin++;
      const reply = Promise.withResolvers<never>();
      return {
        response: () => reply.promise,
        cancel() { cancel++; reply.reject(new Error("Native request closed")); },
      };
    },
  });
  const url = "https://account.example.test/health";
  const controller = new AbortController();
  const request = requestNativeAccount(send, url, { signal: controller.signal });
  const reason = new Error("Closed by the app");
  controller.abort(reason);
  await expect(request).rejects.toBe(reason);
  await expect(requestNativeAccount(send, url, { signal: controller.signal })).rejects.toBe(reason);
  expect({ begin, cancel }).toEqual({ begin: 1, cancel: 1 });
});
