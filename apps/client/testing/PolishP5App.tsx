// Fixture app for PolishP5.test.tsx: exercises queue bubbles (hit targets, collapsed clip,
// 0pt transition height, solid sending border, mobile queued files+quotes), iPhone landscape
// RelaySheet & AccountPage RenameStep, and 900/960pt narrow-pane desktop cards/tiles.
import { host, keymap, mount, Scroll, signal, Text, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import type { LiveUsageHistory } from "../src/data/usage-history";
import type { LimitDividerItem } from "../src/data/limits";
import type { QueuedMessage, SecretItem, SubagentGroupItem, SubagentItem, TimelineItem, UserItem } from "../src/data/types";
import { createStore } from "../src/store";
import { QueuedBubbles } from "../src/ui/QueuedBubbles";
import { TimelineRow } from "../src/ui/Timeline";
import { IncomingTasks } from "../src/ui/IncomingTasks";
import { SubagentGroup } from "../src/ui/SubagentGroup";
import { SecretCard } from "../src/ui/cards/SecretCard";
import { LimitRow } from "../src/ui/limits/TimelineRows";
import { CostTab } from "../src/ui/usage/CostTab";
import { QueuedRows } from "../src/ui/mobile/MobileComposer";
import { AccountPage } from "../src/ui/mobile/settings/AccountPage";
import { SignInPage } from "../src/ui/mobile/account/SignIn";
import { onboarding } from "../src/enrollment/onboarding";
import type { EnrollmentAdapter } from "../src/enrollment/adapter";
import type { SettingsAccount } from "../src/ui/settings/AccountPage";
import { measured, rectsOf } from "../src/ui/measure";

const mode = typeof host.params.mode === "string" ? host.params.mode : "queue";

class QueuePolishSource extends FakeDataSource {
  private readonly initialQueued: QueuedMessage[];
  private readonly readOnlyFlag: boolean;

  constructor(queued: QueuedMessage[], readOnly = false) {
    super();
    this.initialQueued = queued;
    this.readOnlyFlag = readOnly;
  }

  get readOnly() { return this.readOnlyFlag; }

  override async thread(id: string) {
    const snap = await super.thread(id);
    return { ...snap, run: "run_active", queued: this.initialQueued };
  }
}

function MeasureProbe() {
  const out = signal("");
  const read = async () => {
    const frames: Record<string, number[]> = {};
    for (const prefix of ["p5:", "timeline-row:", "touch:"]) {
      for (const [k, r] of Object.entries(await rectsOf(prefix))) {
        frames[prefix + k] = [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 10) / 10);
      }
    }
    out.set(`p5frames:${JSON.stringify(frames)}`);
  };
  keymap.bind("f9", () => void read(), { when: "always" });
  return (
    <View class="absolute left-0 top-0" style={{ width: 1, height: 1 }}>
      <View testID="p5-measure" onPress={() => void read()} style={{ width: 1, height: 1 }} />
      <Text testID="p5-frames" class="absolute opacity-0" style={{ pointerEvents: "none" }}>{out()}</Text>
    </View>
  );
}

mount(() => {
  if (mode === "queue") {
    const long20 = Array.from({ length: 20 }, (_, i) => `排队第 ${i + 1} 行内容`).join("\n");
    const source = new QueuePolishSource([
      { id: "q-short", text: "同一句测试消息" },
      { id: "q-long", text: long20 },
    ]);
    const store = createStore(source);
    void store.load();
    const sentItem: UserItem = { kind: "user", id: "sent-same", md: "同一句测试消息", ts: Date.UTC(2026, 11, 1, 10, 0, 0) };
    const sendingItem: UserItem = { kind: "user", id: "sending-same", md: "正在发送的普通消息", deliveryStatus: "sending", meta: "正在发送…" };
    return (
      <View class="flex-1 bg-background p-4">
        <MeasureProbe />
        <Scroll class="flex-1">
          <View ref={measured("p5:queued-wrap")}><QueuedBubbles store={store} /></View>
          <View ref={measured("p5:sent-wrap")}><TimelineRow item={() => sentItem} store={store} /></View>
          <View ref={measured("p5:sending-wrap")}><TimelineRow item={() => sendingItem} store={store} /></View>
        </Scroll>
      </View>
    );
  }

  if (mode === "mobile-queue") {
    const readOnly = host.params.readonly === "1";
    const source = new QueuePolishSource([
      {
        id: "mq-1",
        text: "帮我检查日志和引用",
        files: [{ name: "callback-error.log", size: "12 KB", attachmentId: "att_1", mime: "text/plain" }],
        refs: [{ ref: "ref_1", label: "sign.py:42" }],
      },
    ], readOnly);
    const store = createStore(source);
    void store.load();
    return (
      <View class="flex-1 justify-end bg-background px-4 pb-6">
        <MeasureProbe />
        <QueuedRows store={store} readOnly={readOnly} />
      </View>
    );
  }

  if (mode === "mobile-relay") {
    const adapter: EnrollmentAdapter = {
      async resume() { return null; },
      async sendSignInCode() {},
      async signIn() { return { state: "needs_join" as const, account: "acc", hasTrustedDevices: false, methods: [] } as never; },
    };
    const form = onboarding(adapter);
    return (
      <View class="flex-1 bg-background">
        <MeasureProbe />
        <SignInPage form={form} email relay={{ host: "relay.example.test", change: async () => {} }} />
      </View>
    );
  }

  if (mode === "queue-hardening") {
    const editCalls = signal(0);
    const removeCalls = signal(0);
    const promoteCalls = signal(0);
    let rejectEdit = true;
    let resolvePromote: (() => void) | undefined;
    let rejectPromote: ((err: Error) => void) | undefined;
    let resolveRemove: (() => void) | undefined;
    let rejectRemove: ((err: Error) => void) | undefined;
    const source = Object.assign(new QueuePolishSource([
      {
        id: "q-att-only",
        text: "",
        files: [{ name: "trace.log", size: "12 KB", attachmentId: "att_1", mime: "text/plain" }],
        refs: [{ ref: "ref_1", label: "app.ts:10" }],
      },
      {
        id: "q-with-file",
        text: "带附件的排队",
        files: [{ name: "data.json", size: "4 KB", attachmentId: "att_2", mime: "application/json" }],
      },
    ]), {
      commandActions: {
        createThread: async () => "thr_x",
        promoteQueued: async () => {
          promoteCalls.update((n) => n + 1);
          await new Promise<void>((resolve, reject) => {
            resolvePromote = resolve;
            rejectPromote = reject;
          });
        },
        retryQueued: async () => {},
        answer: async () => {},
        provideSecret: async () => {},
        declineSecret: async () => {},
        deleteSecret: async () => {},
      },
    });
    source.editQueued = async () => {
      editCalls.update((n) => n + 1);
      if (rejectEdit) throw new Error("edit failed");
    };
    source.removeQueued = async () => {
      removeCalls.update((n) => n + 1);
      await new Promise<void>((resolve, reject) => {
        resolveRemove = resolve;
        rejectRemove = reject;
      });
    };
    const store = createStore(source);
    void store.load();
    return (
      <View class="flex-1 bg-background p-4">
        <MeasureProbe />
        <View class="flex-row flex-wrap gap-2 pb-2">
          <Text testID="qh-counts">{`edit:${editCalls()} remove:${removeCalls()} promote:${promoteCalls()}`}</Text>
          <View testID="qh-edit-ok" role="button" onPress={() => { rejectEdit = false; }}><Text>edit-ok</Text></View>
          <View testID="qh-promote-fail" role="button" onPress={() => { rejectPromote?.(new Error("promote fail")); resolvePromote = rejectPromote = undefined; }}><Text>p-fail</Text></View>
          <View testID="qh-promote-ok" role="button" onPress={() => { resolvePromote?.(); resolvePromote = rejectPromote = undefined; }}><Text>p-ok</Text></View>
          <View testID="qh-remove-fail" role="button" onPress={() => { rejectRemove?.(new Error("remove fail")); resolveRemove = rejectRemove = undefined; }}><Text>r-fail</Text></View>
          <View testID="qh-remove-ok" role="button" onPress={() => { resolveRemove?.(); resolveRemove = rejectRemove = undefined; }}><Text>r-ok</Text></View>
        </View>
        <Scroll class="flex-1">
          <QueuedBubbles store={store} />
        </Scroll>
      </View>
    );
  }

  if (mode === "mobile-rename") {
    const renameCalls = signal(0);
    let resolveRename: (() => void) | undefined;
    const slow = host.params.slow === "1";
    if (slow) {
      keymap.bind("f10", () => { resolveRename?.(); resolveRename = undefined; }, { when: "always" });
    }
    const account: SettingsAccount = {
      name: "Test User",
      email: "user@example.test",
      devices: [
        { id: "dev-1", name: "Mac mini", kind: "machine", platform: "macOS", online: true, current: false },
      ],
      rename: async () => {
        renameCalls.update((n) => n + 1);
        if (slow) {
          await new Promise<void>((resolve) => { resolveRename = resolve; });
        }
      },
    };
    return (
      <View class="flex-1 bg-background">
        <MeasureProbe />
        <If when={slow}>
          <View class="flex-row gap-2 px-4 pt-2">
            <Text testID="rename-calls">{`rename-calls:${renameCalls()}`}</Text>
            <View testID="rename-finish" role="button" onPress={() => { resolveRename?.(); resolveRename = undefined; }}><Text>done</Text></View>
          </View>
        </If>
        <AccountPage account={account} onBack={() => {}} />
      </View>
    );
  }

  // Narrow desktop pane stress scene (900 / 960pt window width, ~620-680pt main column).
  const childSubagent: SubagentItem = {
    kind: "subagent",
    id: "sa-1",
    title: "超长子代理标题用于测试窄栏下的文本截断与溢出",
    body: "已完成检查",
    state: "done",
    runtime: "Codex",
    model: "gpt-6.2-sol",
    tokens: 128_400,
    startedAt: Date.now() - 125_000,
    endedAt: Date.now(),
  };
  const groupItem: SubagentGroupItem = {
    kind: "subagent_group",
    id: "sg-1",
    members: ["sa-1"],
    run: "run_1",
    receipts: [],
  };
  const baseSource = new FakeDataSource();
  const baseStore = createStore(baseSource);
  const store = Object.create(baseStore, {
    subagent: { value: (id: string) => (id === "sa-1" ? childSubagent : baseStore.subagent(id)) },
  }) as typeof baseStore;
  void baseStore.load();

  const longFileItem: UserItem = {
    kind: "user",
    id: "narrow-att",
    md: "看下超长文件名附件",
    attachments: [{
      name: "very_long_unbroken_attachment_filename_for_narrow_pane_overflow_regression_test_20261201_production_trace.log",
      size: "2.4 MB",
      attachmentId: "att_long",
      mime: "text/plain",
    }],
  };

  const secretItem: SecretItem = {
    kind: "secret",
    id: "sec-1",
    label: "DEEPSEEK_API_KEY",
    reason: "需要密钥访问 DeepSeek 路由接口",
    machine: "MacBook Pro (Production Staging Extra Long Machine Name)",
    runtime: "Claude Code",
    state: "waiting",
    ttlHours: 24,
    consumer: { kind: "http", host: "api.deepseek-very-long-staging-gateway.example.internal" },
    login: null,
  };

  const dividerItem: LimitDividerItem = {
    kind: "limit_divider",
    id: "div-1",
    at: Date.UTC(2026, 11, 1, 18, 0),
    text: "Claude 5 小时用量上限已重置，已自动恢复执行队列中的超长任务描述与后续步骤",
  };

  const fakeInbox: NonNullable<typeof store.incomingTasks> = {
    entries: signal([{
      state: "pending" as const,
      availability: "ready" as const,
      canRemember: true as const,
      request: {
        target: "MacBook Pro (Production Staging Extra Long Target Machine Name)",
        source: "dev-vm-eu-central-1.staging-extra-long-source-host.example.test",
        thread: "thr_in",
        task: "tsk_1",
        attempt: "att_1",
        request: "req_1",
        spawnDigest: "0".repeat(64),
        project: "pay-gateway",
        runtime: "codex" as const,
        mode: "approval_required" as const,
        policyRevision: 1,
        textPreview: "定位窄栏下接单卡片头部压住徽章的问题",
        expiresAt: Date.now() + 600_000,
      },
    }]),
    status: () => undefined,
    availability: () => ({ ready: true, remember: true }),
    decide: async () => {},
    refresh: () => {},
  };

  const costReport: LiveUsageHistory = {
    usage: [
      { day: "2026-12-01", machineId: "mac-mini", runtime: "Claude Code", account: "cl-1", costUsd: 1234.56, inputTokens: 6_000_000, outputTokens: 1_876_543, requests: 42, unpriced: 0 },
      { day: "2026-12-01", machineId: "dev-vm", runtime: "Codex", account: "cx-1", costUsd: 543.21, inputTokens: 2_500_000, outputTokens: 821_000, requests: 21, unpriced: 0 },
    ],
    buckets: ["2026-12-01"],
    days: ["2026-12-01"],
    lastScanAt: Date.now(),
    stale: false,
    partial: false,
    foldedAccounts: false,
    unpriced: false,
    hasPrice: true,
  };

  // Mimics main desktop column beside the 260pt sidebar at 900/960pt window width.
  return (
    <View class="flex-1 flex-row bg-background">
      <View class="w-[260px] shrink-0 border-r border-hairline bg-sidebar" />
      <Scroll class="min-w-0 flex-1" contentClass="gap-4 p-6">
        <View ref={measured("p5:narrow-col")} class="min-w-0 w-full gap-4">
          <View ref={measured("p5:att-row")}><TimelineRow item={() => longFileItem as TimelineItem} store={store} /></View>
          <View ref={measured("p5:incoming-wrap")}><IncomingTasks store={store} inbox={fakeInbox} /></View>
          <View ref={measured("p5:subagent-wrap")}><SubagentGroup item={() => groupItem} store={store} /></View>
          <View ref={measured("p5:secret-wrap")}><SecretCard item={() => secretItem} store={store} /></View>
          <View ref={measured("p5:divider-wrap")}><LimitRow item={() => dividerItem as TimelineItem} store={store} /></View>
          <View ref={measured("p5:cost-wrap")}><CostTab store={store} metric={() => "cost"} report={() => costReport} /></View>
        </View>
      </Scroll>
      <MeasureProbe />
    </View>
  );
});
