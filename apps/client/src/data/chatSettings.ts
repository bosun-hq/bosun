import { readUsageChartStyle, type UsageChartStyle } from "./usageChartStyle";
import type { ModelChoice } from "../models";
import { isPermissionMode, type PermissionMode } from "./permissions";
import { readRememberedWorkspaces, type RememberedWorkspaces } from "./new-thread-workspace";
import { runtimeByLabel } from "./runtime-registry";
import { readRememberedBases, type RememberedBases } from "./attach-workspace";
import { readUsageConsent, type UsageConsentPreference } from "./usage-consent";
import { readRetiredMachines } from "./machine-roster";

/** Device presentation and input behavior can differ with the current hardware. */
export type DeviceChatSettings = {
  /** The board's 富文本输入框. The composer is still a plain input, so the switch is drawn disabled and off and nothing reads this. */
  richInput: boolean;
  usageChartStyle: UsageChartStyle;
  sendShortcut: "enter" | "command_enter";
  showExecutionLocation: boolean;
  announceReplies: boolean;
  /** With `announceReplies`: the finished reply is read out, not only "回复已完成" (播报: 状态和消息). */
  announceMessages: boolean;
};

/** 聊天中的工具调用: every call, only the failed ones, or the final answer alone. */
export type ToolDisplay = "all" | "failures" | "focus";

/** Account defaults, kept in a local account namespace until the #91 sync contract lands. */
export type AccountChatSettings = {
  /** Omitted until explicitly saved so existing device choices remain in force. */
  usageChartStyle?: UsageChartStyle;
  syncDrafts: boolean;
  showSkills: boolean;
  duringRun: "steer" | "queue";
  subtaskReplyTarget: "child" | "parent";
  toolDisplay: ToolDisplay;
  /** The mode new threads start in (`settings.chat.defaultPermissionMode`); null reads as approval_required. */
  defaultPermissionMode: PermissionMode | null;
};

export type ChatSettings = { device: DeviceChatSettings; account: AccountChatSettings };

export const chartStyle = (settings: ChatSettings) => settings.account.usageChartStyle ?? settings.device.usageChartStyle;

const defaults: ChatSettings = {
  device: {
    richInput: false,
    usageChartStyle: "swimlanes",
    sendShortcut: "enter",
    showExecutionLocation: true,
    announceReplies: true,
    announceMessages: false,
  },
  account: {
    syncDrafts: false,
    showSkills: true,
    duringRun: "steer",
    subtaskReplyTarget: "child",
    toolDisplay: "all",
    defaultPermissionMode: null,
  },
};

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readBool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export function readChatSettings(deviceValue: unknown, accountValue: unknown): ChatSettings {
  const device = record(deviceValue);
  const account = record(accountValue);
  return {
    device: {
      usageChartStyle: readUsageChartStyle(device.usageChartStyle),
      richInput: readBool(device.richInput, defaults.device.richInput),
      sendShortcut: device.sendShortcut === "command_enter" ? "command_enter" : defaults.device.sendShortcut,
      showExecutionLocation: readBool(device.showExecutionLocation, defaults.device.showExecutionLocation),
      announceReplies: readBool(device.announceReplies, defaults.device.announceReplies),
      announceMessages: readBool(device.announceMessages, defaults.device.announceMessages),
    },
    account: {
      ...(account.usageChartStyle !== undefined && { usageChartStyle: readUsageChartStyle(account.usageChartStyle) }),
      syncDrafts: readBool(account.syncDrafts, defaults.account.syncDrafts),
      showSkills: readBool(account.showSkills, defaults.account.showSkills),
      duringRun: account.duringRun === "queue" ? "queue" : defaults.account.duringRun,
      subtaskReplyTarget: account.subtaskReplyTarget === "parent" ? "parent" : defaults.account.subtaskReplyTarget,
      // `showToolCalls: false` is what earlier builds saved for hiding every call; that is 专注模式.
      toolDisplay: account.toolDisplay === "failures" || account.toolDisplay === "focus" ? account.toolDisplay
        : account.toolDisplay === undefined && account.showToolCalls === false ? "focus" : defaults.account.toolDisplay,
      defaultPermissionMode: isPermissionMode(account.defaultPermissionMode) ? account.defaultPermissionMode : null,
    },
  };
}

type SettingsScope = { kind: "device" } | { kind: "account"; id: string };

/** Backed by the client database once the application opens it. Values are stored as JSON. */
export interface ChatSettingsStorage {
  read(scope: SettingsScope, key: string): Promise<unknown>;
  write(scope: SettingsScope, key: string, value: unknown): Promise<void>;
}

const accountKey = "chat.v1";
// The desktop notification settings own chat.v1.windowTitle in the device scope.
const deviceKey = "chat.v1.device";
const draftSyncKey = "chat.v1.draftSync";
const deviceScope = { kind: "device" } as const;
const modelChoicesKey = "chat.v1.models";
const workspaceChoicesKey = "chat.v1.newThreadWorkspace";
const baseChoicesKey = "chat.v1.newThreadBase";
const continueUnavailableKey = "chat.v1.continueUnavailable";
const usageConsentKey = "usage.consent.v1";
const retiredMachinesKey = "chat.v1.retiredMachines";

/** Source threads whose history could not be continued, with when and on which machine. */
export type UnavailableContinuations = Record<string, { machine: string; at: number }>;

export function readUnavailableContinuations(value: unknown): UnavailableContinuations {
  return Object.fromEntries(Object.entries(record(value)).flatMap(([thread, entry]) => {
    const { machine, at } = record(entry);
    return typeof machine === "string" && typeof at === "number" ? [[thread, { machine, at }]] : [];
  }).slice(-200));
}

export type SavedModelChoices = { machines: Record<string, ModelChoice>; threads: Record<string, ModelChoice> };

function readSavedChoice(value: unknown): ModelChoice | null {
  const v = record(value);
  const known = runtimeByLabel(v.runtime);
  if (!known) return null;
  return { runtime: known.label,
    ...(typeof v.model === "string" && { model: v.model }), ...(typeof v.effort === "string" && { effort: v.effort }),
    ...(typeof v.fast === "boolean" && { fast: v.fast }) };
}

/** Unreadable entries are dropped one by one; the picker revalidates the rest against the catalog. */
export function readSavedModelChoices(value: unknown): SavedModelChoices {
  const raw = record(value);
  const read = (group: unknown) => Object.fromEntries(Object.entries(record(group))
    .map(([key, choice]) => [key, readSavedChoice(choice)] as const).filter((entry): entry is [string, ModelChoice] => entry[1] !== null));
  return { machines: read(raw.machines), threads: read(raw.threads) };
}

export interface ChatSettingsBridge {
  getSetting(accountId: string | null, key: string): Promise<unknown>;
  setSetting(accountId: string | null, key: string, value: unknown): Promise<void>;
}

export function sqliteChatSettings(bridge: ChatSettingsBridge, accountId: string | null = null) {
  return chatSettingsRepository({
    read: (scope, key) => bridge.getSetting(scope.kind === "device" ? null : scope.id, key),
    write: (scope, key, value) => bridge.setSetting(scope.kind === "device" ? null : scope.id, key, value),
  }, accountId);
}

type SettingGroup = keyof ChatSettings;

/** The repository belongs to the device and, once enrolled, one verified account. */
export function chatSettingsRepository(storage: ChatSettingsStorage, accountId: string | null) {
  const accountScope = accountId ? { kind: "account", id: accountId } as const : null;
  const readDevice = async () => {
    const value = await storage.read(deviceScope, deviceKey);
    return readChatSettings(value, null).device;
  };
  const readAccount = async () => {
    const [value, syncDrafts] = await Promise.all([
      accountScope ? storage.read(accountScope, accountKey) : null,
      storage.read(deviceScope, draftSyncKey),
    ]);
    return { ...readChatSettings(null, value).account, syncDrafts: syncDrafts === true };
  };
  return {
    hasAccount: accountScope !== null,
    readDevice,
    readAccount,
    /** Last model, effort and fast choice per machine (new threads) and per thread; device-local. */
    async readModelChoices(): Promise<SavedModelChoices> {
      return readSavedModelChoices(await storage.read(deviceScope, modelChoicesKey));
    },
    async writeModelChoices(choices: SavedModelChoices) {
      await storage.write(deviceScope, modelChoicesKey, choices);
    },
    /** Device setting `newThreadWorkspace`: the workspace of the last thread created per `machineId/projectId`. */
    async readWorkspaceChoices(): Promise<RememberedWorkspaces> {
      return readRememberedWorkspaces(await storage.read(deviceScope, workspaceChoicesKey));
    },
    async writeWorkspaceChoices(choices: RememberedWorkspaces) {
      await storage.write(deviceScope, workspaceChoicesKey, choices);
    },
    /** Device setting `newThreadBase`: the base of the last new worktree per `machineId/projectId`. */
    async readBaseChoices(): Promise<RememberedBases> {
      return readRememberedBases(await storage.read(deviceScope, baseChoicesKey));
    },
    async writeBaseChoices(choices: RememberedBases) {
      await storage.write(deviceScope, baseChoicesKey, choices);
    },
    async readContinueUnavailable(): Promise<UnavailableContinuations> {
      return readUnavailableContinuations(await storage.read(deviceScope, continueUnavailableKey));
    },
    async writeContinueUnavailable(entries: UnavailableContinuations) {
      await storage.write(deviceScope, continueUnavailableKey, entries);
    },
    async readUsageConsent(): Promise<UsageConsentPreference | null> {
      return readUsageConsent(await storage.read(deviceScope, usageConsentKey));
    },
    async writeUsageConsent(consent: UsageConsentPreference) {
      await storage.write(deviceScope, usageConsentKey, consent);
    },
    /** Safe reversible retirement of offline duplicate/old machine enrollments, scoped to the active account when signed in. */
    async readRetiredMachines(): Promise<string[]> {
      return readRetiredMachines(await storage.read(accountScope ?? deviceScope, retiredMachinesKey));
    },
    async writeRetiredMachines(ids: readonly string[]) {
      await storage.write(accountScope ?? deviceScope, retiredMachinesKey, readRetiredMachines(ids));
    },
    async writeDevice(device: DeviceChatSettings) {
      await storage.write(deviceScope, deviceKey, device);
    },
    async writeAccount(account: AccountChatSettings) {
      if (!accountScope) throw new Error("Chat settings require an active account");
      const { syncDrafts, ...defaults } = account;
      await storage.write(accountScope, accountKey, defaults);
      if ((await storage.read(deviceScope, draftSyncKey) === true) !== syncDrafts) {
        await storage.write(deviceScope, draftSyncKey, syncDrafts);
      }
    },
  };
}

export type ChatSettingsRepository = ReturnType<typeof chatSettingsRepository>;

export function memoryChatSettings() {
  const values = new Map<string, unknown>();
  const address = (scope: SettingsScope, key: string) => JSON.stringify([scope, key]);
  return chatSettingsRepository({
    async read(scope, key) { return values.get(address(scope, key)); },
    async write(scope, key, value) { values.set(address(scope, key), value); },
  }, "demo");
}

export type ChatSettingsState = {
  value: ChatSettings;
  ready: Record<SettingGroup, boolean>;
  busy: Record<SettingGroup, boolean>;
  error: boolean;
};

export function initialChatSettings(): ChatSettingsState {
  return {
    value: readChatSettings(null, null),
    ready: { device: false, account: false },
    busy: { device: false, account: false },
    error: false,
  };
}

/** Commit before applying a change and serialize edits so a failed write can't poison the next one. */
export function manageChatSettings(repository: ChatSettingsRepository, change: (state: ChatSettingsState) => void) {
  let state = initialChatSettings();
  const update = (next: ChatSettingsState) => { state = next; change(state); };
  const failed = () => update({ ...state, error: true });
  function load<G extends SettingGroup>(group: G, read: () => Promise<ChatSettings[G]>) {
    return read().then(value => update({
      ...state, value: { ...state.value, [group]: value }, ready: { ...state.ready, [group]: true },
    }), failed);
  }
  const loaded = Promise.all([load("device", repository.readDevice), load("account", repository.readAccount)]);
  let writes = loaded.then(() => {});
  const pending = { device: 0, account: 0 };
  function edit<G extends SettingGroup>(group: G, patch: Partial<ChatSettings[G]>, write: (value: ChatSettings[G]) => Promise<void>) {
    pending[group]++;
    update({ ...state, busy: { ...state.busy, [group]: true } });
    writes = writes.then(async () => {
      if (!state.ready[group]) return;
      const value = { ...state.value[group], ...patch };
      await write(value);
      update({ ...state, value: { ...state.value, [group]: value }, error: false });
    }).catch(failed).finally(() => {
      pending[group]--;
      update({ ...state, busy: { ...state.busy, [group]: pending[group] !== 0 } });
    });
    return writes;
  }
  return {
    loaded,
    hasAccount: repository.hasAccount,
    setUsageChartStyle: (usageChartStyle: UsageChartStyle) => repository.hasAccount
      ? edit("account", { usageChartStyle }, repository.writeAccount)
      : edit("device", { usageChartStyle }, repository.writeDevice),
    setDevice: (patch: Partial<DeviceChatSettings>) => edit("device", patch, repository.writeDevice),
    setAccount: (patch: Partial<AccountChatSettings>) => edit("account", patch, repository.writeAccount),
  };
}
