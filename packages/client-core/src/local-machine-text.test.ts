import { expect, it } from "bun:test";
import { DesktopBridgeDataSource } from "./desktop-bridge.ts";
import { ProtocolError } from "@bosun/protocol";

const refusedWith = async (body: object) => {
  const source = new DesktopBridgeDataSource(
    { baseUrl: "http://127.0.0.1:1", token: "t", client: "bosun-desktop" },
    undefined,
    { fetchImpl: async () => new Response(JSON.stringify({ ok: false, ...body }), { status: 400 }) },
  );
  const err = await source.answerLocalMachineOffer(true).catch(e => e);
  source.close();
  return err as ProtocolError;
};

it("explains why this computer was not connected and keeps the code", async () => {
  const err = await refusedWith({ code: "local_service_timeout", error: "Relay error: Broken pipe" });
  expect(err.code).toBe("local_service_timeout");
  expect(err.message).toStartWith("后台服务启动太久，没有回应。");
  // Refusals of a machine keep their own text.
  expect((await refusedWith({ code: "busy" })).message).toBe("这台机器正在处理别的请求，请稍后重试。");
});
