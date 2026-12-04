// What a thread is called where a person reads it (the sidebar, breadcrumb, window title, notifications, search): its own
// title, else the first line of its first prompt, else 新线程; never an id, never a credential. The module has no UI
// imports and apps/client is ignored by `bun test` (bunfig.toml), so this file lives here, where CI collects it.
import { describe, expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { summarizeCachedThread } from "../../apps/client/src/data/cached";
import { summarize } from "../../apps/client/src/data/record-view";
import { hasOwnTitle, looksLikeId, namedByPrompt, notifiableTitle, promptTitle, PROMPT_TITLE_MAX, threadDisplayTitle, UNTITLED_THREAD } from "../../apps/client/src/data/threadTitle";

// A real thread id: `thr_` + 26 lowercase base32 (packages/identity keys.ts).
const ID = "thr_f5vgbl4bqryfkkx53vu3vmj343";
const cp = String.fromCodePoint;

describe("an id is not a name", () => {
  test("recognises the ids Bosun mints: thr_/dev_/acc_ + 26 base32, prj_ slugs, itm_ records, UUIDs", () => {
    for (const id of [ID, "dev_f5vgbl4bqryfkkx53vu3vmj343", "acc_f5vgbl4bqryfkkx53vu3vmj343", "prj_pay-gateway", "itm_workspace", "itm_a1b2c3d4e5",
      "0b7f3c9e-1a2b-4c3d-8e4f-5a6b7c8d9e0f", `  ${ID}  `]) {
      expect(looksLikeId(id)).toBe(true);
    }
  });

  test("a name that merely starts like an id is a name", () => {
    for (const text of ["Fix the login bug", "fix_login", "see thr_abc for details", "thr 修复登录", "新线程", "task list",
      "dev_server_fix", "dev_helper", "acc_balance", "usr_alice", "mch_prod.eu", "thr_1", "itm_x", "tsk_build"]) {
      expect(looksLikeId(text)).toBe(false);
    }
  });

  test("a title that is the thread's own id, or any id, is no title", () => {
    expect(hasOwnTitle(ID, ID)).toBe(false);
    expect(hasOwnTitle("thr_legacy_1", "thr_legacy_1")).toBe(false);
    expect(hasOwnTitle("prj_pay")).toBe(false);
    expect(hasOwnTitle(UNTITLED_THREAD)).toBe(false);
    expect(hasOwnTitle("Release notes", ID)).toBe(true);
    expect(hasOwnTitle("dev_server_fix", ID)).toBe(true);
  });
});

describe("threadDisplayTitle", () => {
  test("a real title wins over the prompt, trimmed", () => {
    expect(threadDisplayTitle({ title: "  Release notes  ", firstPrompt: "something else", id: ID })).toBe("Release notes");
  });

  test("a multi-line title shows its first line", () => {
    expect(threadDisplayTitle({ title: "\n  Release notes\nsecond line", id: ID })).toBe("Release notes");
  });

  test("empty, whitespace-only, missing and null titles with no prompt read as the placeholder", () => {
    expect(threadDisplayTitle({ title: "", id: ID })).toBe("新线程");
    expect(threadDisplayTitle({ title: "   \n\t ", id: ID })).toBe("新线程");
    expect(threadDisplayTitle({ id: ID })).toBe("新线程");
    expect(threadDisplayTitle({ title: null, firstPrompt: null, id: ID })).toBe("新线程");
    expect(threadDisplayTitle({})).toBe("新线程");
  });

  test("an id-looking title reads as untitled: placeholder, or the first prompt when there is one", () => {
    expect(threadDisplayTitle({ title: ID, id: ID })).toBe("新线程");
    expect(threadDisplayTitle({ title: "dev_f5vgbl4bqryfkkx53vu3vmj343", id: ID })).toBe("新线程");
    expect(threadDisplayTitle({ title: ID, firstPrompt: "Add a retry to the uploader", id: ID })).toBe("Add a retry to the uploader");
  });

  test("a title that only looks like an id prefix is kept", () => {
    expect(threadDisplayTitle({ title: "dev_server_fix", id: ID })).toBe("dev_server_fix");
    expect(threadDisplayTitle({ title: "acc_balance", id: ID })).toBe("acc_balance");
  });

  test("the placeholder itself is untitled (a user title of exactly 新线程 too), so a later prompt can replace it", () => {
    expect(threadDisplayTitle({ title: UNTITLED_THREAD, firstPrompt: "hello there", id: ID })).toBe("hello there");
  });

  test("a prompt that is only an id gives the placeholder; a row that is not a thread names its own fallback", () => {
    expect(threadDisplayTitle({ firstPrompt: ID })).toBe("新线程");
    expect(threadDisplayTitle({ title: "itm_workspace", fallback: "子任务" })).toBe("子任务");
  });

  test("namedByPrompt is true only when the prompt, not a title, supplies the name", () => {
    expect(namedByPrompt({ title: "", firstPrompt: "hello", id: ID })).toBe(true);
    expect(namedByPrompt({ title: ID, firstPrompt: "hello", id: ID })).toBe(true);
    expect(namedByPrompt({ title: "Own", firstPrompt: "hello", id: ID })).toBe(false);
    expect(namedByPrompt({ title: "", firstPrompt: "", id: ID })).toBe(false);
  });
});

describe("notifiableTitle", () => {
  test("an OS notification shows only a title the thread was given", () => {
    expect(notifiableTitle({ title: "Release notes", id: ID })).toBe("Release notes");
    expect(notifiableTitle({ title: "Fix the login bug", id: ID, promptTitled: true })).toBeUndefined();
    expect(notifiableTitle({ title: UNTITLED_THREAD, id: ID })).toBeUndefined();
    expect(notifiableTitle({ title: ID, id: ID })).toBeUndefined();
  });
});

describe("promptTitle", () => {
  test("whitespace is collapsed and the first non-empty line is used", () => {
    expect(promptTitle("\n\n   Fix   the\tlogin   bug  \nand then the tests")).toBe("Fix the login bug");
    expect(promptTitle("   \n \t ")).toBe("");
    expect(promptTitle("")).toBe("");
    expect(promptTitle(undefined)).toBe("");
  });

  test("a long prompt is cut to 40 characters with an ellipsis", () => {
    const title = promptTitle("Please refactor the entire sync engine so that every writer batches its records before upload");
    expect(Array.from(title).length).toBeLessThanOrEqual(PROMPT_TITLE_MAX);
    expect(title.endsWith("…")).toBe(true);
    expect(title.startsWith("Please refactor the entire sync engine")).toBe(true);
    expect(promptTitle("x ".repeat(20).trim())).toBe("x ".repeat(20).trim());
    expect(promptTitle("ab ".repeat(13).trim())).toBe("ab ".repeat(13).trim());
    expect(promptTitle("x ".repeat(25).trim())).toBe(`${"x ".repeat(19)}x…`);
  });

  test("CJK is counted in characters, not bytes, and never split in a surrogate pair", () => {
    expect(promptTitle("修复登录页面在 Safari 上的白屏问题")).toBe("修复登录页面在 Safari 上的白屏问题");
    const long = promptTitle("请把同步引擎重构一下，让每个写入方在上传之前先把记录合并成批次，并且补上失败重试和退避逻辑");
    expect(Array.from(long)).toHaveLength(PROMPT_TITLE_MAX);
    expect(long.endsWith("…")).toBe(true);
    const emoji = promptTitle(`Ship it ${cp(0x1f680).repeat(50)}`);
    expect(Array.from(emoji)).toHaveLength(PROMPT_TITLE_MAX);
    expect(emoji).not.toContain("�");
    expect(promptTitle(cp(0x1f680).repeat(3))).toBe("");
  });

  test("the cut never lands inside a ZWJ, combining, skin-tone or flag sequence", () => {
    const family = [0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467].map((code) => cp(code)).join("");
    // 37 letters, then the family (5 code points): the cut point (39) falls inside the sequence.
    const a = promptTitle(`${"a".repeat(37)}${family}${family}`);
    expect(a).toBe(`${"a".repeat(37)}…`);
    // A combining accent after the last kept letter stays with it or goes with it.
    const b = promptTitle(`${"e".repeat(38)}${cp(0x301)}${"z".repeat(10)}`);
    expect(b.startsWith("e".repeat(38))).toBe(true);
    expect(b.replace("…", "").endsWith("z")).toBe(false);
    expect(Array.from(b).at(-1)).toBe("…");
    // A skin-tone modifier is not left behind or cut off.
    const c = promptTitle(`${"a".repeat(38)}${cp(0x1f44d)}${cp(0x1f3fd)}${"b".repeat(5)}`);
    expect(c).toBe(`${"a".repeat(38)}…`);
    // A flag (two regional indicators) is whole or gone.
    const flag = [0x1f1e8, 0x1f1f3].map((code) => cp(code)).join("");
    const d = promptTitle(`${"a".repeat(38)}${flag}${flag}`);
    expect(d).toBe(`${"a".repeat(38)}…`);
    expect(promptTitle(`${"a".repeat(37)}${flag}${flag}`)).toBe(`${"a".repeat(37)}${flag}…`);
  });

  test("control, bidi and zero-width characters are removed", () => {
    const hidden = [0x202e, 0x200b, 0x2066, 0xfeff, 0x07, 0x2060, 0xad].map((code) => cp(code)).join("");
    expect(promptTitle(`Fix${hidden} the${hidden}login`)).toBe("Fix thelogin");
    expect(promptTitle(`${cp(0x202e)}txet desrever${cp(0x202c)}`)).toBe("txet desrever");
    expect(promptTitle(`${cp(0x200b)}${cp(0x200b)}`)).toBe("");
    expect(promptTitle("tab\tseparated line")).toBe("tab separated line");
    // A zero-width character inside a key does not hide it.
    expect(promptTitle(`key Xk9fQ2mP7vL4nB${cp(0x200b)}8zR3tY6wC1hJ5dA0eS now`)).not.toContain("Xk9f");
  });

  test("only the first line counts, however long the message", () => {
    expect(promptTitle("Line one\nLine two\nLine three")).toBe("Line one");
  });

  test("markdown is stripped: headings, lists, emphasis, code, links and images", () => {
    expect(promptTitle("# Plan the migration")).toBe("Plan the migration");
    expect(promptTitle("- [ ] ship the **new** `sync` engine")).toBe("ship the new sync engine");
    expect(promptTitle("1. open the PR")).toBe("open the PR");
    expect(promptTitle("see [the docs](https://example.com/docs) first")).toBe("see the docs first");
    expect(promptTitle("![screenshot](blob:abc)\nWhat is wrong here?")).toBe("What is wrong here?");
    expect(promptTitle("keep snake_case names intact")).toBe("keep snake_case names intact");
  });

  test("quoted references, fenced code and attachment markers are skipped", () => {
    expect(promptTitle("> sign.py L91-93\n> more quote\n\nWhy does this fail?")).toBe("Why does this fail?");
    expect(promptTitle("```ts\nconst x = 1;\n```\nExplain the snippet")).toBe("Explain the snippet");
    expect(promptTitle("[附件: report.pdf]\n总结一下这份报告")).toBe("总结一下这份报告");
    expect(promptTitle("[image #1]\nWhat is this?")).toBe("What is this?");
    expect(promptTitle("```\nonly code\n```")).toBe("");
  });
});

describe("a credential is never promoted to a title", () => {
  const KEY = "Xk9fQ2mP7vL4nB8zR3tY6wC1hJ5dA0eS";
  const AWS = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

  test("a key wrapped in punctuation is dropped, in backticks, parentheses, quotes and brackets", () => {
    for (const prompt of [`use \`${KEY}\` as the key`, `key (${KEY}) please`, `key "${KEY}", then`, `[${KEY}] is it`, `key=${KEY}`, `key: ${KEY}.`]) {
      expect(promptTitle(prompt)).not.toContain("Xk9f");
      expect(promptTitle(prompt)).not.toContain("0eS");
    }
    expect(promptTitle(`use \`${KEY}\` as the key`)).toBe("use as the key");
  });

  test("AWS-style secrets with slashes, all-letter long keys, hex and base64 are dropped", () => {
    expect(promptTitle(`aws secret ${AWS} for prod`)).not.toContain("wJalr");
    expect(promptTitle(`the key ${"abcdefghijklmnopqrstuvwxyzabcdefgh"} works`)).toBe("the key works");
    expect(promptTitle("sha a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8 broke")).toBe("sha broke");
    expect(promptTitle("data c2VjcmV0LXZhbHVlLTEyMzQ1Njc4OTBhYmNkZWY9PQ== end")).not.toContain("c2Vj");
  });

  test("known key shapes: sk-, ghp_, AKIA, JWT, bearer, private key, URL userinfo", () => {
    expect(promptTitle("use sk-ant-api03-abcdefghijklmnopqrstuvwx to call the API")).toBe("use to call the API");
    expect(promptTitle("export GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789")).toBe("export");
    expect(promptTitle("key AKIAIOSFODNN7EXAMPLE please")).toBe("key please");
    expect(promptTitle("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc now")).toBe("jwt now");
    expect(promptTitle("Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345")).toBe("Authorization:");
    expect(promptTitle("clone https://user:s3cretpass@example.com/repo.git")).toBe("clone");
    expect(promptTitle("-----BEGIN OPENSSH PRIVATE KEY-----")).toBe("");
  });

  test("natural-language passwords: 'password is x', 'password: x', 密码是 x", () => {
    expect(promptTitle("password: hunter2hunter2")).toBe("");
    expect(promptTitle("my password is swordfish ok")).toBe("my");
    expect(promptTitle("登录用的密码是 abc12345，别外传")).toBe("登录用的");
    expect(promptTitle("the api key is sk_live_1234567890abcdef")).toBe("the");
    expect(promptTitle("token = a8f3k2m9q1w7e5r6")).toBe("");
  });

  test("a secret later in the message does not leak through an earlier line, and nothing after it is promoted", () => {
    expect(promptTitle("Deploy it\npassword=hunter2hunter2")).toBe("Deploy it");
    expect(promptTitle("password=hunter2hunter2\nDeploy it")).toBe("");
  });

  test("a secret-bearing prompt never becomes the title through the display helper either", () => {
    expect(threadDisplayTitle({ firstPrompt: "password: hunter2hunter2" })).toBe("新线程");
  });
});

describe("ordinary prompts are not mistaken for secrets", () => {
  test("long kebab, snake and Camel case identifiers survive", () => {
    expect(promptTitle("merge fix-sidebar-title-flicker-2")).toBe("merge fix-sidebar-title-flicker-2");
    expect(promptTitle("refactor_session_manager_v2 please")).toBe("refactor_session_manager_v2 please");
    expect(promptTitle("rename UserAuthenticationServiceV2Impl")).toBe("rename UserAuthenticationServiceV2Impl");
    expect(promptTitle("open src/session/SessionList.tsx")).toBe("open src/session/SessionList.tsx");
  });

  test("auth and token as plain words survive", () => {
    expect(promptTitle("fix the auth: flow")).toBe("fix the auth: flow");
    expect(promptTitle("token: 4000")).toBe("token: 4000");
    expect(promptTitle("Fix the token refresh in auth/session.ts")).toBe("Fix the token refresh in auth/session.ts");
    expect(promptTitle("the password is required on sign-up")).toBe("the password is required on sign-up");
    expect(promptTitle("tests pass: all green")).toBe("tests pass: all green");
    expect(promptTitle("Why is the build slow on CI?")).toBe("Why is the build slow on CI?");
  });
});

describe("the summarizers never name a thread by its id", () => {
  const thread = (data: Record<string, unknown>): RecordBody => ({ item: "itm_thread", kind: "thread", status: "completed", ts: 1, data });
  const message = (text: string): RecordBody => ({ item: "itm_m1", kind: "user_message", status: "completed", ts: 2, data: { text } });
  const task = (data: Record<string, unknown>): RecordBody => ({ item: "itm_t1", kind: "task", status: "running", ts: 3, data });
  const cached = (data: Record<string, unknown>, index: Record<string, unknown> = {}) =>
    summarizeCachedThread({ id: ID, machineId: "dev_mini", projectId: null, header: { ...thread(data), ...index } as RecordBody, archived: false });

  test("live: no title and no message is the placeholder", () => {
    expect(summarize(ID, "dev_mini", [thread({ runtime: "claude" })]).title).toBe("新线程");
  });

  test("live: no title takes the first user message and is marked as prompt-named", () => {
    const summary = summarize(ID, "dev_mini", [thread({ runtime: "claude" }), message("\n  Add dark mode to the settings page please, and keep the defaults\nthanks")]);
    expect(summary.title).toBe("Add dark mode to the settings page plea…");
    expect(summary.promptTitled).toBe(true);
  });

  test("live: a title that is an id is not a title", () => {
    const bare = summarize(ID, "dev_mini", [thread({ runtime: "claude", title: ID })]);
    expect(bare.title).toBe("新线程");
    expect(bare.promptTitled).toBeUndefined();
    expect(summarize(ID, "dev_mini", [thread({ runtime: "claude", title: ID }), message("Hello")]).title).toBe("Hello");
  });

  test("live: a real title is kept as is and is not prompt-named", () => {
    const summary = summarize(ID, "dev_mini", [thread({ runtime: "claude", title: "Release notes" }), message("Hello")]);
    expect(summary.title).toBe("Release notes");
    expect(summary.promptTitled).toBeUndefined();
  });

  test("live: a title that starts like an id but is not one is kept", () => {
    expect(summarize(ID, "dev_mini", [thread({ runtime: "claude", title: "dev_server_fix" })]).title).toBe("dev_server_fix");
  });

  test("live: a subtask is named by its title, else its instruction, else 新线程; never by an id or a record id", () => {
    const titles = (...rows: RecordBody[]) => summarize(ID, "dev_mini", [thread({ runtime: "claude" }), ...rows]).subtasks.map((row) => row.title);
    const codex = { machine: "dev_x", runtime: "codex" };
    expect(titles(task({ title: "Build the api", target: codex }))).toEqual(["Build the api"]);
    // A task id is no name, whatever shape its generator gave it.
    expect(titles(task({ task: "build-api", target: codex }))).toEqual(["新线程"]);
    expect(titles(task({ title: "dev_f5vgbl4bqryfkkx53vu3vmj343", target: codex }))).toEqual(["新线程"]);
    expect(titles(task({ target: codex }))).toEqual(["新线程"]);
    expect(titles(task({ target: codex, contextSent: { text: "\n Build the api\nthen test it", refs: [], attachments: [], parentHistory: false } }))).toEqual(["Build the api"]);
  });

  test("cached: no title, an empty title and an id title are the placeholder", () => {
    expect(cached({ runtime: "claude" }).title).toBe("新线程");
    expect(cached({ runtime: "claude", title: "  " }).title).toBe("新线程");
    expect(cached({ runtime: "claude", title: ID }).title).toBe("新线程");
    expect(cached({ runtime: "claude" }, { title: ID }).title).toBe("新线程");
  });

  test("cached: an indexed or header title is kept", () => {
    expect(cached({ runtime: "claude", title: "From header" }).title).toBe("From header");
  });
});
