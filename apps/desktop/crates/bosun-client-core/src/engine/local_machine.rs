//! Adds this computer to the account: starts its daemon if none runs, and enrolls it over `pair.sock`.
//!
//! Everything that starts or enrolls needs the person's yes, once per account. The steps shown are the ones
//! being taken, and each way to fail has a code that the app explains (`local-machine-text.ts`).

use super::*;
use crate::state::{LocalDaemonWork, LocalMachineFault, LocalMachineStep, LocalMachineView};
use LocalMachineReconcileOutcome as Outcome;

/// How long a daemon that was just started, or that just left an account, may take to be ready.
const READY_TIMEOUT: Duration = Duration::from_secs(20);
/// How long a computer that joined may take to come online for the account.
const ONLINE_TIMEOUT: Duration = Duration::from_secs(30);
/// How often a daemon that gives no answer is asked, each time for two seconds, before it is replaced.
const SILENT_TRIES: u32 = 5;
/// How often one that hangs up is asked. It does so at once, and one that is just ending is gone by then.
const REFUSED_TRIES: u32 = 3;
/// After so many looks without the daemon that was there, it does not come back by itself.
const GONE_LOOKS: u32 = 2;
/// After so many looks at a daemon that runs, an earlier end of it no longer counts.
const STEADY_LOOKS: u32 = 30;
const LOOK_EVERY: Duration = Duration::from_secs(10);
/// A start that takes longer than this is told, so that the computer is not just offline without a word.
const SLOW_START: Duration = Duration::from_secs(5);
/// How often a new daemon is started in place of one that gave no answer.
const START_TRIES: u32 = 3;
const PAIR_TIMEOUT: Duration = Duration::from_secs(15);

pub(super) fn local_error(code: &str) -> EngineError {
    EngineError::LocalMachine { code: code.to_owned() }
}

/// This computer as settings show it.
pub(super) fn this_computer() -> LocalMachineView {
    LocalMachineView {
        name: crate::device_name::computer_name(),
        platform: std::env::consts::OS.to_owned(),
        step: None,
        fault: None,
        waits_for: None,
    }
}

/// Asks until there is an answer, less and less often: a daemon that refuses this app would refuse every try.
fn ask_until<T>(limit: Duration, mut ask: impl FnMut() -> Result<Option<T>, &'static str>) -> Result<T, &'static str> {
    let waits = BackoffSchedule { initial_ms: 50, max_ms: 1_000 };
    let deadline = std::time::Instant::now() + limit;
    let mut attempt = 0;
    loop {
        if let Some(answer) = ask()? {
            return Ok(answer);
        }
        attempt += 1;
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            return Err("local_service_timeout");
        }
        std::thread::sleep(waits.delay_for_attempt(attempt).min(left));
    }
}

/// Where the daemon of this computer is found.
#[derive(Clone)]
pub(super) struct LocalDaemon {
    pub(super) sockets: Option<PathBuf>,
    pub(super) home: Option<PathBuf>,
    pub(super) cli: Option<PathBuf>,
}

impl LocalDaemon {
    pub(super) fn of(d: &EngineData) -> Self {
        Self { sockets: d.local_socket_dir.clone(), home: d.local_daemon_home.clone(), cli: d.bundled_cli_bin.clone() }
    }

    pub(super) fn inspect(&self) -> editor::LocalDaemonStatus {
        editor::inspect_local_daemon(self.sockets.as_deref(), self.home.as_deref())
    }

    /// Installs or starts the service. It also replaces a running daemon that came with an earlier app.
    pub(super) fn start(&self) -> Result<Option<std::process::Child>, &'static str> {
        let cli = editor::locate_bundled_bosun_cli(self.cli.as_deref()).ok_or("local_cli_missing")?;
        // The service of an app at its right place stays as it is.
        if editor::is_misplaced(&cli) {
            return Err("local_app_misplaced");
        }
        editor::start_bundled_bosun_daemon(&cli, self.home.as_deref(), self.sockets.as_deref()).map_err(|err| {
            tracing::warn!(%err, "the daemon of this computer did not start");
            "local_service_failed"
        })
    }

    pub(super) fn start_unless_running(&self) -> Result<(), &'static str> {
        if self.inspect().socket_path.is_some() {
            return Ok(());
        }
        let child = self.start()?;
        self.wait(child, |new| new.socket_path.is_some()).map(|_| ())
    }

    /// Waits until `ready` says so. One that ends before that is started again a few times: the daemon before it
    /// closes its sockets first and lets go of its files a moment later.
    pub(super) fn wait(
        &self,
        mut child: Option<std::process::Child>,
        ready: impl Fn(&editor::LocalDaemonStatus) -> bool,
    ) -> Result<editor::LocalDaemonStatus, &'static str> {
        let mut tries = 1;
        let mut started = std::time::Instant::now();
        ask_until(READY_TIMEOUT, || {
            let ended = child.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(Some(_))));
            let status = self.inspect();
            if ready(&status) {
                return Ok(Some(status));
            }
            if ended && started.elapsed() >= Duration::from_secs(1) {
                if tries == START_TRIES {
                    return Err("local_service_failed");
                }
                tries += 1;
                started = std::time::Instant::now();
                child = self.start()?;
            }
            Ok(None)
        })
    }

    pub(super) fn update(&self, status: &editor::LocalDaemonStatus) -> DaemonUpdate {
        if !self.is_outdated(status) {
            DaemonUpdate::Current
        } else {
            editor::daemon_work(self.home.as_deref()).map_or(DaemonUpdate::Due, DaemonUpdate::Waits)
        }
    }

    /// Whether the daemon that runs is the one of an earlier version of this app.
    fn is_outdated(&self, status: &editor::LocalDaemonStatus) -> bool {
        status.refuses || status.running
            && editor::locate_bundled_bosun_cli(self.cli.as_deref()).filter(|cli| !editor::is_misplaced(cli)).is_some_and(|cli| {
                editor::is_service_managed(&cli, self.home.as_deref(), self.sockets.as_deref())
                    && editor::bundled_commit(&cli).is_some_and(|commit| status.commit.as_ref() != Some(&commit))
            })
    }
}

#[derive(PartialEq, Eq)]
pub(super) enum DaemonUpdate {
    /// The one of this app runs, or none.
    Current,
    /// An earlier one runs and has work, which a new one would end.
    Waits(LocalDaemonWork),
    Due,
}

#[derive(Debug, PartialEq, Eq)]
enum Gone {
    No,
    Stopped,
    Killed,
}

/// Whether the daemon that ran while the app was open still does.
#[derive(Default)]
struct Presence {
    /// Looks in a row that found it.
    steady: u32,
    /// Looks in a row that did not, once it was there.
    missing: Option<u32>,
    restarts: u32,
}

impl Presence {
    fn look(&mut self, running: bool, killed: bool) -> Gone {
        if running {
            self.missing = Some(0);
            self.steady += 1;
            if self.steady >= STEADY_LOOKS {
                self.restarts = 0;
            }
            return Gone::No;
        }
        self.steady = 0;
        // The service manager or an update may be starting the next one.
        let Some(missing) = self.missing.as_mut() else { return Gone::No };
        *missing += 1;
        if *missing < GONE_LOOKS {
            return Gone::No;
        }
        self.missing = None;
        if !killed || self.restarts == START_TRIES {
            return Gone::Stopped;
        }
        self.restarts += 1;
        Gone::Killed
    }
}

/// Runs what blocks (sockets, processes) off the async threads.
pub(super) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, &'static str> + Send + 'static,
) -> Result<T, EngineError> {
    tokio::task::spawn_blocking(work).await.map_err(|_| local_error("local_service_failed"))?.map_err(local_error)
}

#[cfg(unix)]
async fn replace_silent_daemon(daemon: LocalDaemon) -> Result<(), EngineError> {
    let old = daemon.clone();
    blocking(move || match editor::stop_silent_daemon(old.home.as_deref()) {
        Err(err) if { let status = old.inspect(); status.silent || status.refuses } => {
            tracing::warn!(%err, "the daemon that gives no answer could not be stopped");
            Err("local_service_failed")
        }
        _ => Ok(()),
    })
    .await?;
    let mut tries = 0;
    loop {
        tries += 1;
        let new = daemon.clone();
        match blocking(move || new.start_unless_running()).await {
            Err(err) if tries < START_TRIES => {
                tracing::warn!(%err, tries, "no daemon runs in place of the one that gave no answer");
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
            started => return started,
        }
    }
}

/// Whose the daemon of this computer is, by verified account, relay and device list, never by its name.
enum Found {
    Ours(String),
    Foreign(Outcome),
    Removed(String),
    /// It is in no account, or there is none yet.
    Free,
}

/// What the account and this app are while the daemon joins.
struct Target {
    account: String,
    relay: String,
    own: DeviceIdentity,
    list: DeviceList,
    daemon: LocalDaemon,
}

impl Target {
    fn classify(&self, status: &editor::LocalDaemonStatus) -> Found {
        let foreign = || {
            Found::Foreign(Outcome::RefusedForeignAccount {
                existing_account: status.account_id.clone(),
                existing_relay: status.paired_relay.clone(),
            })
        };
        if !status.paired {
            let other = status.account_id.as_ref().is_some_and(|account| *account != self.account);
            return if other && !status.local_mode { foreign() } else { Found::Free };
        }
        if status.account_id.as_ref() != Some(&self.account)
            || !status.paired_relay.as_deref().is_some_and(|relay| relay_origins_match(relay, &self.relay))
        {
            return foreign();
        }
        match status.device_id.as_ref().and_then(|id| Some((id, self.list.get(id)?))) {
            Some((id, info)) if info.revoked_seq.is_some() => Found::Removed(id.clone()),
            Some((id, info)) if info.role == DeviceRole::Machine => Found::Ours(id.clone()),
            _ => foreign(),
        }
    }
}

/// Whether the account no longer has this computer. True once for each removal.
pub(super) fn takes_removal(d: &mut EngineData) -> bool {
    let (Some(local), Some(list)) = (&d.local_machine_device_id, &d.device_list) else { return false };
    let removed = list.get(local).is_some_and(|device| device.revoked_seq.is_some());
    if removed {
        d.local_machine_device_id = None;
    }
    removed
}

/// Lets the next look at the daemon happen, however this one ends.
struct InFlight(ClientEngine);

impl Drop for InFlight {
    fn drop(&mut self) {
        let _ = self.0.mutate(|d| {
            d.local_machine_reconcile_in_flight = false;
            if let Some(local) = d.state.settings.local_machine.as_mut() {
                local.step = None;
            }
            Ok(())
        });
    }
}

impl ClientEngine {
    /// The person agreed to run tasks on this computer. Starts its daemon and adds it to the account.
    pub async fn reconcile_local_machine(&self) -> Result<LocalMachineReconcileOutcome, EngineError> {
        self.set_local_machine_allowed(true);
        self.reconcile_local_machine_and_offer(true).await
    }

    /// The same, and it ends only when the computer is there for the account, or with the reason why not.
    pub(super) async fn connect_local_machine(&self) -> Result<Outcome, EngineError> {
        #[cfg(unix)]
        {
            let local_only = {
                let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                matches!(d.state.auth_state, AuthState::LocalOnly).then(|| LocalDaemon::of(&d))
            };
            if let Some(daemon) = local_only {
                Box::pin(self.restart_for_local_use(daemon)).await?;
                self.local_machine_fault(None);
                return Ok(Outcome::Skipped);
            }
        }
        // The app may be looking at the daemon by itself just now, or still be connecting after the sign-in.
        let deadline = tokio::time::Instant::now() + READY_TIMEOUT;
        let outcome = loop {
            match self.reconcile_local_machine().await? {
                Outcome::Skipped | Outcome::NotSignedIn if tokio::time::Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
                outcome => break outcome,
            }
        };
        self.local_machine_checked(&outcome);
        let device = match &outcome {
            Outcome::ReusedExisting { device_id } | Outcome::AutoEnrolled { device_id } => device_id.clone(),
            // The question whether the computer changes accounts follows.
            Outcome::RefusedForeignAccount { .. } => return Ok(outcome),
            Outcome::RefusedRevoked { .. } => return Err(local_error("local_removed")),
            Outcome::NotSignedIn => return Err(local_error("account_unreachable")),
            Outcome::Skipped | Outcome::AwaitingConsent => return Err(local_error("local_service_timeout")),
        };
        self.local_machine_step(LocalMachineStep::Connecting);
        let deadline = tokio::time::Instant::now() + ONLINE_TIMEOUT;
        let online = loop {
            if self.state().machines.iter().any(|m| m.id == device && m.is_local && m.online) {
                break true;
            }
            if tokio::time::Instant::now() >= deadline {
                break false;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        let _ = self.mutate(|d| {
            if let Some(local) = d.state.settings.local_machine.as_mut() {
                local.step = None;
            }
            if !online {
                d.state.settings.local_machine_offer = Some(LocalMachineOffer::Available);
            }
            Ok(())
        });
        if online {
            self.local_machine_fault(None);
            Ok(outcome)
        } else {
            Err(local_error("local_not_online"))
        }
    }

    /// Replaces the daemon of this computer if it is there and gives no answer, also not after a while, or if it is an
    /// earlier one that hangs up on this app and has no work. Whether it did. It ran, so the new one needs no other yes. One caller at a time does it, and the others then find the new one.
    #[cfg(unix)]
    pub(super) async fn replace_if_silent(&self, daemon: &LocalDaemon) -> Result<bool, EngineError> {
        let _alone = self.inner.daemon_replacement.lock().await;
        let (mut silent, mut refused) = (0, 0);
        while silent < SILENT_TRIES && refused < REFUSED_TRIES {
            let asked = daemon.clone();
            let status = blocking(move || Ok(asked.inspect())).await?;
            if status.refuses {
                refused += 1;
                tokio::time::sleep(Duration::from_millis(500)).await;
                continue;
            }
            if !status.silent {
                self.clear_local_machine_fault(LocalMachineFault::Silent);
                return Ok(false);
            }
            silent += 1;
            // Once can be a busy moment.
            if silent == 2 {
                self.local_machine_fault(Some(LocalMachineFault::Silent));
            }
            tokio::time::sleep(Duration::from_millis(1_500)).await;
        }
        if refused == REFUSED_TRIES {
            let asked = daemon.clone();
            let update = blocking(move || {
                Ok(editor::daemon_work(asked.home.as_deref()).map_or(DaemonUpdate::Due, DaemonUpdate::Waits))
            })
            .await?;
            self.note_daemon_update(&update);
            if update != DaemonUpdate::Due {
                return Ok(false);
            }
        }
        self.local_machine_fault(Some(LocalMachineFault::Restarting));
        // Between the end of the old one and the start of the new one nothing may cut this short.
        let replacing = tokio::spawn(replace_silent_daemon(daemon.clone()));
        let result = replacing.await.unwrap_or_else(|_| Err(local_error("local_service_failed")));
        self.inner.daemon_is_stuck.store(result.is_err(), std::sync::atomic::Ordering::Relaxed);
        self.local_machine_fault(result.is_err().then_some(LocalMachineFault::Failed));
        result.map(|()| true)
    }

    /// Waits for a start of the daemon, and says that it takes a while when it does.
    #[cfg(unix)]
    pub(super) async fn tell_if_slow<T>(&self, start: impl Future<Output = T>) -> T {
        let mut start = std::pin::pin!(start);
        if let Ok(done) = tokio::time::timeout(SLOW_START, &mut start).await {
            return done;
        }
        self.local_machine_fault(Some(LocalMachineFault::Restarting));
        let done = start.await;
        self.clear_local_machine_fault(LocalMachineFault::Restarting);
        done
    }

    /// Starts the daemon again for an app that is used without an account, which connects again by itself.
    #[cfg(unix)]
    async fn restart_for_local_use(&self, daemon: LocalDaemon) -> Result<(), EngineError> {
        self.replace_if_silent(&daemon).await?;
        self.local_machine_step(LocalMachineStep::Starting);
        let result = blocking(move || daemon.start_unless_running()).await;
        let _ = self.mutate(|d| {
            if let Some(local) = d.state.settings.local_machine.as_mut() {
                local.step = None;
            }
            Ok(())
        });
        result
    }

    /// While the app is open: a daemon that is there and gives no answer is replaced, and one that was killed is
    /// started again. One that the person stopped is left alone, and a line says that it does not run.
    pub async fn watch_local_machine(&self) {
        let cli = LocalDaemon::of(&self.inner.data.lock().unwrap_or_else(|e| e.into_inner())).cli;
        if editor::locate_bundled_bosun_cli(cli.as_deref()).is_some_and(|cli| editor::is_misplaced(&cli)) {
            self.local_machine_fault(Some(LocalMachineFault::Misplaced));
            return;
        }
        #[cfg(unix)]
        let mut presence = Presence::default();
        #[cfg(unix)]
        loop {
            tokio::time::sleep(LOOK_EVERY).await;
            if self.inner.daemon_is_stuck.load(std::sync::atomic::Ordering::Relaxed) {
                self.look_at_stuck_daemon().await;
                continue;
            }
            let (daemon, local_only) = {
                let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                let local_only = matches!(d.state.auth_state, AuthState::LocalOnly);
                let waits = self.inner.daemon_update_waits.load(std::sync::atomic::Ordering::Relaxed);
                if d.local_machine_reconcile_in_flight || !(local_only || waits || d.state.machines.iter().any(|m| m.is_local)) {
                    continue;
                }
                (LocalDaemon::of(&d), local_only)
            };
            // One that is about to end gives no answer for a moment either, and is not to be started again.
            let replaced = match self.replace_if_silent(&daemon).await {
                Ok(false) => {
                    let asked = daemon.clone();
                    let look = blocking(move || Ok((asked.inspect().running, editor::daemon_was_killed(asked.home.as_deref())))).await;
                    let (running, killed) = look.unwrap_or_default();
                    if running && self.has_local_machine_fault() {
                        self.local_machine_fault(None);
                    }
                    match presence.look(running, killed) {
                        Gone::No => self.finish_daemon_update(&daemon, false).await,
                        Gone::Stopped => {
                            self.local_machine_fault(Some(LocalMachineFault::Failed));
                            Ok(false)
                        }
                        Gone::Killed => self.start_killed_daemon(&daemon).await,
                    }
                }
                replaced => replaced,
            };
            if matches!(replaced, Ok(true)) && !local_only {
                let _ = self.reconcile_local_machine_and_offer(false).await;
            }
        }
    }

    /// Something holds the daemon's socket, gives no answer and could not be ended. The line about it stays until
    /// the daemon answers. Once nobody is at the socket, the daemon is started again, one time.
    #[cfg(unix)]
    async fn look_at_stuck_daemon(&self) {
        let (daemon, local_only) = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            if d.local_machine_reconcile_in_flight {
                return;
            }
            (LocalDaemon::of(&d), matches!(d.state.auth_state, AuthState::LocalOnly))
        };
        let asked = daemon.clone();
        let Ok(status) = blocking(move || Ok(asked.inspect())).await else { return };
        if status.silent || status.refuses {
            return;
        }
        let stuck = &self.inner.daemon_is_stuck;
        stuck.store(false, std::sync::atomic::Ordering::Relaxed);
        let done = if local_only {
            status.running || self.start_killed_daemon(&daemon).await.is_ok()
        } else {
            // It also starts the daemon, if the person agreed to that before.
            match self.reconcile_local_machine_and_offer(false).await {
                Ok(Outcome::Skipped | Outcome::NotSignedIn) => {
                    stuck.store(true, std::sync::atomic::Ordering::Relaxed);
                    false
                }
                done => done.is_ok(),
            }
        };
        if done && self.has_local_machine_fault() {
            self.local_machine_fault(None);
        }
    }

    /// It ran and the person did not stop it, so it needs no other yes.
    #[cfg(unix)]
    async fn start_killed_daemon(&self, daemon: &LocalDaemon) -> Result<bool, EngineError> {
        let _alone = self.inner.daemon_replacement.lock().await;
        tracing::warn!("the daemon ended by itself and is started again");
        let new = daemon.clone();
        let started = blocking(move || new.start_unless_running()).await;
        self.local_machine_fault(started.is_err().then_some(LocalMachineFault::Failed));
        started.map(|()| true)
    }

    /// Updates the daemon although that ends its turns and terminals. The person agreed to it.
    pub(super) async fn update_local_machine(&self) -> Result<(), EngineError> {
        #[cfg(unix)]
        {
            let (daemon, local_only) = {
                let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
                (LocalDaemon::of(&d), matches!(d.state.auth_state, AuthState::LocalOnly))
            };
            if self.finish_daemon_update(&daemon, true).await? && !local_only {
                self.reconcile_local_machine_and_offer(false).await?;
            }
        }
        Ok(())
    }

    /// Starts the daemon of this app once the earlier one has no work left, or with `now` also before. Whether it did.
    #[cfg(unix)]
    async fn finish_daemon_update(&self, daemon: &LocalDaemon, now: bool) -> Result<bool, EngineError> {
        if !self.inner.daemon_update_waits.load(std::sync::atomic::Ordering::Relaxed) {
            return Ok(false);
        }
        let _alone = self.inner.daemon_replacement.lock().await;
        let asked = daemon.clone();
        let (update, status) = blocking(move || {
            let status = asked.inspect();
            Ok((asked.update(&status), status))
        })
        .await?;
        if update == DaemonUpdate::Current || !now && update != DaemonUpdate::Due {
            self.note_daemon_update(&update);
            return Ok(false);
        }
        let new = daemon.clone();
        let started = blocking(move || {
            // The new one could not ask it to make room.
            if status.refuses && let Err(err) = editor::stop_silent_daemon(new.home.as_deref()) {
                tracing::warn!(%err, "the earlier daemon could not be stopped");
            }
            let child = new.start()?;
            new.wait(child, |new| new.socket_path.is_some() && new.commit != status.commit)
        })
        .await;
        self.note_daemon_update(&DaemonUpdate::Current);
        if started.is_err() {
            self.local_machine_fault(Some(LocalMachineFault::Failed));
        }
        started.map(|_| true)
    }

    pub(super) fn note_daemon_update(&self, update: &DaemonUpdate) {
        let work = match update {
            DaemonUpdate::Waits(work) => Some(work.clone()),
            _ => None,
        };
        self.inner.daemon_update_waits.store(work.is_some(), std::sync::atomic::Ordering::Relaxed);
        if work.is_some() {
            self.local_machine_fault(Some(LocalMachineFault::UpdateWaits));
        } else {
            self.clear_local_machine_fault(LocalMachineFault::UpdateWaits);
        }
        if work.is_some() || self.state().settings.local_machine.is_some_and(|local| local.waits_for.is_some()) {
            let _ = self.mutate(|d| {
                d.state.settings.local_machine.get_or_insert_with(this_computer).waits_for = work;
                Ok(())
            });
        }
    }

    /// A postponed update is none: it goes when the update is done.
    fn has_local_machine_fault(&self) -> bool {
        self.state().settings.local_machine.and_then(|local| local.fault).is_some_and(|fault| fault != LocalMachineFault::UpdateWaits)
    }

    pub(super) fn local_machine_fault(&self, fault: Option<LocalMachineFault>) {
        let _ = self.mutate(|d| {
            let local = d.state.settings.local_machine.get_or_insert_with(this_computer);
            // Only opening the app from another place changes that.
            if local.fault != Some(LocalMachineFault::Misplaced) {
                local.fault = fault;
            }
            Ok(())
        });
    }

    fn clear_local_machine_fault(&self, fault: LocalMachineFault) {
        if self.state().settings.local_machine.is_some_and(|local| local.fault == Some(fault)) {
            self.local_machine_fault(None);
        }
    }

    fn local_machine_step(&self, step: LocalMachineStep) {
        let _ = self.mutate(|d| {
            d.state.settings.local_machine.get_or_insert_with(this_computer).step = Some(step);
            Ok(())
        });
    }

    pub(super) fn set_local_machine_allowed(&self, allowed: bool) {
        let AuthState::SignedIn { account_id, .. } = &self.state().auth_state else {
            return;
        };
        let store = self.inner.store.lock().unwrap_or_else(|e| e.into_inner());
        let Some(store) = store.as_ref() else { return };
        let mut accounts = local_machine_accounts(store);
        accounts.insert(account_id.clone(), Value::Bool(allowed));
        let _ = store.set_setting(None, SETTING_LOCAL_MACHINE_ALLOWED, Value::Object(accounts));
    }

    pub(super) fn local_machine_allowed(&self) -> Option<bool> {
        let AuthState::SignedIn { account_id, .. } = &self.state().auth_state else {
            return None;
        };
        let store = self.inner.store.lock().unwrap_or_else(|e| e.into_inner());
        let store = store.as_ref()?;
        local_machine_accounts(store).get(account_id).and_then(Value::as_bool).or_else(|| {
            // Where builds before the first release of this setting kept it.
            store.get_setting(Some(account_id), SETTING_LOCAL_MACHINE_ALLOWED).ok()??.as_bool()
        })
    }

    /// This computer was just taken out of the account. It can come back at once, but only when the person asks.
    pub(super) fn offer_to_join_again(&self) {
        self.set_local_machine_allowed(false);
        let engine = self.clone();
        self.in_background(async move {
            // The app may be looking at the daemon just now.
            for _ in 0..50 {
                match engine.reconcile_local_machine_and_offer(false).await {
                    Ok(Outcome::Skipped) => tokio::time::sleep(Duration::from_millis(200)).await,
                    _ => return,
                }
            }
        });
    }

    /// With `agreed` false, which is the check after each connection, it starts or enrolls the daemon only if the
    /// person agreed before; otherwise it offers to.
    pub(super) async fn reconcile_local_machine_and_offer(&self, agreed: bool) -> Result<Outcome, EngineError> {
        let result = self.reconcile_local_machine_if_allowed(agreed).await;
        let offer = match &result {
            // These leave the offer as it is.
            Ok(Outcome::AwaitingConsent | Outcome::Skipped | Outcome::NotSignedIn) => return result,
            Ok(Outcome::RefusedRevoked { .. }) | Err(_) => Some(LocalMachineOffer::Available),
            Ok(_) => None,
        };
        let _ = self.mutate(|d| {
            d.state.settings.local_machine_offer = offer;
            Ok(())
        });
        result
    }

    #[cfg(not(unix))]
    async fn reconcile_local_machine_if_allowed(&self, _agreed: bool) -> Result<Outcome, EngineError> {
        Ok(Outcome::Skipped)
    }

    #[cfg(unix)]
    async fn reconcile_local_machine_if_allowed(&self, agreed: bool) -> Result<Outcome, EngineError> {
        let (target, relay_handle) = {
            let mut d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            if d.mode != EngineMode::Live || d.local_device_revoked || d.local_machine_reconcile_in_flight {
                return Ok(Outcome::Skipped);
            }
            let AuthState::SignedIn { account_id, .. } = &d.state.auth_state else {
                return Ok(Outcome::NotSignedIn);
            };
            let Some(list) = d.device_list.as_ref().filter(|list| {
                list.head().is_some() && list.require_active(&d.identity.device, Some(DeviceRole::Client)).is_ok()
            }) else {
                return Ok(Outcome::NotSignedIn);
            };
            let target = Target {
                account: account_id.clone(),
                relay: d.state.settings.relay_url.clone(),
                own: d.identity.clone(),
                list: list.clone(),
                daemon: LocalDaemon::of(&d),
            };
            d.local_machine_reconcile_in_flight = true;
            (target, d.relay_handle.clone())
        };
        let _in_flight = InFlight(self.clone());
        let outcome = self.look_at_local_machine(&target, agreed).await;
        match &outcome {
            Ok(Outcome::AwaitingConsent) => {}
            Ok(done) => {
                let device = match done {
                    Outcome::ReusedExisting { device_id } | Outcome::AutoEnrolled { device_id } => Some(device_id),
                    _ => None,
                };
                let _ = self.mutate(|d| {
                    d.local_machine_device_id = device.cloned();
                    d.local_machine_reconciled_key = Some((target.account.clone(), target.relay.clone()));
                    for m in &mut d.state.machines {
                        m.is_local = Some(&m.id) == device;
                    }
                    Ok(())
                });
                if device.is_some() && let Some(relay) = relay_handle {
                    let _ = relay.subscribe_discovery_after(target.account.clone(), None).await;
                }
            }
            // Who pressed the button reads the reason there. Otherwise a line on the page says it.
            // The line about the update says it already.
            Err(EngineError::LocalMachine { code }) if code == "local_busy" => {}
            Err(err) if !agreed => {
                tracing::warn!(%err, "this computer did not come into the account");
                self.local_machine_fault(Some(LocalMachineFault::Failed));
            }
            Err(_) => {}
        }
        outcome
    }

    #[cfg(unix)]
    async fn look_at_local_machine(&self, target: &Target, agreed: bool) -> Result<Outcome, EngineError> {
        let inspect = || {
            let daemon = target.daemon.clone();
            blocking(move || {
                let status = daemon.inspect();
                Ok((daemon.update(&status), status))
            })
        };
        let set_running = |running: bool| {
            let _ = self.mutate(|d| {
                d.state.settings.local_daemon_running = running;
                Ok(())
            });
        };
        let (mut update, mut status) = inspect().await?;
        if status.silent || status.refuses {
            Box::pin(self.replace_if_silent(&target.daemon)).await?;
            (update, status) = inspect().await?;
        }
        if status.refuses {
            return Err(local_error("local_busy"));
        }
        set_running(status.running);
        let mut found = target.classify(&status);
        if let Found::Foreign(outcome) = found {
            return Ok(outcome);
        }
        let device = match &found {
            Found::Ours(id) | Found::Removed(id) => Some(id.clone()),
            _ => None,
        };
        if let Found::Ours(id) = &found {
            // Known for certain, also when the daemon does not start.
            self.mutate(|d| {
                for m in &mut d.state.machines {
                    m.is_local = m.id == *id;
                }
                d.local_machine_device_id = Some(id.clone());
                Ok(())
            })?;
            // It joined through an earlier version or the command line, which left no answer. That is a yes.
            if self.local_machine_allowed().is_none() {
                self.set_local_machine_allowed(true);
            }
        }
        self.note_daemon_update(&update);
        let replace = update == DaemonUpdate::Due;
        if matches!(found, Found::Ours(_)) && status.running && !replace {
            return Ok(Outcome::ReusedExisting { device_id: device.unwrap_or_default() });
        }
        if !agreed {
            let allowed = self.local_machine_allowed();
            if let Found::Removed(device_id) = found {
                // Someone took this computer out of the account. It comes back only when it is asked to.
                self.set_local_machine_allowed(false);
                return Ok(Outcome::RefusedRevoked { device_id });
            }
            if allowed != Some(true) {
                self.mutate(|d| {
                    d.state.settings.local_machine_offer = Some(match allowed {
                        Some(_) => LocalMachineOffer::Available,
                        None => LocalMachineOffer::Ask,
                    });
                    Ok(())
                })?;
                return Ok(Outcome::AwaitingConsent);
            }
        }
        if let Found::Removed(_) = found {
            // It leaves the account that took it out, and comes back as a new device.
            self.local_machine_step(LocalMachineStep::Starting);
            let (daemon, account) = (target.daemon.clone(), target.account.clone());
            blocking(move || {
                local_sign_out::leave(&account, daemon.sockets.as_deref(), daemon.home.as_deref(), daemon.cli.as_deref())
                    .map_err(|err| {
                        tracing::warn!(%err, "the daemon did not leave the account");
                        "local_removed"
                    })
            })
            .await?;
            let old = device.clone();
            let daemon = target.daemon.clone();
            // The old one takes a moment to stop.
            let _ = blocking(move || daemon.wait(None, |status| !status.running || status.device_id != old)).await;
            status = inspect().await?.1;
            found = target.classify(&status);
            if let Found::Removed(device_id) = found {
                return Ok(Outcome::RefusedRevoked { device_id });
            }
        }
        let ready = |status: &editor::LocalDaemonStatus| status.paired || status.can_pair;
        if replace || !status.running || !(status.paired || status.can_pair) {
            if replace || !status.running {
                self.local_machine_step(LocalMachineStep::Installing);
                let daemon = target.daemon.clone();
                let child = blocking(move || daemon.start()).await?;
                self.local_machine_step(LocalMachineStep::Starting);
                let daemon = target.daemon.clone();
                let old = status.commit.clone();
                let started = self
                    .tell_if_slow(blocking(move || {
                        daemon.wait(child, |status| status.running && ready(status) && (!replace || status.commit != old))
                    }))
                    .await;
                status = match started {
                    Ok(status) => status,
                    Err(err) => {
                        set_running(false);
                        // It may have stopped because this computer turned out to be someone else's.
                        return match target.classify(&inspect().await?.1) {
                            Found::Foreign(outcome) => Ok(outcome),
                            _ => Err(err),
                        };
                    }
                };
            } else {
                // One that just left an account opens its door again. A daemon of an earlier version does not.
                self.local_machine_step(LocalMachineStep::Starting);
                let daemon = target.daemon.clone();
                status = blocking(move || {
                    daemon.wait(None, ready).or_else(|_| {
                        let child = daemon.start()?;
                        daemon.wait(child, ready).map_err(|_| "local_app_refused")
                    })
                })
                .await?;
            }
            set_running(status.running);
            found = target.classify(&status);
        }
        match found {
            Found::Foreign(outcome) => return Ok(outcome),
            Found::Removed(device_id) => return Ok(Outcome::RefusedRevoked { device_id }),
            Found::Ours(device_id) => return Ok(Outcome::ReusedExisting { device_id }),
            Found::Free => {}
        }

        self.local_machine_step(LocalMachineStep::Pairing);
        let socket = editor::resolve_local_socket_dir(target.daemon.sockets.as_deref())
            .map(|dir| dir.join("pair.sock"))
            .ok_or_else(|| local_error("local_service_failed"))?;
        let paired = run_local_machine_pair_sponsor(
            &socket, &target.relay, &target.account, &target.own, target.list.clone(), PAIR_TIMEOUT,
        )
        .await;
        match paired {
            Ok(joined) => {
                let device_id = joined.machine_device_id;
                self.mutate(|d| {
                    apply_verified_dev_entries(d, joined.updated_entries, &self.inner.store);
                    Ok(())
                })?;
                Ok(Outcome::AutoEnrolled { device_id })
            }
            Err(RelayError::Protocol(code)) if code == "revoked" => {
                Ok(Outcome::RefusedRevoked { device_id: status.device_id.unwrap_or_default() })
            }
            Err(err) => {
                tracing::warn!(%err, "this computer did not join the account");
                Err(local_error(match err {
                    RelayError::LocalSocket(_) => "local_app_refused",
                    RelayError::Transport(_) => "account_unreachable",
                    _ => "local_pair_failed",
                }))
            }
        }
    }
}

/// What was answered for each account. It belongs to the computer, so signing out does not forget it.
fn local_machine_accounts(store: &LocalStore) -> serde_json::Map<String, Value> {
    match store.get_setting(None, SETTING_LOCAL_MACHINE_ALLOWED) {
        Ok(Some(Value::Object(accounts))) => accounts,
        _ => serde_json::Map::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_killed_daemon_that_ran_comes_back() {
        let mut presence = Presence::default();
        for _ in 0..5 {
            assert_eq!(presence.look(false, true), Gone::No, "it did not run while the app was open");
        }
        presence.look(true, false);
        assert_eq!(presence.look(false, false), Gone::No, "an update may be starting the next one");
        assert_eq!(presence.look(false, false), Gone::Stopped);
        assert_eq!(presence.look(false, false), Gone::No, "it is said once");
        for _ in 0..START_TRIES {
            presence.look(true, false);
            assert_eq!([presence.look(false, true), presence.look(false, true)], [Gone::No, Gone::Killed]);
        }
        presence.look(true, false);
        assert_eq!([presence.look(false, true), presence.look(false, true)], [Gone::No, Gone::Stopped], "it never lasts");
        for _ in 0..STEADY_LOOKS {
            presence.look(true, false);
        }
        assert_eq!([presence.look(false, true), presence.look(false, true)], [Gone::No, Gone::Killed]);
    }

    #[cfg(unix)]
    #[test]
    fn a_daemon_that_ends_at_once_is_started_again_a_few_times() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("bosun");
        // It works at the start number that `lasts` says, as if the one before it still held its files.
        let run = |lasts: u32| {
            let (starts, up) = (dir.path().join("starts"), dir.path().join("up"));
            let _ = std::fs::remove_file(&starts);
            let _ = std::fs::remove_file(&up);
            let script = format!(
                "#!/bin/sh\necho x >> '{0}'\n[ $(wc -l < '{0}') -eq {lasts} ] || exit 1\ntouch '{1}'\n",
                starts.display(),
                up.display()
            );
            std::fs::write(&cli, script).unwrap();
            std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
            let daemon = LocalDaemon {
                sockets: Some(dir.path().join("sockets")),
                home: Some(dir.path().join("home")),
                cli: Some(cli.clone()),
            };
            let result = daemon.wait(daemon.start().unwrap(), |_| up.exists()).map(|_| ());
            (result, std::fs::read_to_string(&starts).unwrap().lines().count())
        };
        assert_eq!(run(2), (Ok(()), 2));
        assert_eq!(run(START_TRIES + 1), (Err("local_service_failed"), START_TRIES as usize));
    }

    #[test]
    fn a_daemon_that_refuses_is_not_asked_all_the_time() {
        let mut asked = 0;
        let refused = ask_until::<()>(Duration::from_secs(2), || {
            asked += 1;
            Ok(None)
        });
        assert_eq!(refused, Err("local_service_timeout"));
        assert!((4..=8).contains(&asked), "{asked}");
        let mut answers = [None, None, Some(7)].into_iter();
        assert_eq!(ask_until(Duration::from_secs(2), || Ok(answers.next().unwrap())), Ok(7));
        assert_eq!(ask_until::<()>(Duration::from_secs(2), || Err("local_service_failed")), Err("local_service_failed"));
    }
}
