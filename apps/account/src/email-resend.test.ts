import { expect, test } from "bun:test";
import { resendSender } from "./email-resend.ts";

test("posts one message with the code to the recipient", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fake = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response("{}", { status: 200 }); }) as unknown as typeof fetch;
  await resendSender({ apiKey: "k_test", from: "Bosun <login@example.com>", fetch: fake })({ email: "a@example.com", otp: "123456" });
  expect(calls).toHaveLength(1);
  const call = calls[0]!;
  expect(call.url).toBe("https://api.resend.com/emails");
  expect(call.init.redirect).toBe("error");
  expect((call.init.headers as Record<string, string>).authorization).toBe("Bearer k_test");
  const body = JSON.parse(call.init.body as string);
  expect(body.to).toEqual(["a@example.com"]);
  expect(body.from).toBe("Bosun <login@example.com>");
  expect(body.text).toContain("123456");
});

test("a provider error fails without echoing the response", async () => {
  const fake = (async () => new Response("secret detail", { status: 422 })) as unknown as typeof fetch;
  const send = resendSender({ apiKey: "k", from: "f@example.com", fetch: fake });
  await expect(send({ email: "a@example.com", otp: "1" })).rejects.toThrow("email provider returned 422");
});
