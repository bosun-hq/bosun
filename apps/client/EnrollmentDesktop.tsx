import { cleanup, effect, platform, signal, Text, untracked, View } from "nsh";
import type { SignOutOptions } from "./src/enrollment/account";
import type { EnrollmentAdapter, VerifiedEnrollment } from "./src/enrollment/adapter";
import type { LinuxDaemonInstall } from "./src/enrollment/linuxServer";
import { NO_BUNDLED_SERVICE_REASON, type LocalOnlySession } from "./src/enrollment/local-mode";
import { onboarding } from "./src/enrollment/onboarding";
import { shouldShowRecoveryBackupBanner } from "./src/enrollment/recovery-sync";
import { sponsor } from "./src/enrollment/sponsor";
import { createDesktopStore, Desktop } from "./Desktop";
import type { DataSource } from "./src/data/source";
import type { Store } from "./src/store";
import { AccountPanels } from "./src/ui/enrollment/AccountPanels";
import { EnrollmentGate, type Onboarding } from "./src/ui/enrollment/Onboarding";
import type { DesktopSignInMethods } from "./src/ui/enrollment/OnboardingForms";
import { Button, Spinner } from "./src/ui/kit";
import { hostAccount, type RelaySwitch } from "./src/ui/settings/account-host";
import { removalTracker } from "./src/ui/settings/removal-tracker";
import { localService, type LocalService } from "./src/ui/local-service/service";

export type { RelaySwitch };

function LocalDesktop(props: { session: LocalOnlySession; store: Store; onSignIn?: () => void; returnToAccount?: () => void }) {
  const service = localService(props.session.localMachine);
  return (
    <Desktop
      source={props.session.source}
      store={props.store}
      localService={service}
      onSignIn={props.onSignIn}
      returnToAccount={props.returnToAccount}
    />
  );
}

function VerifiedDesktop(props: { account: VerifiedEnrollment; store: Store; localStore(): Store | null; onboarding: Onboarding;
  signOut: (options?: SignOutOptions) => Promise<void>; relay?: RelaySwitch; linuxInstall?: LinuxDaemonInstall | null; withoutLocalService: boolean }) {
  const details = props.account.details;
  const flow = sponsor(props.account.pairing, false, (device, label) => { void details?.remember(device, label).catch(() => {}); });
  const localVisible = signal(false);
  const legacy = () => !props.account.localAttachment || props.onboarding.localSessionAbsent();
  const service = signal<LocalService | undefined>(undefined);
  effect(() => {
    // A build with no local service has nothing to say about this Mac once an account is open.
    const port = props.withoutLocalService ? undefined : props.account.localMachine ?? props.onboarding.localSession()?.localMachine ??
      (legacy() ? props.account.stagingLocalService : undefined);
    if (port && port === props.account.stagingLocalService && props.account.localAttachment) {
      void port.update();
    }
    service.set(port && untracked(() => localService(port)));
  });

  // Classic daemon enrollment remains available when there is no local workspace to attach.
  effect(() => {
    if (!legacy() || props.account.localMachine || props.account.stagingLocalService || !props.account.pairing.canPairLocal) return;
    const autoJoinAbort = new AbortController();
    void props.account.pairing.prepareMachine({ transport: "local" }, autoJoinAbort.signal)
      .then(async (candidate) => {
        try {
          if (!autoJoinAbort.signal.aborted && candidate.role === "machine" && candidate.transport === "local") {
            await candidate.confirm(autoJoinAbort.signal);
          }
        } finally {
          candidate.close();
        }
      })
      .catch(() => { /* local daemon already paired or handled via LocalService */ });
    return () => autoJoinAbort.abort();
  });

  const version = signal(0);
  const removals = removalTracker();
  const unsubscribe = details?.subscribe(() => version.update(value => value + 1));
  cleanup(() => unsubscribe?.());
  const account = details && hostAccount(details, { os: platform.os, signOut: props.signOut, relay: props.relay, removals });
  cleanup(() => account?.close());
  const settingsAccount = () => {
    version();
    return account?.settings();
  };
  const showBackupBanner = () => {
    version();
    if (!details) return false;
    const backup = details.recoveryBackup?.state();
    if (!backup) return false;
    const activeMachineCount = details.roster().filter(entry => entry.role === "machine" && entry.revokedAt === undefined).length;
    return shouldShowRecoveryBackupBanner({
      readiness: backup.readiness,
      loaded: backup.loaded,
      localOnly: backup.localOnly,
      bannerSnoozed: backup.bannerSnoozed,
      recoveryConfirmed: details.profile().recoveryConfirmedAt !== undefined,
      threadCount: props.store.threads().length,
      activeMachineCount,
    });
  };
  const localNavigation = () => {
    const store = props.localStore();
    if (!store) return undefined;
    return { store, open(id: string) {
      void store.select(id);
      localVisible.set(true);
    } };
  };
  const localWorkspace = () => {
    if (!localVisible()) return null;
    const session = props.onboarding.localSession();
    const store = props.localStore();
    return session && store ? { session, store } : null;
  };

  return (
    <View class="flex-1">
      <If when={props.onboarding.localAttachmentError()}>{reason => (
        <View testID="local-account-attachment-error" class="flex-row items-center gap-2 border-b border-hairline px-4 py-2">
          <Text class="min-w-0 flex-1 text-xs text-warning-fg">{`未能将这台 Mac 加入账号。${reason()}`}</Text>
          <Button testID="local-account-attachment-retry" compact variant="secondary" label="重试" onPress={props.onboarding.attachLocalAccount} />
        </View>
      )}</If>
      <If when={showBackupBanner()}>
        <View testID="recovery-backup-banner" class="flex-row items-center gap-2 border-b border-hairline bg-fill-weak px-4 py-2">
          <Text class="min-w-0 flex-1 text-xs text-subtitle">这台设备是目前唯一的加密钥匙。再登录一台设备或设置恢复口令，换机不丢记录。</Text>
          <Button testID="recovery-backup-banner-open" compact variant="primary" label="去备份" onPress={() => props.store.openSettingsSection("account")} />
          <Button testID="recovery-backup-banner-snooze" compact variant="tertiary" label="稍后" onPress={() => void details?.recoveryBackup?.snoozeBanner()} />
        </View>
      </If>
      <If when={localWorkspace()} else={
        <Desktop source={props.account.source} store={props.store} settingsAccount={settingsAccount()} localService={service()}
          localThreads={localNavigation()}
          enrollment={{ openAccount: () => flow.show("account"), addMachine: () => flow.show("add-machine") }} />
      }>{workspace => <LocalDesktop session={workspace().session} store={workspace().store} returnToAccount={() => localVisible.set(false)} />}</If>
      <AccountPanels account={props.account} flow={flow} linuxInstall={props.linuxInstall} />
    </View>
  );
}

/** Keep the two stores alive during workspace navigation, with one mounted window shell at a time. */
function workspaceStore(source: () => DataSource | undefined) {
  const current = signal<Store | null>(null);
  effect(() => {
    const value = source();
    if (!value) {
      current.set(null);
      return;
    }
    const store = untracked(() => createDesktopStore(value));
    current.set(store);
    void store.load();
    return store.dispose;
  });
  return current;
}

/** `linuxInstall` is for tests only: the app itself shows the installer command from `LINUX_DAEMON_INSTALL`. */
export function EnrollmentDesktop(props: { adapter: EnrollmentAdapter; relay?: RelaySwitch; methods?: DesktopSignInMethods; linuxInstall?: LinuxDaemonInstall | null }) {
  const hasLocal = !!props.adapter.openLocalSession;
  const withoutLocalService = !!props.adapter.withoutLocalService;
  // With no local service the signed-out workspace cannot run anything, so sign-in opens over it.
  const flow = onboarding(props.adapter, { openDialogOnSignedOut: !hasLocal || withoutLocalService, showCached: true });
  const localStore = workspaceStore(() => flow.localSession()?.source);
  const accountStore = workspaceStore(() => {
    const screen = flow.screen();
    return screen.kind === "verified" ? screen.account.source : undefined;
  });
  return (
    <EnrollmentGate
      flow={flow}
      {...(props.methods && { methods: props.methods })}
      renderCached={source => <Desktop source={source} />}
      renderLocal={props.adapter.openLocalSession ? (session, openSignIn) => (
        <If when={session()} else={
          <If when={withoutLocalService} else={
            <View testID="local-mode-loading" class="flex-1 items-center justify-center gap-3 bg-background">
              <Spinner size={18} />
              <Text class="text-xs text-description">正在启动本机…</Text>
            </View>
          }>
            <View testID="local-service-absent" class="flex-1 items-center justify-center gap-3 bg-background px-6">
              <Text class="text-center text-xs text-description">{NO_BUNDLED_SERVICE_REASON}</Text>
              <Button testID="reopen-sign-in" label="登录" variant="primary" onPress={openSignIn} />
            </View>
          </If>
        }>
          {current => <If when={localStore()}>{store => <LocalDesktop session={current()} store={store()} onSignIn={openSignIn} />}</If>}
        </If>
      ) : undefined}
      render={(account, signOut) => (
        <If when={accountStore()}>{store => <VerifiedDesktop account={account} store={store()} localStore={localStore} onboarding={flow}
          signOut={signOut} relay={props.relay} linuxInstall={props.linuxInstall} withoutLocalService={withoutLocalService} />}</If>
      )}
    />
  );
}
