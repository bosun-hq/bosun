//! Tells the person that a newer Claude Code, Codex or Antigravity CLI exists (protocol §5.16,
//! `apps/bosund/src/runtime-updates/`). Nothing here starts a program or installs anything. Checks
//! are off until the person turns them on, and only two public registries are ever asked.

use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::ffi::OsString;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use crate::protocol::{RuntimeBuildState, RuntimeId};
use crate::runtimes::agy::AGY_MINIMUM_VERSION;
use crate::runtimes::discovery::{is_executable_file, runtime_binary_candidates, DiscoveredRuntime};
use crate::secret_fetch::public_get;

const HOUR: i64 = 60 * 60_000;
const SPACING: i64 = 6 * HOUR;
const MAX_BACKOFF: i64 = 24 * HOUR;
const MAX_PER_HOUR: usize = 8;
const TTL: i64 = 7 * 24 * HOUR;
const MAX_METADATA: usize = 64 * 1024;
const FILE: &str = "runtime-update-checks.json";

type Version = (u64, u64, u64);

/// `x.y.z` without leading zeros or anything after it. Nothing else can be compared.
fn canonical(text: &str) -> Option<Version> {
    let mut parts = text.split('.').map(|part| {
        let plain = (1..=8).contains(&part.len())
            && part.bytes().all(|b| b.is_ascii_digit())
            && (part == "0" || !part.starts_with('0'));
        plain.then(|| part.parse().ok()).flatten()
    });
    match (parts.next()?, parts.next()?, parts.next()?, parts.next()) {
        (Some(a), Some(b), Some(c), None) => Some((a, b, c)),
        _ => None,
    }
}

// ── where the CLI came from ─────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Artifact {
    Npm(&'static str),
    Cask(&'static str),
}

impl Artifact {
    fn id(&self) -> String {
        match self {
            Artifact::Npm(name) => format!("npm:{name}"),
            Artifact::Cask(token) => format!("homebrew:{token}"),
        }
    }

    fn source(&self) -> &'static str {
        match self {
            Artifact::Npm(_) => "npm",
            Artifact::Cask(_) => "homebrew",
        }
    }

    fn url(&self) -> (&'static str, String) {
        match self {
            Artifact::Npm(name) => {
                ("registry.npmjs.org", format!("/-/package/{}/dist-tags", name.replace('/', "%2F")))
            }
            Artifact::Cask(token) => ("formulae.brew.sh", format!("/api/cask/{token}.json")),
        }
    }

    /// The version of `channel` in a response body.
    fn read(&self, channel: &str, body: &Value) -> Option<String> {
        let version = match self {
            Artifact::Npm(_) => &body[channel],
            Artifact::Cask(token) => Some(&body["version"]).filter(|_| body["token"] == *token)?,
        };
        version.as_str().filter(|v| canonical(v).is_some()).map(str::to_owned)
    }
}

struct Sources {
    npm: Option<&'static str>,
    /// Cask token and the channel it follows.
    casks: &'static [(&'static str, &'static str)],
    docs: bool,
    disabled_env: Option<&'static str>,
}

fn sources(runtime: RuntimeId) -> Sources {
    match runtime {
        RuntimeId::Codex => {
            Sources { npm: Some("@openai/codex"), casks: &[("codex", "latest")], docs: false, disabled_env: None }
        }
        RuntimeId::Claude => Sources {
            npm: Some("@anthropic-ai/claude-code"),
            casks: &[("claude-code", "stable"), ("claude-code@latest", "latest")],
            docs: true,
            disabled_env: Some("DISABLE_UPDATES"),
        },
        RuntimeId::Agy => {
            Sources { npm: None, casks: &[("antigravity-cli", "latest")], docs: true, disabled_env: None }
        }
        RuntimeId::Grok => Sources { npm: Some("@xai-official/grok"), casks: &[], docs: true, disabled_env: None },
        RuntimeId::Dsh => Sources { npm: Some("@deepseek-ai/dsh"), casks: &[], docs: false, disabled_env: None },
        RuntimeId::Devin => Sources { npm: Some("devin"), casks: &[], docs: true, disabled_env: None },
    }
}

/// The machine as the checks see it.
struct Host {
    home: PathBuf,
    env: HashMap<OsString, OsString>,
    path: Vec<PathBuf>,
    brew_prefixes: Vec<PathBuf>,
    projects: Vec<PathBuf>,
    uid: u32,
    /// Directories from here up are trusted. The root, except in tests.
    trusted_root: PathBuf,
}

impl Host {
    fn current(projects: Vec<PathBuf>) -> Self {
        let home = crate::config::user_home();
        let mut env: HashMap<_, _> = std::env::vars_os().collect();
        env.extend(crate::login_path::current_path().map(|path| (OsString::from("PATH"), path)));
        let path = env.get(&OsString::from("PATH")).map(|p| std::env::split_paths(p).collect()).unwrap_or_default();
        let brew_prefixes =
            ["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"].iter().map(PathBuf::from)
                .chain([home.join(".linuxbrew")]).collect();
        // SAFETY: `geteuid` has no preconditions.
        let uid = unsafe { libc::geteuid() };
        Self { home, env, path, brew_prefixes, projects, uid, trusted_root: PathBuf::from("/") }
    }

    fn has_env(&self, name: &str) -> bool {
        self.env.contains_key(&OsString::from(name))
    }

    fn first_on_path(&self, command: &str) -> Option<PathBuf> {
        self.path.iter().map(|dir| dir.join(command)).find(|file| is_executable_file(file))
    }

    /// Owned by this user or root, and writable by nobody else.
    fn owned(&self, meta: &std::fs::Metadata) -> bool {
        (meta.uid() == 0 || meta.uid() == self.uid) && meta.mode() & 0o022 == 0
    }

    fn trusted_dir(&self, dir: &Path) -> bool {
        let Ok(meta) = dir.symlink_metadata() else { return false };
        // A standard Homebrew prefix on macOS belongs to the admin group (80).
        let admin = cfg!(target_os = "macos")
            && meta.gid() == 80
            && (meta.uid() == 0 || meta.uid() == self.uid)
            && meta.mode() & 0o022 == 0o020;
        meta.is_dir() && (self.owned(&meta) || admin)
    }

    /// The JSON file `relative` beneath `root`, read without following links below it.
    fn read_beneath(&self, root: &Path, relative: &str) -> Option<Value> {
        if root.canonicalize().ok()? != root {
            return None;
        }
        let above = root.ancestors().take_while(|dir| dir.starts_with(&self.trusted_root));
        let file = root.join(relative);
        let below = file.parent()?.ancestors().take_while(|dir| *dir != root);
        if !above.chain(below).all(|dir| self.trusted_dir(dir)) {
            return None;
        }
        let open = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&file)
            .ok()?;
        if !open.metadata().ok()?.is_file() {
            return None;
        }
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut std::io::Read::take(open, MAX_METADATA as u64 + 1), &mut bytes).ok()?;
        (bytes.len() <= MAX_METADATA).then(|| serde_json::from_slice(&bytes).ok()).flatten()
    }

    /// npm's own prefix, when the first `npm` and `node` on the PATH belong to one install.
    fn npm_prefix(&self) -> Option<PathBuf> {
        let npm = self.first_on_path("npm")?.canonicalize().ok()?;
        let prefix = npm.to_str()?.strip_suffix("/lib/node_modules/npm/bin/npm-cli.js").map(PathBuf::from)?;
        let node = self.first_on_path("node")?.canonicalize().ok()?;
        (node == prefix.join("bin/node")).then_some(prefix)
    }

    /// The public registry is where npm would look: no setting may point it elsewhere. The files are
    /// not opened, since they can hold tokens.
    fn npm_is_public(&self) -> bool {
        let Some(prefix) = self.npm_prefix() else { return false };
        let changed = self.env.keys().any(|key| {
            let key = key.to_string_lossy();
            key.to_ascii_lowercase().starts_with("npm_config_") || key == "PREFIX" || key == "NODE_OPTIONS"
        });
        !changed
            && [self.home.join(".npmrc"), prefix.join("etc/npmrc"), prefix.join("lib/node_modules/npm/npmrc")]
                .iter()
                .all(|file| absent(file))
    }

    fn cask_is_public(&self, prefix: &Path, root: &Path) -> bool {
        let receipt = self.read_beneath(root, ".metadata/INSTALL_RECEIPT.json");
        let mut settings = vec![
            self.home.join(".homebrew/brew.env"),
            prefix.join("etc/homebrew/brew.env"),
            PathBuf::from("/etc/homebrew/brew.env"),
        ];
        if let Some(dir) = self.env.get(&OsString::from("XDG_CONFIG_HOME")) {
            settings.push(Path::new(dir).join("homebrew/brew.env"));
        }
        !absent(&prefix.join("bin/brew"))
            && receipt.is_some_and(|r| r["source"]["tap"] == "homebrew/cask")
            && !self.has_env("HOMEBREW_NO_INSTALL_FROM_API")
            && !self.has_env("HOMEBREW_API_DOMAIN")
            && settings.iter().all(|file| absent(file))
    }
}

/// True only when nothing is there. A file that can't be looked at counts as present.
fn absent(path: &Path) -> bool {
    matches!(path.symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
}

#[derive(Debug)]
struct Route {
    artifact: Artifact,
    channel: &'static str,
    prefix: PathBuf,
    /// The package's own directory.
    root: PathBuf,
}

#[derive(Debug)]
enum Install {
    Route(Route),
    AppBundle,
    SystemPackage,
    Unknown(&'static str),
}

struct Cli<'a> {
    runtime: RuntimeId,
    path: &'a Path,
    real: PathBuf,
    version: Option<&'a str>,
}

fn classify(cli: &Cli, host: &Host) -> Install {
    let real = &cli.real;
    let text = real.to_string_lossy();
    let bundled = text.contains(".app/Contents/");
    if host.projects.iter().any(|root| real.starts_with(root)) || (!bundled && project_module(real)) {
        return Install::Unknown("ambiguous_copy");
    }
    if !trusted_chain(cli.path, host) {
        return Install::Unknown("no_source");
    }
    if bundled {
        return Install::AppBundle;
    }
    let system = ["/usr", "/bin", "/sbin", "/snap", "/opt"].iter().any(|root| real.starts_with(root))
        && !real.starts_with("/usr/local")
        && !host.brew_prefixes.iter().any(|prefix| real.starts_with(prefix));
    if system && real.metadata().is_ok_and(|meta| meta.uid() == 0) {
        return Install::SystemPackage;
    }
    if let Some(route) = homebrew(cli, host) {
        return Install::Route(route);
    }
    npm_global(cli, host).unwrap_or(Install::Unknown("no_source"))
}

/// A `node_modules` that isn't a global one belongs to some project.
fn project_module(real: &Path) -> bool {
    let parts: Vec<_> = real.components().collect();
    parts.iter().position(|part| *part == Component::Normal("node_modules".as_ref()))
        .is_some_and(|at| at == 0 || parts[at - 1] != Component::Normal("lib".as_ref()))
}

/// Every link from the command to its file belongs to this user or root.
fn trusted_chain(path: &Path, host: &Host) -> bool {
    let mut current = path.to_path_buf();
    for _ in 0..=8 {
        let Ok(meta) = current.symlink_metadata() else { return false };
        if !meta.is_symlink() {
            return host.owned(&meta);
        }
        // Linux gives every link mode 0777, so only the owner counts.
        if meta.uid() != 0 && meta.uid() != host.uid {
            return false;
        }
        let (Ok(target), Some(dir)) = (current.read_link(), current.parent()) else { return false };
        current = dir.join(target);
    }
    false
}

fn homebrew(cli: &Cli, host: &Host) -> Option<Route> {
    host.brew_prefixes.iter().find_map(|prefix| {
        let prefix = prefix.canonicalize().ok()?;
        let base = prefix.join("Caskroom");
        let mut rest = cli.real.strip_prefix(&base).ok()?.components();
        let token = rest.next()?.as_os_str().to_str()?;
        let (token, channel) = *sources(cli.runtime).casks.iter().find(|(name, _)| *name == token)?;
        rest.nth(1)?;
        Some(Route { artifact: Artifact::Cask(token), channel, root: base.join(token), prefix })
    })
}

fn npm_global(cli: &Cli, host: &Host) -> Option<Install> {
    let package = sources(cli.runtime).npm?;
    let real = cli.real.to_str()?;
    let prefix = PathBuf::from(&real[..real.find("/lib/node_modules/").filter(|at| *at > 0)?]);
    let root = prefix.join("lib/node_modules").join(package);
    if !cli.real.starts_with(&root) {
        return None;
    }
    let manifest = host.read_beneath(&root, "package.json")?;
    if manifest["name"] != package || manifest["version"].as_str() != cli.version {
        return None;
    }
    let text = prefix.to_string_lossy();
    if ["/installs/node/", "/versions/node/", "/node-versions/"].iter().any(|dir| text.contains(dir)) {
        return Some(Install::Unknown("version_managed"));
    }
    Some(Install::Route(Route { artifact: Artifact::Npm(package), channel: "latest", prefix, root }))
}

fn eligible(route: &Route, host: &Host) -> bool {
    match route.artifact {
        Artifact::Npm(_) => host.npm_is_public(),
        Artifact::Cask(_) => host.cask_is_public(&route.prefix, &route.root),
    }
}

/// Why the usual update command might change another copy than the one Bosun runs, or need a password.
fn command_block(cli: &Cli, route: &Route, host: &Host) -> Option<&'static str> {
    let copies: BTreeSet<_> = host
        .path
        .iter()
        .map(|dir| dir.join(cli.runtime.binary_name()))
        .chain(runtime_binary_candidates(cli.runtime, &host.home))
        .filter(|file| is_executable_file(file))
        .filter_map(|file| file.canonicalize().ok())
        .collect();
    if copies.len() != 1 {
        return Some("ambiguous_copy");
    }
    let bin = route.prefix.join("bin");
    let writable = |dir: &Path| {
        let name = std::ffi::CString::new(dir.as_os_str().as_encoded_bytes()).ok();
        // SAFETY: `name` is a NUL-terminated string that outlives the call.
        name.is_some_and(|name| unsafe { libc::access(name.as_ptr(), libc::W_OK) } == 0)
            && dir.metadata().is_ok_and(|meta| meta.uid() == host.uid)
    };
    if ![route.root.as_path(), route.root.parent().unwrap_or(&route.root), &bin].into_iter().all(writable) {
        return Some("needs_elevation");
    }
    let launches = bin.join(cli.runtime.binary_name()).canonicalize().is_ok_and(|real| real == cli.real);
    let manager = match route.artifact {
        Artifact::Npm(_) => host.npm_prefix().as_ref() == Some(&route.prefix),
        Artifact::Cask(_) => {
            let brew = host.first_on_path("brew").and_then(|file| file.canonicalize().ok());
            brew.is_some() && brew == bin.join("brew").canonicalize().ok()
        }
    };
    (!(launches && manager)).then_some("manager_unverified")
}

// ── what is published ───────────────────────────────────────────────────────

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Latest {
    latest: Option<String>,
    ok_at: Option<i64>,
    failures: u32,
    next_at: i64,
}

fn status(cli: &Cli, host: &Host, install: &Install, cached: Option<&Latest>, data_dir: &Path, now: i64) -> Option<Value> {
    let sources = sources(cli.runtime);
    let docs = if sources.docs { "docs" } else { "none" };
    let plain = |kind: &str, hint: &str, reason: &str| {
        json!({ "v": 1, "kind": kind, "source": "none", "channel": null, "status": "unchecked", "hint": hint, "reason": reason })
    };
    let route = match install {
        Install::AppBundle => return Some(plain("app_bundle", "app", "app_managed")),
        Install::SystemPackage => return Some(plain("system_package", docs, "system_managed")),
        Install::Unknown(reason) => return Some(plain("unknown", docs, reason)),
        Install::Route(route) => route,
    };
    let kind = match route.artifact {
        Artifact::Npm(_) => "npm_global",
        Artifact::Cask(_) => "homebrew",
    };
    let row = |status: &str, source: &str, fields: Value| {
        let mut row = json!({ "v": 1, "kind": kind, "source": source, "channel": route.channel, "status": status });
        if let (Some(row), Value::Object(fields)) = (row.as_object_mut(), fields) {
            row.extend(fields);
        }
        Some(row)
    };
    if !eligible(route, host) {
        return row("unchecked", "none", json!({ "hint": docs, "reason": "unknown_source" }));
    }
    let source = route.artifact.source();
    let unchecked = |hint: &str, reason: &str| row("unchecked", source, json!({ "hint": hint, "reason": reason }));
    let disabled = sources.disabled_env.and_then(|name| host.env.get(&OsString::from(name)))
        .is_some_and(|value| !["", "0", "false"].iter().any(|off| value == *off));
    let installed = cli.version.and_then(canonical);
    let known = cached.and_then(|c| Some((c.latest.as_deref()?, c.ok_at.filter(|at| now - at <= TTL)?)));
    let Some((latest, checked_at)) = known else {
        return match cached {
            Some(c) if c.failures > 0 || c.ok_at.is_some() => unchecked(docs, "check_failed"),
            _ if installed.is_none() => unchecked(docs, "unparsable"),
            _ if disabled => unchecked("none", "updates_disabled"),
            _ => None,
        };
    };
    let (Some(installed), Some(newest)) = (installed, canonical(latest)) else {
        return unchecked(docs, "unparsable");
    };
    if newest <= installed {
        return row("current", source, json!({ "latest": latest, "hint": "none", "checkedAt": checked_at }));
    }
    let mut gated = false;
    if let Some(dialect) = crate::runtimes::acp::dialect_of(cli.runtime) {
        gated = true;
        let held = if cli.runtime == RuntimeId::Agy && Some(newest) < canonical(AGY_MINIMUM_VERSION) {
            Some("below_minimum")
        } else {
            crate::runtimes::acp::quarantined(dialect, data_dir, latest).map(|_: RuntimeBuildState| "quarantined")
        };
        if let Some(reason) = held {
            let fields = json!({ "latest": latest, "hint": docs, "reason": reason, "checkedAt": checked_at });
            return row("held", source, fields);
        }
    }
    let mut newer = json!({ "latest": latest, "offer": latest, "hint": "command", "checkedAt": checked_at });
    // A cask always installs the newest version, so a gated one can't be asked for by command.
    let blocked = if disabled {
        Some(("none", "updates_disabled"))
    } else {
        command_block(cli, route, host)
            .or((gated && matches!(route.artifact, Artifact::Cask(_))).then_some("unpinnable_gated"))
            .map(|reason| ("docs", reason))
    };
    if let Some((hint, reason)) = blocked {
        newer["hint"] = json!(hint);
        newer["reason"] = json!(reason);
    }
    row("newer", source, newer)
}

// ── the lookups ─────────────────────────────────────────────────────────────

/// What survives a restart: the versions found, and enough to never ask too often.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Saved {
    /// By artifact ID and channel.
    latest: BTreeMap<String, Latest>,
    requested: BTreeMap<String, i64>,
    budget: Vec<i64>,
}

pub(crate) struct RuntimeUpdates {
    data_dir: PathBuf,
    saved: Mutex<Saved>,
    /// The first request for an artifact waits a few minutes, by when it was first wanted.
    first: Mutex<HashMap<String, i64>>,
}

struct Lookup {
    artifact: Artifact,
    channels: BTreeSet<&'static str>,
}

fn key(artifact: &Artifact, channel: &str) -> String {
    format!("{} {channel}", artifact.id())
}

impl RuntimeUpdates {
    pub(crate) fn open(data_dir: &Path) -> Self {
        let saved = std::fs::read(data_dir.join(FILE)).ok().and_then(|raw| serde_json::from_slice(&raw).ok());
        Self { data_dir: data_dir.to_path_buf(), saved: Mutex::new(saved.unwrap_or_default()), first: Default::default() }
    }

    /// The `update` object of each runtime row.
    pub(crate) fn publication(&self, runtimes: &[DiscoveredRuntime], projects: Vec<PathBuf>, now: i64) -> HashMap<RuntimeId, Value> {
        self.published(runtimes, &Host::current(projects), now)
    }

    fn published(&self, runtimes: &[DiscoveredRuntime], host: &Host, now: i64) -> HashMap<RuntimeId, Value> {
        let saved = self.saved.lock().unwrap();
        installed(runtimes)
            .filter_map(|cli| {
                let install = classify(&cli, host);
                let cached = match &install {
                    Install::Route(route) => saved.latest.get(&key(&route.artifact, route.channel)),
                    _ => None,
                };
                Some((cli.runtime, status(&cli, host, &install, cached, &self.data_dir, now)?))
            })
            .collect()
    }

    /// Asks the registries whatever is due. Returns whether a result changed.
    pub(crate) async fn check(&self, runtimes: &[DiscoveredRuntime], projects: Vec<PathBuf>) -> bool {
        let host = Host::current(projects);
        let mut wanted: BTreeMap<String, Lookup> = BTreeMap::new();
        for cli in installed(runtimes) {
            if let Install::Route(route) = classify(&cli, &host) {
                if eligible(&route, &host) {
                    let lookup = wanted.entry(route.artifact.id())
                        .or_insert(Lookup { artifact: route.artifact, channels: BTreeSet::new() });
                    lookup.channels.insert(route.channel);
                }
            }
        }
        let mut changed = false;
        for (id, lookup) in wanted {
            if !self.claim(&id, &lookup, now_ms()) {
                continue;
            }
            let (name, path) = lookup.artifact.url();
            let reply = public_get(name, &path).await;
            let status = match &reply {
                Ok((status, _)) => status.to_string(),
                Err(error) => format!("{error:?}"),
            };
            tracing::info!(source = lookup.artifact.source(), status = %status, "runtime update check");
            let body = reply.ok().filter(|(status, _)| *status == 200)
                .and_then(|(_, body)| serde_json::from_slice(&body).ok());
            self.settle(&lookup, body.as_ref(), now_ms());
            changed = true;
        }
        changed
    }

    /// The person turned checks off: no version is kept.
    pub(crate) fn purge(&self) {
        self.first.lock().unwrap().clear();
        let mut saved = self.saved.lock().unwrap();
        if !saved.latest.is_empty() {
            saved.latest.clear();
            self.save(&saved);
        }
    }

    fn claim(&self, id: &str, lookup: &Lookup, now: i64) -> bool {
        let first = *self.first.lock().unwrap().entry(id.to_owned())
            .or_insert_with(|| now + rand::thread_rng().gen_range(2 * 60_000..10 * 60_000));
        let mut saved = self.saved.lock().unwrap();
        let next = lookup.channels.iter()
            .filter_map(|channel| saved.latest.get(&key(&lookup.artifact, channel)))
            .map(|latest| latest.next_at)
            .max();
        // An unanswered request, such as one cut off by a restart, still counts.
        let asked = saved.requested.get(id).copied();
        let due = match (next, asked) {
            (Some(next), Some(asked)) if next > asked => next,
            (_, asked) => asked.map_or(0, |at| at + SPACING),
        };
        saved.budget.retain(|at| now - at < HOUR);
        if now < first.max(due) || saved.budget.len() >= MAX_PER_HOUR {
            return false;
        }
        saved.budget.push(now);
        saved.requested.insert(id.to_owned(), now);
        self.save(&saved);
        true
    }

    fn settle(&self, lookup: &Lookup, body: Option<&Value>, now: i64) {
        let mut saved = self.saved.lock().unwrap();
        for channel in &lookup.channels {
            let entry = saved.latest.entry(key(&lookup.artifact, channel)).or_default();
            match body.and_then(|body| lookup.artifact.read(channel, body)) {
                Some(version) => {
                    entry.latest = Some(version);
                    entry.ok_at = Some(now);
                    entry.failures = 0;
                }
                None => entry.failures = entry.failures.saturating_add(1),
            }
            entry.next_at = if body.is_some() {
                now + SPACING + rand::thread_rng().gen_range(0..HOUR)
            } else {
                now + MAX_BACKOFF.min(HOUR << (entry.failures - 1).min(5))
            };
        }
        self.save(&saved);
    }

    fn save(&self, saved: &Saved) {
        if crate::prs::persist_private_json(&self.data_dir.join(FILE), saved).is_err() {
            tracing::warn!("runtime update checks could not be saved");
        }
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn installed(runtimes: &[DiscoveredRuntime]) -> impl Iterator<Item = Cli<'_>> {
    runtimes.iter().filter(|rt| rt.installed).filter_map(|rt| {
        let path = rt.binary_path.as_deref()?;
        let real = path.canonicalize().ok()?;
        Some(Cli { runtime: rt.id, path, real, version: rt.summary.version.as_deref() })
    })
}

/// Adds the hints to the runtime rows of an inventory.
pub(crate) fn attach(rows: &mut [Value], updates: &HashMap<RuntimeId, Value>) {
    for row in rows.iter_mut().filter_map(Value::as_object_mut) {
        attach_row(row, updates);
    }
}

fn attach_row(row: &mut Map<String, Value>, updates: &HashMap<RuntimeId, Value>) {
    let update = updates.iter().find(|(id, _)| row.get("id") == Some(&json!(id)));
    if let Some((_, update)) = update {
        row.insert("update".into(), update.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{LoginState, RuntimeSummary};
    use std::os::unix::fs::symlink;

    struct Machine {
        dir: tempfile::TempDir,
        host: Host,
    }

    impl Machine {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            // SAFETY: `geteuid` has no preconditions.
            let uid = unsafe { libc::geteuid() };
            let host = Host {
                home: root.join("home"),
                env: HashMap::new(),
                path: vec![root.join("node/bin"), root.join("brew/bin")],
                brew_prefixes: vec![root.join("brew")],
                projects: vec![root.join("project")],
                uid,
                trusted_root: root,
            };
            Self { dir, host }
        }

        fn root(&self) -> PathBuf {
            self.host.trusted_root.clone()
        }

        fn file(&self, path: &str, text: &str) -> PathBuf {
            let file = self.root().join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            crate::test_program::write(&file, text).unwrap();
            file
        }

        fn link(&self, target: &str, link: &str) -> PathBuf {
            let link = self.root().join(link);
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            symlink(self.root().join(target), &link).unwrap();
            link
        }

        /// Codex installed with `npm install -g`.
        fn npm_codex(&self) -> DiscoveredRuntime {
            self.npm_cli(RuntimeId::Codex, "@openai/codex", "0.170.0")
        }

        fn npm_cli(&self, id: RuntimeId, package: &str, version: &str) -> DiscoveredRuntime {
            self.file("node/bin/node", "");
            self.file("node/lib/node_modules/npm/bin/npm-cli.js", "");
            self.link("node/lib/node_modules/npm/bin/npm-cli.js", "node/bin/npm");
            let root = format!("node/lib/node_modules/{package}");
            self.file(&format!("{root}/package.json"), &json!({ "name": package, "version": version }).to_string());
            self.file(&format!("{root}/bin/cli.js"), "");
            row(id, version, self.link(&format!("{root}/bin/cli.js"), &format!("node/bin/{}", id.binary_name())))
        }
    }

    fn row(id: RuntimeId, version: &str, path: PathBuf) -> DiscoveredRuntime {
        DiscoveredRuntime {
            id,
            display_name: id.display_name().into(),
            installed: true,
            binary_path: Some(path),
            summary: RuntimeSummary {
                id,
                version: Some(version.into()),
                login: LoginState::Unknown,
                api_key_auth: None,
                login_probe_failed: None,
                account_count: None,
                healthy: Some(true),
                limits: Vec::new(),
                quota_groups: None,
                models: None,
                build_state: None,
                relays_questions: None,
            },
        }
    }

    fn npm(name: &'static str) -> Lookup {
        Lookup { artifact: Artifact::Npm(name), channels: BTreeSet::from(["latest"]) }
    }

    #[test]
    fn a_newer_codex_is_offered_with_a_command_only_for_the_copy_bosun_runs() {
        let mut m = Machine::new();
        let codex = [m.npm_codex()];
        let updates = RuntimeUpdates::open(m.dir.path());
        assert!(updates.published(&codex, &m.host, 1_000).is_empty(), "nothing was asked yet");

        updates.settle(&npm("@openai/codex"), Some(&json!({ "latest": "0.172.0" })), 1_000);
        let show = |m: &Machine, now| updates.published(&codex, &m.host, now)[&RuntimeId::Codex].clone();
        assert_eq!(show(&m, 1_000), json!({
            "v": 1, "kind": "npm_global", "source": "npm", "channel": "latest", "status": "newer",
            "latest": "0.172.0", "offer": "0.172.0", "hint": "command", "checkedAt": 1_000,
        }));
        assert_eq!(show(&m, 1_001 + TTL)["reason"], "check_failed", "an old answer is no answer");

        m.host.path.push(m.root().join("other"));
        m.file("other/codex", "");
        assert_eq!(show(&m, 1_000)["reason"], "ambiguous_copy");
        m.host.path.pop();

        // Another registry may hold another package.
        m.file("home/.npmrc", "registry=https://example.com");
        assert_eq!(show(&m, 1_000)["reason"], "unknown_source");

        updates.purge();
        assert!(RuntimeUpdates::open(m.dir.path()).saved.lock().unwrap().latest.is_empty());
    }

    #[test]
    fn a_version_that_was_stopped_here_is_not_offered() {
        let m = Machine::new();
        let grok = [m.npm_cli(RuntimeId::Grok, "@xai-official/grok", "1.0.122")];
        let updates = RuntimeUpdates::open(m.dir.path());
        updates.settle(&npm("@xai-official/grok"), Some(&json!({ "latest": "1.0.123" })), 5);
        let show = || updates.published(&grok, &m.host, 5)[&RuntimeId::Grok].clone();
        assert_eq!((&show()["offer"], &show()["hint"]), (&json!("1.0.123"), &json!("command")));
        // A record that can't be read may be about any version.
        std::fs::write(m.dir.path().join("grok-quarantine.json"), "?").unwrap();
        assert_eq!((&show()["status"], &show()["reason"], &show()["hint"]), (&json!("held"), &json!("quarantined"), &json!("docs")));
        assert!(show().get("offer").is_none());
    }

    #[test]
    fn casks_projects_and_managed_node_are_told_apart() {
        let m = Machine::new();
        let brew = m.file("brew/Caskroom/codex/0.170.0/codex", "");
        m.file("brew/bin/brew", "");
        m.file("brew/Caskroom/codex/.metadata/INSTALL_RECEIPT.json", r#"{"source":{"tap":"homebrew/cask"}}"#);
        let updates = RuntimeUpdates::open(m.dir.path());
        let cask = Lookup { artifact: Artifact::Cask("codex"), channels: BTreeSet::from(["latest"]) };
        updates.settle(&cask, Some(&json!({ "token": "codex", "version": "0.170.0" })), 5);
        let show = |path| updates.published(&[row(RuntimeId::Codex, "0.170.0", path)], &m.host, 5)[&RuntimeId::Codex].clone();
        let current = show(brew);
        assert_eq!((&current["kind"], &current["status"]), (&json!("homebrew"), &json!("current")));

        assert_eq!(show(m.file("project/bin/codex", ""))["reason"], "ambiguous_copy");
        assert_eq!(show(m.file("x/node_modules/.bin/codex", ""))["reason"], "ambiguous_copy");
        assert_eq!(show(m.file("Codex.app/Contents/codex", ""))["hint"], "app");
        assert_eq!(show(m.file("somewhere/codex", ""))["reason"], "no_source");
        let managed = "nvm/versions/node/v22/lib/node_modules/@openai/codex";
        m.file(&format!("{managed}/package.json"), r#"{"name":"@openai/codex","version":"0.170.0"}"#);
        assert_eq!(show(m.file(&format!("{managed}/bin/codex.js"), ""))["reason"], "version_managed");
    }

    #[test]
    fn requests_are_spaced_and_failures_back_off() {
        let dir = tempfile::tempdir().unwrap();
        let updates = RuntimeUpdates::open(dir.path());
        let codex = npm("@openai/codex");
        let id = codex.artifact.id();
        assert!(!updates.claim(&id, &codex, 0), "the first one waits");
        assert!(updates.claim(&id, &codex, 10 * 60_000));
        // Not answered, then restarted.
        let updates = RuntimeUpdates::open(dir.path());
        updates.claim(&id, &codex, 0);
        assert!(!updates.claim(&id, &codex, 11 * 60_000));
        assert!(updates.claim(&id, &codex, 10 * 60_000 + SPACING));

        updates.settle(&codex, None, 10 * 60_000 + SPACING);
        let next = |updates: &RuntimeUpdates| updates.saved.lock().unwrap().latest[&key(&codex.artifact, "latest")].next_at;
        assert_eq!(next(&updates), 10 * 60_000 + SPACING + HOUR);
        updates.settle(&codex, None, 0);
        assert_eq!(next(&updates), 2 * HOUR);
        updates.settle(&codex, Some(&json!({ "latest": "1.2.3-beta" })), 0);
        assert_eq!(updates.saved.lock().unwrap().latest[&key(&codex.artifact, "latest")].latest, None);
    }
}
