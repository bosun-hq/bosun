// What the client decides per runtime, read from its own functions and components. Runs inside golden-main.ts, after
// the nsh stand-in is installed. Everything here is synthetic. The inputs name runtimes by wire id and by label, as the
// client receives them; the outputs are whatever the client does with them.
import type { RuntimeSummary } from "@bosun/identity";
import type { RecordBody } from "@bosun/protocol";
import { byTestID, render, texts } from "./render";

const IDS = ["claude", "codex", "dsh", "agy", "cursor", "opencode", "grok", "kiro", "pi", "muse", "fx", "zz"] as const;
const LABELS = ["Claude Code", "Codex", "DSH", "Antigravity", "Cursor", "OpenCode", "Grok", "Kiro", "Pi", "Muse Code", "fx", "zz"] as const;
/** Strings no runtime has as its label, to pin how substring and exact matching treat an unknown one. */
const ODD = ["", "Claude", "claude", "Code", "Foo Code", "myCodex", "aClaudeB", "DSH2", "CodexClaude", "ClaudeDSH", "DSHCodex",
  "AntigravityX", "Antigravity CLI", "DeepSeek", "toolong".repeat(12)];
const PROFILES = [
  "dsh_native_default", "agy_native_default",
  "cursor_native_default", "opencode_native_default", "grok_native_default",
  "kiro_native_default", "pi_native_default", "muse_native_default", "fx_native_default",
  "nova_native_default",
] as const;
const MACHINE = "Mac mini";

type Any = any;
const SRC = "../../apps/client/src";
const load = async (path: string): Promise<Any> => import(`${SRC}/${path}`);

const each = <T extends string, R>(keys: readonly T[], value: (key: T) => R): Record<string, R | { threw: string }> =>
  Object.fromEntries(keys.map(key => [key === "" ? "(empty)" : key, attempt(() => value(key))]));
const attempt = <R>(fn: () => R): R | { threw: string } => {
  try { return fn(); } catch (error) { return { threw: error instanceof Error ? error.message : String(error) }; }
};

const runtime = (id: string, extra: Record<string, unknown> = {}): RuntimeSummary => ({
  id: id as RuntimeSummary["id"], version: "1.5.25", login: "logged_in", accountCount: 1, healthy: true, limits: [], ...extra,
}) as RuntimeSummary;
const machine = (runtimes: RuntimeSummary[], extra: Record<string, unknown> = {}): Any =>
  ({ id: "dev_a", name: MACHINE, online: true, lastSeen: "刚刚", runtimes, ...extra });

export async function collect(NOW: number): Promise<Record<string, unknown>> {
  // Synthetic device ids in the account's format.
  const [writerId, targetId] = ["a", "b"].map(letter => `dev_${letter.repeat(26)}`) as [string, string];
  const [identity, labels, runLabels, relationships, picker, models, limits, newThreadModel, protocolProfiles, profiles, kit, modelPicker,
    modelSheet, fish, fishColor, usageModel, status, dispatch, incoming, taskBoardModule, recordView, cached, secrets, delegation,
    chatSettings, t3, settingsModel, usageQuota, usageQuotaGroups, usageHistory, usageCost, usageLimits, usageView, notices,
    approvalBatch, approvalReview, approvalChoices, threadCreation, subtaskRetry, machinePage, runtimesPage, privacyPage,
    phonePrivacy, machineScreen, statusBar, retryDialog, phoneRetry, intake, machineEditor, liveDiff] = await Promise.all([
    load("data/runtime-identity"), load("data/runtime-labels"), load("data/run-labels"), load("data/threadRelationships"),
    load("threadPicker"), load("models"), load("data/limits"), load("ui/mobile/newThreadModel"), import("@bosun/protocol"),
    load("data/native-profiles"), load("ui/kit"), load("ui/ModelPicker"), load("ui/mobile/ModelSheet"), load("ui/charts/fish/runtimes"),
    load("ui/charts/fish/color"), load("data/usageModel"), load("data/status"), load("data/dispatch-targets"), load("data/incoming-tasks"),
    load("data/task-board"), load("data/record-view"), load("data/cached"), load("data/secrets"), load("data/delegation-approval"),
    load("data/chatSettings"), load("data/t3"), load("ui/mobile/settings/settingsModel"), load("data/usage-quota"),
    load("data/usage-quota-groups"), load("data/usage-history"), load("ui/mobile/usageCostModel"), load("ui/mobile/usageLimitsModel"),
    load("data/usageView"), load("data/notice-codes"), load("data/approval-batch"), load("data/approval-review"),
    load("ui/cards/approvalChoices"), load("commands/thread-creation"), load("data/subtask-retry"), load("ui/settings/MachinePage"),
    load("ui/settings/RuntimesPage"), load("ui/settings/PrivacyPage"), load("ui/mobile/settings/PrivacyPage"),
    load("ui/mobile/MachineScreen"), load("ui/StatusBar"), load("ui/SubtaskRetry"), load("ui/mobile/cards/SubtaskRetry"),
    load("ui/settings/MachineIntake"), load("ui/settings/machine-editor"), load("data/live-diff-notes"),
  ]);
  const draw = (component: Any, props: Record<string, unknown>) => render(component(props));
  const out: Record<string, unknown> = {};

  // ---- names ---------------------------------------------------------------------------------------------------------
  const anyLabel = [...LABELS, ...ODD];
  out.labelsById = each([...IDS, "", "nova", "bad id", "Codex", "DSH", "x".repeat(65)], id => ({
    label: identity.runtimeLabel(id),
    labelFromCache: identity.runtimeLabel(id, true),
    name: labels.runtimeNames[id] ?? null,
    relationshipName: relationships.runtimeName(id),
    runLabel: runLabels.runtimeOfId(id) ?? null,
    wireIdOfLabel: profiles.runtimeWireId(identity.runtimeLabel(id)),
  }));
  out.labelsOfNonStrings = [undefined, null, 4, {}].map(value => ({ label: identity.runtimeLabel(value), name: relationships.runtimeName(value),
    run: runLabels.runtimeOfId(value) ?? null }));
  out.labelVariants = each(anyLabel, label => ({
    known: identity.isKnownRuntime(label),
    wireId: profiles.runtimeWireId(label),
    pickerShort: picker.runtimeShort(label),
    limitShort: limits.runtimeShort(label),
    title: labels.runtimeTitle(label),
    shortTitle: labels.runtimeTitle(picker.runtimeShort(label)),
    experimental: labels.EXPERIMENTAL_RUNTIMES.has(label),
    list: newThreadModel.runtimeList([label, "Claude Code"]),
    storedRunLabel: runLabels.storedEvents({ runtimeEvents: [{ at: { epoch: 0, seq: 0 }, runtimeEpoch: 0, runtime: label }] })[0]?.runtime ?? null,
    savedChoice: chatSettings.readSavedModelChoices({ machines: { m: { runtime: label, model: "x" } }, threads: {} }).machines.m ?? null,
    defaultModelName: models.choiceParts({ runtime: label }, []),
    switchCopy: picker.switchCopy(label),
  }));
  out.experimentalTag = labels.EXPERIMENTAL_TAG;
  out.importSources = { labels: t3.importLabels, marks: t3.importMarks };
  out.rowDetails = each(IDS, id => {
    const row = runtime(id, { privacy: { sessionLogUpload: false, telemetry: true } });
    return { details: labels.runtimeDetails(row), health: labels.runtimeHealth(row), privacy: labels.runtimePrivacy(row), quota: labels.runtimeQuota(row, NOW) };
  });
  out.delegationLabels = each(IDS, id => ({
    runtime: delegation.delegationApprovalLabel("bosun", "spawn_task", { provider: id }),
    fromRecord: delegation.delegationApprovalLabel("bosun", "spawn_tasks", {}, { provider: id }),
    daemon: delegation.delegationApprovalLabel("bosun", "spawn_task", null),
  }));

  // ---- icons and colours ---------------------------------------------------------------------------------------------
  out.colours = each(anyLabel, label => ({
    seriesColor: kit.seriesColor(label),
    seriesInk: kit.seriesInk(label),
    chartToken: fish.runtimeToken(label),
    chartTokenKnown: fish.knownRuntimeToken(label),
    chartColor: fishColor.runtimeColor(label),
  }));
  out.chartSeries = {
    all: Object.fromEntries(fish.runtimeTokens(LABELS)),
    reversed: Object.fromEntries(fish.runtimeTokens([...LABELS].reverse())),
    unknownOnly: Object.fromEntries(fish.runtimeTokens(["zz", "Antigravity", "nova", "aaa", "bbb", "ccc", "ddd"])),
  };
  out.marks = each(anyLabel, label => ({
    desktop: draw(modelPicker.RuntimeMark, { runtime: label }),
    phone: draw(modelSheet.RuntimeGlyph, { runtime: label }),
    tile: draw(kit.RuntimeTile, { runtime: label }),
    brandTile: draw(kit.RuntimeTile, { runtime: label, brand: true, size: 14 }),
  }));

  // ---- offering a runtime --------------------------------------------------------------------------------------------
  const everything = (extra: Record<string, unknown> = {}, rows: Record<string, unknown> = {}) =>
    machine(IDS.slice(0, -1).map(id => runtime(id, { profiles: [`${id}_native_default`], ...rows })), { taskProfileChildren: true, ...extra });
  const reversed = () => ({ ...everything(), runtimes: [...everything().runtimes].reverse() });
  const model = (id: string) => ({ id, label: id.toUpperCase(), efforts: ["low", "high"], defaultEffort: "high", fast: true, default: true });
  const bareRows = IDS.slice(0, -1).map(id => runtime(id));
  const states: Record<string, Any> = {
    ready: everything(),
    reversedReport: reversed(),
    noProfiles: machine(bareRows, { taskProfileChildren: true }),
    oldWriter: machine(bareRows),
    signedOut: everything({}, { login: "logged_out" }),
    loginUnknown: everything({}, { login: "unknown" }),
    unhealthy: everything({}, { healthy: false }),
    outdated: everything({}, { healthy: false, buildState: "outdated" }),
    quarantined: everything({}, { healthy: false, buildState: "quarantined" }),
    quarantineUnsaved: everything({}, { healthy: false, buildState: "quarantine_unsaved" }),
    newBuildState: everything({}, { buildState: "something_new" }),
    healthUnknown: everything({}, { healthy: undefined }),
    withModels: everything({}, { models: [model("m1")] }),
    empty: machine([]),
  };
  out.installedRuntimes = each(Object.keys(states), key => ({
    forThreads: models.installedRuntimes(states[key]),
    settingsRow: settingsModel.installedRuntimes(states[key]),
    rowText: settingsModel.machineRowText(states[key]),
    preview: models.previewMachine([states[key]], null, null)?.name ?? null,
  }));
  out.catalogs = each(Object.keys(states), key => {
    const host = states[key];
    const available = models.installedRuntimes(host);
    const catalogs = models.runtimeCatalogs(host, available);
    return {
      catalogs,
      loading: models.runtimeCatalogs({ name: MACHINE, runtimes: host.runtimes }, available, true).map((c: Any) => !!c.loading),
      newThread: models.withProfileOffers(catalogs, host),
      supplied: models.withProfileOffers(LABELS.map(runtime => ({ runtime, models: [] })), host).map((c: Any) => c.runtime),
      runtimeDefault: catalogs.map((c: Any) => [c.runtime, models.canChooseRuntimeDefault(c, "Claude Code", false, true),
        models.canChooseRuntimeDefault(c, "Claude Code", true, false)]),
      choice: LABELS.map(label => models.validChoice(catalogs, { runtime: label })),
    };
  });
  out.catalogsForUnknown = models.runtimeCatalogs(machine([]), ["zz"]);
  const threadPickers: Record<string, unknown> = {};
  for (const location of LABELS) {
    for (const key of ["ready", "noProfiles", "signedOut", "outdated", "withModels", "oldWriter"]) {
      const input = { machine: states[key], location: { runtime: location }, thread: "修复登录", settings: {}, running: false,
        canChange: true, canSwitchRuntime: true };
      const built = picker.threadPicker(input);
      const target = (label: string) => attempt(() => {
        const confirmation = picker.switchConfirmation(built, { runtime: label });
        return { ...confirmation, confirmed: attempt(() => picker.confirmedProfile(confirmation) ?? null) };
      });
      threadPickers[`${location} on ${key}`] = {
        one: picker.levelOne(built), two: picker.levelTwo(built),
        ...(location === "Claude Code" && { switches: Object.fromEntries(LABELS.map(label => [label, target(label)])) }),
      };
    }
  }
  out.threadPickers = threadPickers;

  const policy = (runtimes: unknown = "all", decision = "accept") => ({ daemonVersion: "0.1.0", registeredProjects: 1, labelRevision: 0, taskPolicy: {
    revision: 1, cap: null, localCap: null, default: { decision, maxMode: "approval_required", projects: "all", runtimes }, peers: [] } });
  const projects = [{ id: "prj_a", machineId: "dev_a", name: "alpha" }];
  const dispatchFor = (host: Any, writer: unknown = { taskProfileChildren: true }) =>
    dispatch.dispatchTargets({ source: "dev_src", projects, writer, machines: [host] })[0];
  out.dispatchTargets = {
    ...Object.fromEntries(Object.keys(states).map(key => [key, dispatchFor(states[key])])),
    oldSource: dispatchFor(states.ready, {}),
    onlyListed: dispatchFor(everything({ machineSettings: policy(["codex", "agy", "zz"]) })),
    asks: dispatchFor(everything({ machineSettings: policy("all", "ask"), taskProfilePolicy: { revision: 1, default: [], peers: [] } })),
    accepts: dispatchFor(everything({ machineSettings: policy(), taskProfilePolicy: { revision: 1, default: ["dsh_native_default"], peers: [] } })),
    perId: Object.fromEntries(IDS.map(id => [id, dispatchFor(machine([runtime(id, { profiles: [`${id}_native_default`] })], { taskProfileChildren: true }))])),
  };
  out.dispatchInstruction = each(IDS, id => dispatch.dispatchDraft("", { machine: { id: "dev_a", name: MACHINE },
    runtime: { id, name: labels.runtimeNames[id] ?? id }, project: { id: "prj_a", name: "alpha" } }));

  const taskRequest = (id: string, extra: Record<string, unknown> = {}) => ({
    item: "req_1", kind: "task_request", status: "pending", ts: 1,
    data: { request: "req_1", source: writerId, task: "tsk_1", attempt: "tsk_1.a1", spawnDigest: "A".repeat(43), project: "prj_a",
      runtime: id, mode: "approval_required", textPreview: "synthetic", expiresAt: NOW + 60_000, policyRevision: 1, ...extra },
  }) as unknown as RecordBody;
  const owner = { target: targetId, thread: "thr_inbox" };
  out.incomingTasks = each(IDS, id => ({
    plain: incoming.incomingTaskRecord(owner, taskRequest(id)) ?? null,
    dshProfile: incoming.incomingTaskRecord(owner, taskRequest(id, { profile: "dsh_native_default" })) ?? null,
    agyProfile: incoming.incomingTaskRecord(owner, taskRequest(id, { profile: "agy_native_default" })) ?? null,
  }));
  out.taskBoardOffers = each(["claude", "codex", "dsh"], id => {
    const board = taskBoardModule.taskBoard({ now: NOW, threads: [], machines: [], incoming: [{
      request: { ...owner, request: "req_1", source: "dev_source", task: "tsk_1", attempt: "tsk_1.a1", spawnDigest: "A".repeat(43),
        project: "prj_a", runtime: id, mode: "approval_required", textPreview: "synthetic", expiresAt: NOW + 60_000, policyRevision: 1 },
      state: "pending", availability: "ready", canRemember: true }] });
    return board.pending.map((card: Any) => card.runtime);
  });
  // The client has no default-runtime control: its chat settings ignore the synced value, whatever it names.
  out.chatSettingDefaultRuntime = each(IDS, id => chatSettings.readChatSettings({}, { defaultRuntime: id }));
  out.threadCreate = each(IDS, id => ({
    plain: attempt(() => threadCreation.threadCreateBody({ machineId: "dev_a", runtime: id, projectId: null }, { thread: "thr_1", nonce: "n" })),
    dsh: attempt(() => threadCreation.threadCreateBody({ machineId: "dev_a", runtime: id, projectId: null, profile: "dsh_native_default" }, { thread: "thr_1", nonce: "n" })),
    agy: attempt(() => threadCreation.threadCreateBody({ machineId: "dev_a", runtime: id, projectId: null, profile: "agy_native_default" }, { thread: "thr_1", nonce: "n" })),
  }));

  // ---- the store: permission modes -------------------------------------------------------------------------------------
  const { createStore } = await load("store");
  const { FakeDataSource } = await import("../../apps/client/testing/fixtures/fake");
  const asked: string[] = [];
  const permissions = { caps: (_machine: string, id: string) => { asked.push(id); return { runtime: id } as never; },
    subscribe: () => () => {}, setMode: async () => "auto" as const };
  const modeStore: Record<string, unknown> = {};
  for (const label of LABELS) {
    const source = new FakeDataSource({ connectDelayMs: 0, permissions: permissions as never });
    const threads = source.threads.bind(source);
    source.threads = async () => (await threads()).map(thread => ({ ...thread, location: { ...thread.location, runtime: label as never } }));
    const thread = source.thread.bind(source);
    source.thread = async id => { const snapshot = await thread(id);
      return { ...snapshot, summary: { ...snapshot.summary, location: { ...snapshot.summary.location, runtime: label as never } } }; };
    const store = createStore(source);
    await store.load();
    await store.select("t-pay");
    asked.length = 0;
    const caps = store.permissionCaps("mac-mini", label);
    modeStore[label] = { selected: store.summary()?.location.runtime ?? null, askedFor: [...asked], caps,
      midTurn: store.supportsMidTurnModeSwitch() };
  }
  out.permissionModes = modeStore;

  // ---- profiles and consent ------------------------------------------------------------------------------------------
  out.profileOffers = each(IDS, id => Object.fromEntries(Object.keys(states).map(key => [key, profiles.profileOffer(states[key], id) ?? null])));
  out.profileOffersWithoutRow = each(IDS, id => profiles.profileOffer(machine([]), id) ?? null);
  out.switchProfiles = each(anyLabel, label => ({
    ready: profiles.switchProfile(states.ready, label, "修复登录", "Claude Code") ?? null,
    old: profiles.switchProfile(states.oldWriter, label, "修复登录", "Codex") ?? null,
    unknownMachine: profiles.switchProfile(null, label, "修复登录", "Codex") ?? null,
  }));
  out.buildBlocks = each(Object.keys(states), key => ({
    named: profiles.agyRowBlock(states[key].runtimes[3], MACHINE) ?? null,
    unnamed: profiles.agyRowBlock(states[key].runtimes[3], "") ?? null,
  }));
  out.consent = each([...PROFILES.slice(0, -1)], id => ({
    name: profiles.profileName(id),
    statement: profiles.profileStatement(id, MACHINE),
    create: profiles.consentSheet(id, MACHINE, { kind: "create", project: "pay-core" }),
    scratch: profiles.consentSheet(id, MACHINE, { kind: "scratch" }),
    switch: profiles.consentSheet(id, MACHINE, { kind: "switch", thread: "修复登录", from: "Claude Code" }),
    retry: profiles.retryProfileLines(id, MACHINE),
    incoming: profiles.incomingProfileView({ source: "dev-vm", target: MACHINE, profile: id }),
    sourceCard: profiles.sourceApprovalView({ state: "bound", profile: id, batch: false, entries: [{ target: "dev_a", runtime: "dsh", project: "prj_a", title: "t", covered: true }] },
      { machine: () => MACHINE, project: () => "alpha", source: "dev_src", target: () => undefined }),
  }));
  out.unknownProfileName = profiles.profileName("nova_native_default") ?? null;
  out.dshOnlyCopy = {
    summary: profiles.DSH_SUMMARY,
    statement: profiles.dshStatement(MACHINE),
    sheet: profiles.dshConsentSheet(MACHINE, { kind: "scratch" }),
    batch: profiles.sourceApprovalView({ state: "bound", profile: "dsh_native_default", batch: true, entries: [
      { target: "dev_a", runtime: "dsh", project: "prj_a", title: "一", covered: true },
      { target: "dev_b", runtime: "dsh", project: "prj_a", title: "", covered: false }] },
      { machine: (id: string) => id, project: () => "alpha", source: "dev_src", target: (id: string) => id === "dev_a"
        ? { machineSettings: policy(), taskProfilePolicy: { revision: 1, default: ["dsh_native_default"], peers: [] } } as never
        : { machineSettings: policy(["claude"]), taskProfilePolicy: { revision: 1, default: [], peers: [] } } as never }),
    rejects: profiles.sourceApprovalView({ state: "bound", profile: "dsh_native_default", batch: false, entries: [{ target: "dev_a", runtime: "dsh", project: "prj_a", title: "t", covered: true }] },
      { machine: () => MACHINE, project: () => "alpha", source: "dev_src", target: () => ({ machineSettings: policy("all", "reject"), taskProfilePolicy: { revision: 1, default: [], peers: [] } }) as never }),
    approvalBlocked: profiles.approvalProfileBlocked,
    noRemember: profiles.INCOMING_NO_REMEMBER,
    withdrawn: profiles.INCOMING_WITHDRAWN,
    policyLabel: profiles.POLICY_PROFILE_LABEL, policyNote: profiles.POLICY_PROFILE_NOTE, policyOutdated: profiles.POLICY_PROFILE_OUTDATED,
    policyConfirm: profiles.policyProfileConfirmation(MACHINE, "其他机器"),
    awaiting: [profiles.AWAITING_APPROVAL_LABEL, profiles.AWAITING_APPROVAL_TEXT, profiles.AWAITING_APPROVAL_OPEN, profiles.AWAITING_APPROVAL_NO_CARD],
    taskReasons: Object.fromEntries(["bind_mismatch", "invalid", "unsupported_target", "runtime_not_allowed", "policy_changed", "policy_rejected", "expired", "invalid_schema", "other"]
      .map(code => [code, profiles.profileTaskReasonText(code) ?? null])),
    dispatchReasons: profiles.dispatchProfileReasons, dispatchNotes: profiles.dispatchProfileNotes,
    policyControl: profiles.policyProfileControl({ taskProfileChildren: true, machineSettings: policy(), taskProfilePolicy: { revision: 1, default: ["dsh_native_default"], peers: [] } }, "default", true),
    policyPatch: profiles.profilesPatch({ machineSettings: policy(), taskProfilePolicy: { revision: 1, default: ["agy_native_default"], peers: [] } }, "default", true),
    offerReasons: Object.fromEntries(Object.entries(profiles.offerReasons).map(([key, fn]) => [key, (fn as Any)(MACHINE, "RT")])),
  };
  out.approvalProfiles = each(IDS, id => ({
    named: profiles.approvalProfileOf({ profile: `${id}_native_default`, action: { server: "bosun", name: "spawn_task",
      input: { profile: `${id}_native_default`, target: "dev_a", project: "prj_a", runtime: id, text: "line\nmore" } } }) ?? null,
    dsh: profiles.approvalProfileOf({ profile: "dsh_native_default", action: { server: "bosun", name: "spawn_task",
      input: { profile: "dsh_native_default", target: "dev_a", project: "prj_a", runtime: id } } }) ?? null,
    batchWithout: profiles.approvalProfileOf({ profile: "dsh_native_default", action: { server: "bosun", name: "spawn_tasks",
      input: { profile: "dsh_native_default", tasks: [{ runtime: id }, { profile: "dsh_native_default", runtime: "dsh", target: "dev_a", project: "prj_a" }] } } }) ?? null,
  }));
  out.refusals = {
    ...Object.fromEntries(["stale_runtime", "unsupported_setting", "unsupported_target", "runtime_unavailable", "denied", "invalid", "busy", "fork", "changed", "not_sent", "offline", "other"]
      .map(code => [code, { default: [profiles.profileRefusalText(code) ?? null, profiles.adoptionOutcomeText(code)],
        named: [profiles.profileRefusalText(code, "Antigravity") ?? null, profiles.adoptionOutcomeText(code, "Antigravity")] }])),
    pending: profiles.adoptionOutcomeText(undefined),
  };
  out.adoption = each([...LABELS, "", "nova", "myCodex"], label => ({
    recorded: profiles.adoptionConfirmation({ thread: "t", machine: MACHINE, runtime: label, recorded: true, queued: 2 }),
    never: profiles.adoptionConfirmation({ thread: "t", machine: MACHINE, runtime: label, recorded: false, queued: 0 }),
  }));

  // ---- thread headers ------------------------------------------------------------------------------------------------
  const header = (data: Record<string, unknown>): RecordBody => ({ item: "itm_thread", kind: "thread", status: "completed", ts: 1, data });
  const headers: Record<string, Record<string, unknown>> = {
    plain: {},
    ownProfile: { profile: "own" },
    dshProfile: { profile: { id: "dsh_native_default", runtimeEpoch: 1 } },
    unknownProfile: { profile: { id: "nova_native_default", runtimeEpoch: 1 } },
    staleProfile: { profile: "own", stale: true },
  };
  out.threadHeaders = each([...IDS, "", "nova"], id => Object.fromEntries(Object.entries(headers).map(([key, extra]) => {
    const { stale, ...rest } = extra;
    const data: Record<string, unknown> = { ...(id !== "" && { runtime: id }), runtimeEpoch: 1, model: "m1", effort: "high", mode: "approval_required", ...rest };
    if (data.profile === "own") data.profile = { id: `${id}_native_default`, runtimeEpoch: stale ? 0 : 1 };
    const live = recordView.summarize("thr_x", "dev_a", [header(data)]);
    const stored = cached.summarizeCachedThread({ id: "thr_x", machineId: "dev_a", projectId: null, header: header(data), archived: false });
    const state = profiles.threadProfileOf(data);
    const label = identity.runtimeLabel(data.runtime);
    const offer = state.kind === "missing" ? profiles.profileOffer(states.ready, state.runtime) : undefined;
    return [key, {
      live: { runtime: live.location.runtime, settings: live.writerSettings?.current ?? null, profile: live.executionProfile ?? null },
      stored: { runtime: stored.location.runtime, settings: stored.writerSettings?.current ?? null, profile: stored.executionProfile ?? null },
      profile: state, chip: profiles.threadProfileChip(state) ?? null,
      explainer: profiles.threadProfileExplainer(state, { machine: MACHINE, offer, writable: true }) ?? null,
      readOnly: profiles.threadProfileExplainer(state, { machine: MACHINE, offer, writable: false })?.unavailable ?? null,
      label,
    }];
  })));
  out.subtaskTargets = each(IDS, id => recordView.taskItem({ item: "tsk_1", kind: "task", status: "running", ts: 1,
    data: { title: "t", target: { machine: "dev_a", runtime: id, project: "prj_a" }, state: "running" } } as never));
  out.relationships = each(IDS, id => {
    const thread = recordView.summarize("thr_x", "dev_a", [
      header({ runtime: "codex", mode: "read_only", parent: { thread: "thr_p" } , native: { provider: id, thread: "n1" } }),
      { item: "itm_sub", kind: "subagent", status: "running", ts: 2, native: { provider: id, thread: "n1", item: "c1" },
        data: { origin: "native", nativeChild: "child1", agentsStates: { child1: { status: "notFound" } }, parent: "n1" } } as never,
    ]);
    const imported = recordView.summarize("thr_y", "dev_a", [header({ runtime: id, importedFrom: { source: id, thread: "n" } })]);
    return { header: thread.relationshipHeader ?? null, rows: thread.childRelationships ?? null, imported: imported.relationshipHeader?.imported ?? null };
  });
  out.nativeSubagents = each(IDS, id => recordView.timelineItem({ item: "itm_sub", kind: "subagent", status: "running", ts: 2,
    native: { provider: id, thread: "n1", item: "c1" }, data: { origin: "native", nativeChild: "child1", status: "notFound", tool: "spawn", parent: "p1" } } as never) ?? null);
  out.emptyWaits = each(IDS, id => !!recordView.timelineItem({ item: "itm_sub", kind: "subagent", status: "completed", ts: 2,
    native: { provider: id, thread: "n1", item: "c1" }, data: { origin: "native", tool: "wait", nativeChild: null, nativeChildren: [] } } as never));
  out.nativeAdds = each(IDS, id => {
    const body = { item: "itm_f", kind: "file_change", status: "completed", ts: 2, native: { provider: id, thread: "n1", item: "c1" },
      data: { changes: [{ path: "/w/a.txt", kind: "add", diff: "+one\ntwo\n" }] } } as never;
    return { row: recordView.timelineItem(body) ?? null, changes: liveDiff.reviewableChanges(body) };
  });
  const writer = writerId;
  out.secrets = each(IDS, id => secrets.projectSecret({ item: "itm_s", kind: "secret_request", status: "completed", ts: 1,
    data: { request: "sec_1", target: writer, label: "key", reason: "r", ttlSec: 3600, login: { runtime: id },
      resolution: { delivery: "runtime_login", deleteAt: NOW + 3_600_000 } } } as never,
    { writer, runtime: "Codex" }, NOW) ?? null);

  // ---- approval cards ------------------------------------------------------------------------------------------------
  const choices = ["approve_once", "decline", "cancel"];
  const base = { request: "apr_1", bind: "b1", choices, scope: ["once", "session", "machine"] };
  const samples: Record<string, Record<string, unknown>> = {
    command: { ...base, type: "command", command: "make test", cwd: "/w", action: { command: ["make", "test"], cwd: "." } },
    edit: { ...base, type: "file_change", cwd: "/w", actionKind: "edit", action: {},
      changes: [{ path: "/w/a.txt", kind: "update", diff: "@@ -1 +1 @@\n-a\n+b\n" }, { path: "/w/b.txt", kind: "edit", diff: "+c\n" }] },
    add: { ...base, type: "file_change", cwd: "/w", action: {}, changes: [{ path: "/w/new.txt", kind: "add", diff: "+x\n" }] },
    builtinRead: { ...base, type: "tool", action: { server: "claude", name: "Read", input: { file_path: "/w/a.txt" } } },
    mcpTool: { ...base, type: "tool", action: { server: "linear", name: "search", input: { q: "x" } } },
    spawn: { ...base, type: "tool", native: { provider: "codex" }, action: { server: "bosun", name: "spawn_task", input: { target: "dev_b" } } },
    permissions: { ...base, type: "permissions", action: {} },
    network: { ...base, type: "network", action: { host: "example.com", port: 443, protocol: "https" }, command: "curl https://example.com" },
  };
  const card = (provider: string, data: Record<string, unknown>) => recordView.timelineItem(
    { item: "itm_a", kind: "approval_request", status: "waiting", ts: 1, native: { provider, thread: "s1", item: "call_1" }, data } as never);
  const decided = (item: Any) => item && {
    item, batch: approvalBatch.batchKey(item), review: approvalReview.reviewEligible(item), menu: approvalChoices.allowMenu(item),
  };
  out.approvalCards = each(IDS, id => ({
    ...Object.fromEntries(Object.entries(samples).map(([key, data]) => [key, decided(card(id, data))])),
    ownTool: decided(card(id, { ...base, type: "tool", actionKind: "command", action: { server: id, name: "run", input: {
      toolCallId: "call_1", title: "Run it", kind: "execute", name: "run", rawInput: { CommandLine: "make" } } } })),
    // The server alone names the runtime when the record's provider is another one.
    serverTool: decided(card("claude", { ...base, type: "tool", action: { server: id, name: "run", input: { title: "Run it" } } })),
    serverCommand: decided(card("claude", { ...samples.command, action: { server: id, command: ["make"], cwd: "." } })),
    imageTool: decided(card("claude", { ...base, type: "tool", action: { server: id, name: "imageGeneration", input: {} } })),
  }));
  out.approvalBatch = each(IDS, id => ["command", "builtinRead", "mcpTool"].map(key => approvalBatch.batchGroups(
    [1, 2].map(n => ({ owner: "thr", item: { ...(card(id, samples[key]!) as Any), id: `itm_${n}`, request: `apr_${n}` } })))));

  // ---- notices -------------------------------------------------------------------------------------------------------
  out.notices = Object.fromEntries([...notices.knownNoticeCodes()].sort().map((code: string) =>
    [code, notices.presentNotice({ code, level: "warning", text: "UNTRUSTED" })]));

  // ---- usage ---------------------------------------------------------------------------------------------------------
  const day = (name: string, n: number) => ({ day: "2026-12-09", machineId: "dev_a", runtime: name, account: null, model: "m",
    costUsd: n, inputTokens: n, outputTokens: n, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 1, unpriced: 0 });
  const days = LABELS.map((label, index) => day(label, 10 - index));
  const filter = { machineId: null, runtime: null };
  out.usageSeries = {
    series: usageModel.SERIES,
    byRuntime: usageModel.byRuntime([...days].reverse(), filter, "cost"),
    perDay: usageModel.perDay(days, filter, "cost"),
    cost: usageCost.runtimeRows([...days].reverse(), filter, "cost"),
    lines: usageView.runtimeLines("cost", [...days].reverse(), filter),
    detail: ["model", "machine", "day"].map(group => usageView.detailLinesFor("cost", [...days].reverse(), filter, group, (id: string) => id)),
  };
  const account = (name: string, extra: Record<string, unknown> = {}) => ({ account: `a-${name}`, runtime: name, label: "当前账号",
    machines: ["dev_a"], billing: "window", limited: null, updatedAt: NOW, windows: [{ window: "five_hour", used: 0.5, resetAt: null }], ...extra });
  const accounts = [...anyLabel.slice(0, 5)].reverse().map(name => account(name));
  out.statusAccounts = {
    compact: status.runtimeAccounts(accounts).map((a: Any) => a.runtime),
    blocks: status.quotaBlocks(accounts).map((b: Any) => b.runtime),
  };
  const quotaWindow = { window: "five_hour", remaining: 0.5, resetAt: NOW + 3_600_000, observedAt: NOW - 1000, limited: false };
  const quotaHost = (rows: string[], extra: Record<string, unknown> = {}) => machine(rows.map(id => runtime(id, { limits: [quotaWindow] })), extra);
  const quota = usageQuota.usageQuota([quotaHost([...IDS].reverse())], "connected", { machineId: null, runtime: null }, NOW);
  out.usageQuota = {
    all: quota,
    filtered: Object.fromEntries(anyLabel.slice(0, 5).map(label => [label,
      usageQuota.usageQuota([quotaHost([...IDS])], "connected", { machineId: null, runtime: label }, NOW)])),
    missing: Object.fromEntries(IDS.map(id => [id, usageQuota.hasMissingLiveQuota([machine([runtime(id)])], NOW)])),
    status: status.projectQuotaStatus(quota, NOW),
    groups: usageQuotaGroups.quotaGroups(quota, usageModel.SERIES.map((row: Any) => row.runtime)),
    phone: usageLimits.limitsView(quota, "connected", NOW),
  };
  const history = { at: NOW, through: "2026-12-09", from: "2026-12-01", days: [], foldedAccounts: false };
  out.usageHistory = Object.fromEntries([null, ...anyLabel.slice(0, 5)].map(label => [String(label),
    attempt(() => usageHistory.usageHistory([machine([], { usage: { accounts: [], history } })], { machineId: null, runtime: label }, NOW) !== null)]));
  out.limitPicker = attempt(() => limits.pickerOptions(LABELS.map(name => account(name)), [machine([])], NOW));

  // ---- settings lists --------------------------------------------------------------------------------------------------
  const settingsHosts: Record<string, Any> = {
    all: everything({}, { privacy: { sessionLogUpload: false, telemetry: false }, limits: [quotaWindow] }),
    reversed: reversed(),
    withoutAgy: machine([runtime("claude"), runtime("codex")]),
    onlyUnknown: machine([runtime("zz")]),
    blocked: everything({}, { healthy: false, buildState: "outdated", login: "logged_out", privacy: { sessionLogUpload: true, telemetry: null } }),
    none: machine([]),
  };
  out.settingsSections = each(Object.keys(settingsHosts), key => ({
    phone: settingsModel.runtimeSection(settingsHosts[key], NOW),
    desktop: draw(runtimesPage.RuntimesPage, { store: machineStore(settingsHosts[key]) }),
    // Only the runtime settings page should offer runtime controls.
    machinePage: byTestID(draw(machinePage.MachinePage, { machine: settingsHosts[key] }), "settings-runtime:").map(row => row.testID),
    privacy: texts(draw(privacyPage.PrivacyPage, { store: privacyStore(settingsHosts[key]) })),
    phonePrivacy: texts(draw(phonePrivacy.PrivacyPage, { store: privacyStore(settingsHosts[key]), onBack: () => {} })),
    phoneMachine: byTestID(draw(machineScreen.MachineScreen, { id: "dev_a",
      env: { store: machineStore(settingsHosts[key]), nav: { pop: () => {} }, now: () => NOW, bottomInset: () => 0 } }), "machine-runtimes"),
  }));
  const { RuntimeDetail } = await import("../../apps/client/src/ui/settings/RuntimeList");
  out.runtimeDetails = each(IDS.slice(0, -1), id => draw(RuntimeDetail, { runtime: runtime(id, { healthy: false,
    privacy: { sessionLogUpload: false, telemetry: true } }), machine: everything() }));

  // ---- status bar and dialogs ----------------------------------------------------------------------------------------
  out.statusBar = (() => {
    const statusStore = statusBarStore(anyLabel.slice(0, 5).map(name => account(name)), everything());
    return [1440, 1000, 800, 600].map(width => {
      const drawn = draw(statusBar.StatusBar, { store: statusStore, width });
      return { width, quota: byTestID(drawn, "status-quota"), titles: byTestID(drawn, "quota-block:").map(block => texts([block])[0]) };
    });
  })();
  const retryView = (version: number) => ({
    action: { v: version, ...(version === 2 && { profile: "dsh_native_default" }), model: "m1", modelSource: "default", workspace: "worktree",
      base: "a".repeat(40), returns: null },
    digest: "d", mode: "approval_required", used: 0, limit: 3, turnsSince: 0, text: "do it",
  });
  const confirmation = (label: string, version: number) =>
    subtaskRetry.retryConfirmation({ retry: retryView(version), machine: MACHINE, project: "alpha", runtime: label });
  out.retryConfirmations = each(anyLabel.slice(0, 5), label => ({ plain: confirmation(label, 1), profiled: confirmation(label, 2) }));
  const retryStore = (value: unknown) => ({ taskRetryConfirmation: () => value, taskRetryRequest: () => ({ attempt: "a1" }), confirmSubtaskRetry: () => {} });
  out.retryDialogs = Object.fromEntries([1, 2].map(version => {
    const store = retryStore({ kind: "ready", confirmation: confirmation("DSH", version) });
    return [version, { desktop: texts(draw(retryDialog.SubtaskRetryDialog, { store })), phone: texts(draw(phoneRetry.MobileSubtaskRetrySheet, { store })) }];
  }));
  const intakeHost = everything({ machineSettings: policy(), taskProfileChildren: true,
    taskProfilePolicy: { revision: 1, default: [], peers: [] } });
  const intakeStore = { machines: () => [intakeHost, { ...intakeHost, id: "dev_b", name: "dev-vm" }], connection: () => "connected",
    source: { commandActions: { setMachineTaskPolicy: async () => {} } } };
  out.intakeProfiles = byTestID(draw(intake.IntakeSections, { machine: intakeHost, store: intakeStore,
    editor: machineEditor.machineEditor(() => intakeHost, intakeStore) }), "settings-intake");

  return out;
}

const privacyStore = (host: Any) => ({ machines: () => [host], connection: () => "connected", previewCacheBytes: () => 0, previewCacheMaxBytes: 1, source: {} });
const machineStore = (host: Any) => ({
  machine: () => host, machines: () => [host], inactiveMachines: () => [],
  source: { commandActions: {} }, connection: () => "connected",
});
const statusBarStore = (accounts: Any[], host: Any) => ({
  status: () => ({ accounts, running: [], waiting: [] }), machines: () => [host], connection: () => "connected", source: {},
  usageConsent: { machinesForUsage: () => [host] },
  quotaRefresh: () => ({ loading: false, nextRetryAt: null }), limits: { }, view: () => "thread",
  machineLabel: (id: string) => id,
});
