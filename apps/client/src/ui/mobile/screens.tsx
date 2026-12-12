// The registry of the iPhone screens. Each screen is a component of its own file; this file only says which route or tab
// shows which, so the screens' tasks do not touch one another.
import { View, type JSX } from "nsh";
import { ApproveDeviceSheet } from "./account/Approve";
import { ArtifactScreen } from "./ArtifactScreen";
import type { MobileEnv } from "./env";
import { GitHubScreen } from "./GitHubScreen";
import { IncomingTasksScreen } from "./IncomingTasksScreen";
import { runtimeNames } from "../../data/runtime-registry";
import { NavHeader } from "./kit";
import { UsageView } from "../usage/UsageView";
import { MachineScreen, RuntimeScreen } from "./MachineScreen";
import { ModelSheet, ThreadModelSheet } from "./ModelSheet";
import { ModeSheet } from "./ModeSheet";
import type { MobileRoute, MobileSheet, MobileTab } from "./nav";
import { NewThreadScreen } from "./NewThreadScreen";
import { ProjectSheet } from "./ProjectSheet";
import { SettingsPageScreen, SettingsScreen } from "./SettingsScreen";
import { SubtaskList } from "./SubtaskList";
import { ThreadList } from "./ThreadList";
import { ThreadScreen } from "./ThreadScreen";
import { UsageScreen } from "./UsageScreen";

export const tabScreens: Record<MobileTab, (env: MobileEnv) => JSX.Element> = {
  threads: (env) => <ThreadList env={env} />,
  subtasks: (env) => <SubtaskList env={env} />,
  usage: (env) => <UsageScreen env={env} />,
  settings: (env) => <SettingsScreen env={env} />,
};

export function routeScreen(route: Exclude<MobileRoute, { kind: "root" }>, env: MobileEnv): JSX.Element {
  switch (route.kind) {
    case "thread": return <ThreadScreen env={env} id={route.id} />;
    case "new": return <NewThreadScreen env={env} />;
    case "runtime-usage": return <View class="min-h-0 flex-1">
      <NavHeader title="用量" backLabel={runtimeNames[route.runtime]} onBack={env.nav.pop} />
      <UsageView store={env.store} />
    </View>;
    case "runtime": return <RuntimeScreen env={env} id={route.id} runtime={route.runtime} />;
    case "machine": return <MachineScreen env={env} id={route.id} />;
    case "settings": return <SettingsPageScreen env={env} page={route.page} />;
    case "github": return <GitHubScreen env={env} thread={route.thread} target={route.target} />;
    case "artifact": return <ArtifactScreen env={env} thread={route.thread} artifactId={route.artifactId} />;
    case "incoming": return <IncomingTasksScreen env={env} />;
  }
}

/** The sheet over the current page; each sheet is registered by the task that owns its screen. */
export function sheetScreen(sheet: MobileSheet, env: MobileEnv): JSX.Element | null {
  switch (sheet.kind) {
    case "project": return <ProjectSheet env={env} />;
    case "model": return <ModelSheet env={env} />;
    case "thread-model": return <ThreadModelSheet env={env} />;
    case "mode": return <ModeSheet env={env} />;
    case "approve-device": return <ApproveDeviceSheet env={env} request={sheet.request} />;
    default: return null;
  }
}
