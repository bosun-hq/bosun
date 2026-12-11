// "How to sign in": the closed command table, and the sentence about whose subscription or key a runtime uses.
// apps/client is ignored by `bun test` (bunfig.toml), so the pure data is covered here; the sheet and the footers are in
// apps/client/SignIn.test.tsx (`nsh test`).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_CREDENTIAL_STATEMENT, RUNTIME_CREDENTIAL_STATEMENT_ALL_MACHINES, signInCommands } from "../../apps/client/src/data/sign-in-commands";

test("each runtime lists its own sign-in commands, and only Claude Code and Codex have any", () => {
  expect(signInCommands("claude").map(entry => entry.command)).toEqual(["claude", "/login"]);
  expect(signInCommands("codex").map(entry => entry.command)).toEqual(["codex login", "codex login --device-auth"]);
  expect(signInCommands("codex")[1]!.note).toBe("没有浏览器的机器上用这一条");
  expect(signInCommands("dsh")).toEqual([]);
  expect(signInCommands("agy")).toEqual([]);
});

test("an unknown runtime gives no command", () => {
  for (const runtime of ["", "gemini", "Claude Code", "toString", "__proto__", "constructor"]) {
    expect(signInCommands(runtime)).toEqual([]);
  }
});

test("the settings statement, on one machine's page and on the page of several", () => {
  expect(RUNTIME_CREDENTIAL_STATEMENT).toMatchInlineSnapshot(`"此机器上的智能体使用你自己的订阅或 API 密钥，凭据只由运行时保存在这台机器上；Bosun 不代理、不保存、也不转售模型访问。"`);
  expect(RUNTIME_CREDENTIAL_STATEMENT_ALL_MACHINES).toMatchInlineSnapshot(`"智能体使用你自己的订阅或 API 密钥，凭据只由运行时保存在它所在的机器上；Bosun 不代理、不保存、也不转售模型访问。"`);
});

/** The paragraph of a README that opens with `opening`, and the heading it comes before. */
function paragraph(file: string, opening: string) {
  const text = readFileSync(join(import.meta.dir, "../..", file), "utf8");
  const at = text.indexOf(opening);
  expect(at).toBeGreaterThan(0);
  const [found, next] = text.slice(at).split("\n\n");
  return { found, next };
}

test("the English README states it after the introduction", () => {
  const { found, next } = paragraph("README.md", "**Your machines, your subscriptions, your keys.**");
  expect(next).toBe("## Architecture");
  expect(found).toMatchInlineSnapshot(`"**Your machines, your subscriptions, your keys.** Every agent in Bosun runs on a machine you own, through the coding tool you installed there, signed in with your own subscription or API key. Sign-ins and keys stay with that tool, or in a file you control, on that machine. Bosun does not proxy or resell model access, never routes your requests through its servers, and never stores your provider credentials. Programs running as your user on that machine, including the tools your agents run, can read what the coding tool keeps, just as when you use it yourself."`);
});

test("the Chinese README states it after the introduction", () => {
  const { found, next } = paragraph("README.zh-CN.md", "**你的机器，你的订阅，你的密钥。**");
  expect(next).toBe("## 架构");
  expect(found).toMatchInlineSnapshot(`"**你的机器，你的订阅，你的密钥。** Bosun 里的每个 Agent 都运行在你自己的机器上，使用你在那台机器上安装的编码工具，并以你自己的订阅或 API 密钥登录。登录状态和密钥只留在那台机器上，由该工具保存，或放在由你控制的文件里。Bosun 不代理也不转售模型访问，从不让你的请求经过它的服务器，也从不保存你的服务商凭据。在那台机器上以你的用户身份运行的程序（包括 Agent 运行的工具）可以读取编码工具保存的内容，这和你自己使用该工具时一样。"`);
});
