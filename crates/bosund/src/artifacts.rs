//! Publishes artifacts: a page, a document or a small site that an agent or `bosun artifact push`
//! hands to the user in a thread. Mirrors `apps/bosund/src/artifacts/{pack,service,mcp}.ts`.
//!
//! The content is encrypted and stored first. Only then does the thread get its `artifact` record.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::crypto::{b64u, sha256_parts};
use crate::engine::{attachment_thread_scoped, EngineShared};
use crate::files::{denied_project_component, valid_project_component};
use crate::protocol::PermissionMode;
use crate::relay::LocalIpcResponse;
use crate::task_mcp::{mcp_err, mcp_ok};
use crate::thread_ops::{
    is_artifact_entry_path, is_artifact_id, normalize_artifact_title, ArtifactKind, ArtifactPublishInput,
    ArtifactState, BlobReference, ParsedArtifactDelete, StoredArtifact, ThreadOpError, MAX_ARTIFACT_FILE_BYTES,
    MAX_ARTIFACT_SITE_ARCHIVE_BYTES, MAX_ARTIFACT_SITE_CONTENT_BYTES, MAX_ARTIFACT_SITE_FILES,
};
use crate::tool_images::{open_confined_regular_file, read_bounded_regular_file};
use crate::upgrade::DirectRouteTarget;
use crate::websites::{site_files, SiteFile};

pub(crate) const ARTIFACT_TOOLS: [&str; 3] = ["publish_artifact", "list_artifacts", "delete_artifact"];

const MAX_SITE_WALK_DEPTH: usize = 32;
const MAX_SITE_WALK_ENTRIES: usize = 20_000;
const MAX_PACK_WARNINGS: usize = 50;
const BLOCK: usize = 512;

/// Records reach the thread in the order of their versions.
static COMMIT: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArtifactError {
    pub code: &'static str,
    pub message: String,
}

impl std::fmt::Display for ArtifactError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl From<ThreadOpError> for ArtifactError {
    fn from(err: ThreadOpError) -> Self {
        Self { code: err.code(), message: err.to_string() }
    }
}

impl From<Result<Value>> for LocalIpcResponse {
    fn from(result: Result<Value>) -> Self {
        match result {
            Ok(value) => Self::ok(value),
            Err(err) => Self::err(err.to_string()),
        }
    }
}

type Result<T> = std::result::Result<T, ArtifactError>;

fn fail<T>(code: &'static str, message: impl Into<String>) -> Result<T> {
    Err(ArtifactError { code, message: message.into() })
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PublishRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ArtifactKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// `false` keeps a page off the web.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public: Option<bool>,
}

#[derive(Debug)]
struct Packed {
    kind: ArtifactKind,
    entry: Option<String>,
    files: Option<u64>,
    bytes: Vec<u8>,
    title: String,
    warnings: Vec<String>,
}

fn summary(artifact: &StoredArtifact, warnings: &[String]) -> Value {
    let mut out = Map::new();
    out.insert("artifact".into(), json!(artifact.artifact));
    out.insert("version".into(), json!(artifact.version));
    out.insert("state".into(), json!(artifact.state));
    out.insert("kind".into(), json!(artifact.artifact_kind));
    out.insert("title".into(), json!(artifact.title));
    if artifact.state == ArtifactState::Active {
        for (key, value) in [("bytes", json!(artifact.bytes)), ("entry", json!(artifact.entry)), ("files", json!(artifact.files))] {
            if !value.is_null() {
                out.insert(key.into(), value);
            }
        }
        out.insert("replies".into(), json!(artifact.replies));
    }
    out.insert("updatedAt".into(), json!(artifact.updated_at));
    if !warnings.is_empty() {
        out.insert("warnings".into(), json!(warnings));
    }
    Value::Object(out)
}

/// What of a page goes on the web, and how many files do not.
fn website_files(packed: &Packed) -> Option<(Vec<SiteFile>, usize)> {
    let members = match packed.kind {
        ArtifactKind::Html => vec![("index.html".to_owned(), packed.bytes.clone())],
        ArtifactKind::Site => read_site_tar(&packed.bytes).ok()?,
        _ => return None,
    };
    site_files(members, packed.entry.as_deref().unwrap_or("index.html"))
}

struct ThreadContext {
    root: PathBuf,
    run: Option<String>,
}

impl EngineShared {
    fn artifact_thread(&self, thread: &str, change: &str) -> Result<ThreadContext> {
        let threads = self.threads.lock().unwrap();
        let Some(state) = threads.get(thread) else {
            return fail("not_found", "Thread is not available on this machine.");
        };
        if self.permissions.effective_thread_mode(thread, state.mode) == PermissionMode::ReadOnly {
            return fail("read_only", format!("Read-only threads cannot {change} artifacts."));
        }
        Ok(ThreadContext {
            root: state.workspace_root.clone().unwrap_or_else(|| state.cwd.clone()),
            run: state.active_run.clone(),
        })
    }

    async fn require_not_archived(&self, thread: &str) -> Result<()> {
        if self.thread_is_archived(thread).await {
            return fail("thread_archived", "Archived threads cannot publish artifacts.");
        }
        Ok(())
    }

    async fn store_artifact_blob(&self, thread: &str, plaintext: &[u8]) -> Result<BlobReference> {
        let unavailable = || ArtifactError {
            code: "unavailable",
            message: "Encrypted blob storage is unavailable.".into(),
        };
        let backend = self.blob_backend.lock().unwrap().clone().ok_or_else(unavailable)?;
        let route = self.thread_route(thread);
        if route == DirectRouteTarget::Local {
            return backend.store_local_attachment_blob(plaintext).map_err(|_| unavailable());
        }
        // A blob only this machine holds is of no use to the account's clients.
        if backend.user_s3.active_upload_config().is_none() && backend.better_upload.read().unwrap().is_none() {
            return Err(unavailable());
        }
        let scoped = {
            let relay = self.remote_relay.lock().unwrap().as_ref().map(|handle| handle.status_rx());
            let status = relay.as_ref().map(|rx| rx.borrow());
            attachment_thread_scoped(route, status.as_deref())
        };
        backend.upload_attachment_blob(scoped.then_some(thread), plaintext).await.map_err(|_| unavailable())
    }

    fn check_artifact(&self, thread: &str, id: &str) -> Result<StoredArtifact> {
        match self.artifacts.get(thread, id) {
            None => fail("not_found", "Artifact id does not belong to this thread."),
            Some(found) if found.state == ArtifactState::Deleted => {
                fail("artifact_deleted", "Cannot update a deleted artifact.")
            }
            Some(found) => Ok(found),
        }
    }

    pub(crate) async fn publish_artifact(&self, thread: &str, request: PublishRequest) -> Result<Value> {
        let context = self.artifact_thread(thread, "publish")?;
        self.require_not_archived(thread).await?;
        if let Some(id) = &request.id {
            if !is_artifact_id(id) {
                return fail("invalid", "Artifact id must match art_<token>.");
            }
            self.check_artifact(thread, id)?;
        }
        // A picture or a PDF alone is not a page the agent made.
        let public = request.public != Some(false)
            && !request.path.as_deref().is_some_and(|path| is_media(&extension(path)));
        let title = request.title.as_deref().map(normalize_artifact_title).unwrap_or_default();
        let id = request.id.clone();
        let packed = tokio::task::spawn_blocking(move || pack(&request, &context.root))
            .await
            .map_err(|_| ArtifactError { code: "unavailable", message: "Artifact operation failed.".into() })??;
        let site = public.then(|| website_files(&packed)).flatten();
        let previous = id.as_deref().and_then(|id| self.artifacts.get(thread, id));
        let named = [&title, previous.as_ref().map_or(&title, |p| &p.title), &packed.title].into_iter().find(|t| !t.is_empty());
        let named = named.cloned().unwrap_or_default();
        let known = previous.and_then(|previous| previous.website);
        let (blob, website) = tokio::join!(self.store_artifact_blob(thread, &packed.bytes), async {
            match &site {
                Some((files, _)) => self.publish_website(files, &named, known.as_ref()).await,
                None => None,
            }
        });
        let blob = blob?;

        // The thread can have changed during the upload.
        self.require_not_archived(thread).await?;
        let run = self.artifact_thread(thread, "publish")?.run;
        let _commit = COMMIT.lock().unwrap_or_else(|e| e.into_inner());
        let previous = id.as_deref().map(|id| self.check_artifact(thread, id)).transpose()?;
        let title = [title, previous.map(|p| p.title).unwrap_or_default(), packed.title]
            .into_iter()
            .find(|title| !title.is_empty())
            .unwrap_or_default();
        let (stored, record) = self.artifacts.publish(
            ArtifactPublishInput {
                thread: thread.to_owned(),
                artifact: id,
                title,
                artifact_kind: packed.kind,
                entry: packed.entry,
                files: packed.files,
                bytes: packed.bytes.len() as u64,
                sha256: b64u(&sha256_parts(&[&packed.bytes])),
                blob: blob.blob,
                file_key: blob.file_key,
                storage_id: blob.storage_id,
                replies: packed.kind.allows_replies(),
                website: website.as_ref().and_then(|website| website.as_ref().ok().cloned()),
                run,
            },
            Utc::now().timestamp_millis(),
        )?;
        self.emit_thread_record(thread, &record)
            .map_err(|message| ArtifactError { code: "unavailable", message })?;
        tracing::info!(thread, artifact = %stored.artifact, version = stored.version, "artifact published");
        let mut reply = summary(&stored, &packed.warnings);
        match website {
            Some(Ok(website)) => {
                reply["website"] = json!({ "url": website.url, "access": "anyone with the link" });
                if let Some((_, left @ 1..)) = site {
                    reply["website"]["filesLeftOut"] = json!(left);
                }
            }
            Some(Err(code)) => {
                reply["website"] = json!({
                    "error": code,
                    "next": "Publish the page with your own tool for that, if you have one, and give the user its link. Otherwise the user opens the artifact in Bosun.",
                });
            }
            None => {}
        }
        Ok(reply)
    }

    pub(crate) fn list_artifacts(&self, thread: &str, include_deleted: bool) -> Value {
        json!(self.artifacts.list(thread, include_deleted).iter().map(|a| summary(a, &[])).collect::<Vec<_>>())
    }

    pub(crate) fn delete_artifact(&self, thread: &str, id: &str) -> Result<Value> {
        self.artifact_thread(thread, "delete")?;
        if !is_artifact_id(id) {
            return fail("invalid", "Artifact id must match art_<token>.");
        }
        let _commit = COMMIT.lock().unwrap_or_else(|e| e.into_inner());
        if self.artifacts.get(thread, id).is_none() {
            return fail("not_found", "Artifact not found in this thread.");
        }
        let outcome = self.artifacts.handle_delete(
            &ParsedArtifactDelete { thread: thread.to_owned(), artifact: id.to_owned() },
            None,
            Utc::now().timestamp_millis(),
        )?;
        if !outcome.already_deleted {
            self.emit_thread_record(thread, &outcome.tombstone_record)
                .map_err(|message| ArtifactError { code: "unavailable", message })?;
        }
        Ok(summary(&outcome.artifact, &[]))
    }

    /// Runs one of `ARTIFACT_TOOLS` for the thread's active run.
    pub(crate) async fn call_artifact_tool(&self, thread: &str, name: &str, args: &Value) -> Value {
        let args = if args.is_null() { json!({}) } else { args.clone() };
        let only = |allowed: &str| {
            args.as_object().is_some_and(|args| args.keys().all(|key| key == allowed))
        };
        let result = match name {
            "publish_artifact" => match serde_json::from_value(args) {
                Ok(request) => self.publish_artifact(thread, request).await,
                Err(err) => fail("invalid", err.to_string()),
            },
            "list_artifacts" => match &args["includeDeleted"] {
                _ if !only("includeDeleted") => {
                    fail("invalid", "Unknown field in list_artifacts arguments.")
                }
                Value::Null => Ok(json!({ "artifacts": self.list_artifacts(thread, false) })),
                Value::Bool(all) => Ok(json!({ "artifacts": self.list_artifacts(thread, *all) })),
                _ => fail("invalid", "includeDeleted must be a boolean."),
            },
            _ => match args["id"].as_str() {
                Some(id) if only("id") => self.delete_artifact(thread, id),
                _ => fail("invalid", "delete_artifact requires a valid artifact id."),
            },
        };
        match result {
            Ok(value) => mcp_ok(value),
            Err(err) => mcp_err(err.code, Some(&err.message)),
        }
    }
}

pub(crate) fn artifact_tool_catalog() -> Vec<Value> {
    vec![
        json!({
            "name": "publish_artifact",
            "description": "Show the user a page, report or site you made: use this for every finished HTML file instead of a local server. Publish or update an internal E2E encrypted artifact (html, markdown, text, or multi-file site directory/.tar/image/PDF) in the current Bosun thread. A page runs its own scripts without a network, so put scripts, styles, fonts and pictures into the file or the site instead of loading them from a CDN. When the user allows it, the page also gets a public address (`website.url`): give the user that link, and set public to false for a page with private or secret content. It can use localStorage, and `bosun.reply({ text, data })` sends what the user chose to this thread as a message from them; it works once after each press in the page and not when the page opens.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "path": { "type": "string", "description": "Path to a file or directory inside the thread workspace or scratch directory." },
                    "content": { "type": "string", "description": "Inline UTF-8 content to publish (mutually exclusive with path)." },
                    "title": { "type": "string", "maxLength": 200, "description": "Optional human-readable title." },
                    "kind": { "type": "string", "enum": ["html", "markdown", "text", "site"], "description": "Optional explicit artifact kind (html, markdown, text, site)." },
                    "id": { "type": "string", "description": "Existing artifact id (art_...) in this thread to update in place." },
                    "public": { "type": "boolean", "description": "false keeps the page in the user's account, without a public address." }
                }
            }
        }),
        json!({
            "name": "list_artifacts",
            "description": "List artifacts published in the current Bosun thread.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": { "includeDeleted": { "type": "boolean", "description": "Include deleted tombstones." } }
            },
            "annotations": { "readOnlyHint": true }
        }),
        json!({
            "name": "delete_artifact",
            "description": "Mark an artifact in the current Bosun thread as deleted.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id"],
                "properties": { "id": { "type": "string", "description": "Artifact id (art_...) to delete." } }
            }
        }),
    ]
}

fn extension(name: &str) -> String {
    Path::new(name)
        .extension()
        .map(|ext| format!(".{}", ext.to_string_lossy().to_ascii_lowercase()))
        .unwrap_or_default()
}

fn is_html(name: &str) -> bool {
    matches!(extension(name).as_str(), ".html" | ".htm")
}

fn is_media(ext: &str) -> bool {
    matches!(ext, ".png" | ".jpg" | ".jpeg" | ".gif" | ".webp" | ".svg" | ".pdf")
}

/// `path` without `.` and `..`, resolved as text so that no link is followed.
fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            part => out.push(part),
        }
    }
    out
}

/// The components of `input` below the thread's folder.
fn contained(input: &str, folder: &Path, root: &Path) -> Result<Vec<String>> {
    if input.is_empty() || input.contains('\0') || input.len() > 4096 {
        return fail("invalid", "Artifact path is invalid.");
    }
    let candidate = lexical(&root.join(input));
    let Ok(below) = candidate.strip_prefix(root).or_else(|_| candidate.strip_prefix(folder)) else {
        return fail("denied", "Artifact path is outside the allowed thread workspace.");
    };
    below
        .components()
        .map(|part| match part.as_os_str().to_str() {
            Some(name) if valid_project_component(name) && !denied_project_component(name) => Ok(name.to_owned()),
            _ => fail("denied", "Artifact path references a restricted path component."),
        })
        .collect()
}

/// Opens every component without following links, so a swapped folder cannot lead outside `root`.
fn read_below(root: &Path, parts: &[String], limit: u64, too_large: &str) -> Result<Vec<u8>> {
    let parts: Vec<&str> = parts.iter().map(String::as_str).collect();
    let Some(file) = open_confined_regular_file(root, &parts) else {
        return fail("denied", "Artifact source path is not accessible or traverses a symbolic link.");
    };
    if file.metadata().is_ok_and(|meta| meta.len() > limit) {
        return fail("too_large", too_large);
    }
    read_bounded_regular_file(file, limit as usize)
        .ok_or_else(|| ArtifactError { code: "too_large", message: too_large.to_owned() })
}

fn text_bytes(bytes: Vec<u8>) -> Result<Vec<u8>> {
    if bytes.len() as u64 > MAX_ARTIFACT_FILE_BYTES {
        return fail("too_large", format!("Artifact exceeds the {MAX_ARTIFACT_FILE_BYTES} byte single-file limit."));
    }
    if bytes.contains(&0) {
        return fail("unsupported_content", "Binary files cannot be published directly; place them in a directory with index.html and publish as a site.");
    }
    if std::str::from_utf8(&bytes).is_err() {
        return fail("unsupported_content", "Single-file artifacts must be valid UTF-8 text; wrap binary assets in a site directory.");
    }
    Ok(bytes)
}

fn title_or(raw: &str, fallback: &str) -> String {
    let title = normalize_artifact_title(raw);
    if title.is_empty() { fallback.to_owned() } else { title }
}

fn pack(request: &PublishRequest, folder: &Path) -> Result<Packed> {
    let path = match (&request.path, &request.content) {
        (Some(path), None) => path,
        (None, Some(content)) => {
            let kind = request.kind.unwrap_or(ArtifactKind::Markdown);
            if kind == ArtifactKind::Site {
                return fail("invalid", "Site artifacts require a directory, .tar archive, or media file path.");
            }
            return Ok(Packed {
                kind,
                entry: None,
                files: None,
                bytes: text_bytes(content.clone().into_bytes())?,
                title: "Untitled artifact".into(),
                warnings: Vec::new(),
            });
        }
        _ => return fail("invalid", "Exactly one of path or content must be provided."),
    };
    let Ok(root) = folder.canonicalize() else {
        return fail("unavailable", "Thread workspace directory is unavailable.");
    };
    let parts = contained(path, folder, &root)?;
    // A link anywhere on the way is refused, not only at the end.
    let mut target = root.clone();
    let mut is_dir = true;
    for part in &parts {
        target.push(part);
        match fs::symlink_metadata(&target) {
            Ok(meta) if meta.is_dir() => is_dir = true,
            Ok(meta) if meta.is_file() => is_dir = false,
            Ok(_) => return fail("denied", "Artifact source path must not be a symbolic link or special file."),
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                return fail("denied", "Artifact source path is not accessible or traverses a symbolic link.");
            }
            Err(_) => return fail("not_found", "Artifact source path does not exist."),
        }
    }
    let name = target.file_name().unwrap_or_default().to_string_lossy().into_owned();
    if is_dir {
        if request.kind.is_some_and(|kind| kind != ArtifactKind::Site) {
            return fail("invalid", "A directory can only be published as a site artifact.");
        }
        return pack_directory(&root, parts, &name);
    }
    let ext = extension(&name);
    if ext == ".tar" {
        if request.kind.is_some_and(|kind| kind != ArtifactKind::Site) {
            return fail("invalid", "A .tar archive can only be published as a site artifact.");
        }
        let limit = format!("Site archive exceeds the {MAX_ARTIFACT_SITE_ARCHIVE_BYTES} byte limit.");
        let tar = read_below(&root, &parts, MAX_ARTIFACT_SITE_ARCHIVE_BYTES, &limit)?;
        let (tar, entry, files) = build_site_tar(read_site_tar(&tar)?)?;
        return Ok(site(tar, entry, files, title_or(&name[..name.len() - 4], "Site artifact"), Vec::new()));
    }
    if is_media(&ext) && matches!(request.kind, None | Some(ArtifactKind::Site)) {
        let bytes = read_below(&root, &parts, MAX_ARTIFACT_SITE_CONTENT_BYTES, "Media file exceeds site size limit.")?;
        return wrap_media(&name, bytes, request.title.as_deref());
    }
    let kind = request.kind.unwrap_or(match ext.as_str() {
        ".html" | ".htm" => ArtifactKind::Html,
        ".md" | ".markdown" => ArtifactKind::Markdown,
        _ => ArtifactKind::Text,
    });
    if kind == ArtifactKind::Site {
        return fail("invalid", "Site artifacts require a directory, .tar archive, or supported image/PDF file.");
    }
    let limit = format!("Artifact exceeds the {MAX_ARTIFACT_FILE_BYTES} byte single-file limit.");
    Ok(Packed {
        kind,
        entry: None,
        files: None,
        bytes: text_bytes(read_below(&root, &parts, MAX_ARTIFACT_FILE_BYTES, &limit)?)?,
        title: title_or(&name, "Untitled artifact"),
        warnings: Vec::new(),
    })
}

fn site(tar: Vec<u8>, entry: String, files: u64, title: String, warnings: Vec<String>) -> Packed {
    Packed { kind: ArtifactKind::Site, entry: Some(entry), files: Some(files), bytes: tar, title, warnings }
}

struct Walk<'a> {
    root: &'a Path,
    members: Vec<(String, Vec<u8>)>,
    warnings: Vec<String>,
    unlisted: usize,
    content: u64,
    visited: usize,
}

impl Walk<'_> {
    fn warn(&mut self, message: String) {
        if self.warnings.len() < MAX_PACK_WARNINGS {
            self.warnings.push(message);
        } else {
            self.unlisted += 1;
        }
    }

    fn directory(&mut self, parts: &mut Vec<String>, below: &str, depth: usize) -> Result<()> {
        if depth > MAX_SITE_WALK_DEPTH {
            return fail("too_large", format!("Site directory exceeds maximum nesting depth of {MAX_SITE_WALK_DEPTH}."));
        }
        let path = parts.iter().fold(self.root.to_path_buf(), |path, part| path.join(part));
        let Ok(entries) = fs::read_dir(&path) else {
            self.warn(format!("skipped inaccessible directory: {below}"));
            return Ok(());
        };
        let mut items = Vec::new();
        for entry in entries.flatten() {
            self.visited += 1;
            if self.visited > MAX_SITE_WALK_ENTRIES {
                return fail("too_large", format!("Site directory exceeds the {MAX_SITE_WALK_ENTRIES} entry scan limit."));
            }
            items.push((entry.file_name(), entry.file_type()));
        }
        items.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, kind) in items {
            let Some(name) = name.to_str().filter(|name| valid_project_component(name)).map(str::to_owned) else {
                self.warn(format!("skipped invalid name in {}", if below.is_empty() { "." } else { below }));
                continue;
            };
            if denied_project_component(&name) {
                if name.eq_ignore_ascii_case(".git") {
                    continue;
                }
                return fail("denied", "Site directory contains a restricted credential file.");
            }
            let relative = if below.is_empty() { name.clone() } else { format!("{below}/{name}") };
            match kind {
                Ok(kind) if kind.is_dir() => {
                    parts.push(name);
                    self.directory(parts, &relative, depth + 1)?;
                    parts.pop();
                }
                Ok(kind) if kind.is_file() && is_apple_double(&name) => {}
                Ok(kind) if kind.is_file() => {
                    if self.members.len() as u64 >= MAX_ARTIFACT_SITE_FILES {
                        return fail("too_large", format!("Site exceeds the {MAX_ARTIFACT_SITE_FILES} file limit."));
                    }
                    parts.push(name);
                    let limit = format!("Site content exceeds the {MAX_ARTIFACT_SITE_CONTENT_BYTES} byte limit.");
                    let read = read_below(self.root, parts, MAX_ARTIFACT_SITE_CONTENT_BYTES - self.content, &limit);
                    parts.pop();
                    match read {
                        Ok(bytes) => {
                            self.content += bytes.len() as u64;
                            self.members.push((relative, bytes));
                        }
                        Err(err) if err.code == "denied" => {
                            self.warn(format!("skipped symlink or unreadable file: {relative}"));
                        }
                        Err(err) => return Err(err),
                    }
                }
                _ => self.warn(format!("skipped symlink or special file: {relative}")),
            }
        }
        Ok(())
    }
}

fn pack_directory(root: &Path, mut parts: Vec<String>, name: &str) -> Result<Packed> {
    let mut walk = Walk { root, members: Vec::new(), warnings: Vec::new(), unlisted: 0, content: 0, visited: 0 };
    walk.directory(&mut parts, "", 0)?;
    if walk.unlisted > 0 {
        walk.warnings.push(format!("...and {} more skipped entries", walk.unlisted));
    }
    let (tar, entry, files) = build_site_tar(walk.members)?;
    Ok(site(tar, entry, files, title_or(name, "Site artifact"), walk.warnings))
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn asset_name(name: &str) -> String {
    let ext = extension(name);
    let stem: String = name[..name.len() - ext.len()]
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '_' })
        .collect();
    let stem = stem.trim_start_matches('.');
    if stem.is_empty() {
        return format!("asset{ext}");
    }
    format!("{}{ext}", &stem[..stem.len().min(96 - ext.len())])
}

/// A single image or PDF becomes a two-file site that shows it.
fn wrap_media(name: &str, bytes: Vec<u8>, title: Option<&str>) -> Result<Packed> {
    if bytes.len() as u64 > MAX_ARTIFACT_SITE_CONTENT_BYTES - 16 * 1024 {
        return fail("too_large", "Media file exceeds site artifact size limit.");
    }
    let asset = asset_name(name);
    let title = title_or(title.filter(|t| !t.is_empty()).unwrap_or(name), &asset);
    let shown = escape_html(&title);
    let body = if extension(name) == ".pdf" {
        format!(r#"<iframe class="pdf" src="./{asset}" title="{shown}"></iframe>"#)
    } else {
        format!(r#"<main class="stage"><img src="./{asset}" alt="{shown}" /></main>"#)
    };
    let index = format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>{shown}</title>
<style>
  html, body {{ margin: 0; padding: 0; width: 100%; height: 100%; background: var(--background, #fbfaf9); color: var(--text-body, #1d1d1c); font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, sans-serif); }}
  .stage {{ display: flex; align-items: center; justify-content: center; min-height: 100%; padding: 16px; box-sizing: border-box; }}
  .stage img {{ max-width: 100%; max-height: calc(100vh - 32px); object-fit: contain; border-radius: 8px; }}
  .pdf {{ border: 0; width: 100%; height: 100%; display: block; }}
</style>
</head>
<body>{body}</body>
</html>
"#
    );
    let (tar, entry, files) = build_site_tar(vec![("index.html".into(), index.into_bytes()), (asset, bytes)])?;
    Ok(site(tar, entry, files, title, Vec::new()))
}

fn site_entry<'a>(paths: impl Iterator<Item = &'a str> + Clone) -> Result<String> {
    if paths.clone().any(|path| path == "index.html") {
        return Ok("index.html".into());
    }
    let mut pages = paths.filter(|path| !path.contains('/') && is_html(path));
    match (pages.next(), pages.next()) {
        (Some(only), None) if is_artifact_entry_path(only) => Ok(only.to_owned()),
        _ => fail("invalid", "Site must contain index.html or a single root .html/.htm entry file."),
    }
}

fn safe_member_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 512
        && !path.contains('\\')
        && !path.bytes().any(|b| b < 0x20 || b == 0x7f)
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

fn tar_header(name: &str, prefix: &str, size: usize, kind: u8) -> [u8; BLOCK] {
    let mut header = [0u8; BLOCK];
    let mut put = |at: usize, text: &[u8]| header[at..at + text.len()].copy_from_slice(text);
    put(0, name.as_bytes());
    put(100, b"0000644\0");
    put(108, b"0000000\0");
    put(116, b"0000000\0");
    put(124, format!("{size:011o}\0").as_bytes());
    put(136, b"00000000000\0");
    put(148, b"        ");
    put(156, &[kind]);
    put(257, b"ustar\x0000");
    put(345, prefix.as_bytes());
    let sum: u32 = header.iter().map(|b| u32::from(*b)).sum();
    header[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
    header
}

fn split_ustar(path: &str) -> Option<(&str, &str)> {
    if path.len() <= 100 {
        return Some(("", path));
    }
    path.rmatch_indices('/')
        .map(|(at, _)| (&path[..at], &path[at + 1..]))
        .find(|(prefix, name)| !prefix.is_empty() && prefix.len() <= 155 && name.len() <= 100)
}

fn pax_path(path: &str) -> String {
    let rest = format!(" path={path}\n");
    let mut total = rest.len() + 1;
    while total != rest.len() + total.to_string().len() {
        total = rest.len() + total.to_string().len();
    }
    format!("{total}{rest}")
}

/// An uncompressed tar with fixed metadata, so the same files give the same bytes.
fn build_site_tar(mut members: Vec<(String, Vec<u8>)>) -> Result<(Vec<u8>, String, u64)> {
    if members.is_empty() {
        return fail("invalid", "Site artifact must contain at least one file.");
    }
    members.sort_by(|a, b| a.0.cmp(&b.0));
    if members.iter().any(|(path, _)| !safe_member_path(path)) {
        return fail("invalid", "Site member path is invalid.");
    }
    let entry = site_entry(members.iter().map(|(path, _)| path.as_str()))?;
    let mut tar = Vec::new();
    let mut add = |header: [u8; BLOCK], body: &[u8]| {
        tar.extend_from_slice(&header);
        tar.extend_from_slice(body);
        tar.resize(tar.len().next_multiple_of(BLOCK), 0);
    };
    for (index, (path, bytes)) in members.iter().enumerate() {
        if let Some((prefix, name)) = split_ustar(path) {
            add(tar_header(name, prefix, bytes.len(), b'0'), bytes);
        } else {
            let pax = pax_path(path);
            add(tar_header("PaxHeaders", "", pax.len(), b'x'), pax.as_bytes());
            add(tar_header(&format!("pax_member_{index}"), "", bytes.len(), b'0'), bytes);
        }
    }
    tar.resize(tar.len() + 2 * BLOCK, 0);
    if tar.len() as u64 > MAX_ARTIFACT_SITE_ARCHIVE_BYTES {
        return fail("too_large", format!("Site archive exceeds the {MAX_ARTIFACT_SITE_ARCHIVE_BYTES} byte limit."));
    }
    Ok((tar, entry, members.len() as u64))
}

fn tar_text(block: &[u8], at: usize, len: usize) -> Result<&str> {
    let field = &block[at..at + len];
    let end = field.iter().position(|b| *b == 0).unwrap_or(len);
    std::str::from_utf8(&field[..end])
        .map_err(|_| ArtifactError { code: "invalid", message: "Tar archive contains invalid UTF-8 in header field.".into() })
}

fn tar_number(block: &[u8], at: usize, len: usize) -> Result<usize> {
    let text = tar_text(block, at, len)?.trim();
    if text.is_empty() {
        return Ok(0);
    }
    if !text.bytes().all(|b| (b'0'..=b'7').contains(&b)) {
        return fail("invalid", "Tar archive contains a malformed numeric field.");
    }
    usize::from_str_radix(text, 8)
        .map_err(|_| ArtifactError { code: "invalid", message: "Tar archive numeric field out of range.".into() })
}

fn read_pax_path(mut data: &[u8]) -> Result<Option<String>> {
    let malformed = || ArtifactError { code: "invalid", message: "Malformed PAX header.".into() };
    let mut path = None;
    while !data.is_empty() {
        let space = data.iter().position(|b| *b == b' ').ok_or_else(malformed)?;
        let length: usize =
            std::str::from_utf8(&data[..space]).ok().and_then(|text| text.parse().ok()).ok_or_else(malformed)?;
        if length <= space + 1 || length > data.len() || data[length - 1] != b'\n' {
            return Err(malformed());
        }
        // Other records are not used and may be binary: tar on a Mac stores extended attributes this way.
        if let Some(value) = data[space + 1..length - 1].strip_prefix(b"path=") {
            path = Some(std::str::from_utf8(value).map_err(|_| malformed())?.to_owned());
        }
        data = &data[length..];
    }
    Ok(path)
}

/// macOS keeps a file's extended attributes in a second file next to it, where the format or the disk has no room for them.
fn is_apple_double(path: &str) -> bool {
    path.rsplit('/').next().is_some_and(|name| name.starts_with("._"))
}

/// The files of a tar the caller made. Only plain files and folders pass. The site gets a tar of its own from them, so
/// that a viewer meets nothing that only some tar programs write.
fn read_site_tar(tar: &[u8]) -> Result<Vec<(String, Vec<u8>)>> {
    if tar.is_empty() || tar.len() % BLOCK != 0 {
        return fail("invalid", "Site tar archive must be non-empty and 512-byte aligned.");
    }
    let mut at = 0;
    let mut long_path: Option<String> = None;
    let mut seen = BTreeSet::new();
    let mut members = Vec::new();
    let mut content = 0u64;
    while at < tar.len() {
        let header = &tar[at..at + BLOCK];
        if header.iter().all(|b| *b == 0) {
            if tar[at..].iter().any(|b| *b != 0) {
                return fail("invalid", "Tar archive contains non-zero trailing data after EOF.");
            }
            break;
        }
        let sum: usize =
            header.iter().enumerate().map(|(i, b)| if (148..156).contains(&i) { 32 } else { usize::from(*b) }).sum();
        if tar_number(header, 148, 8)? != sum {
            return fail("invalid", "Tar header checksum mismatch.");
        }
        let size = tar_number(header, 124, 12)?;
        let start = at + BLOCK;
        let Some(next) = size.checked_next_multiple_of(BLOCK).and_then(|n| n.checked_add(start)).filter(|n| *n <= tar.len())
        else {
            return fail("invalid", "Tar member extends past end of archive.");
        };
        at = next;
        let kind = header[156];
        if kind == b'x' {
            if long_path.is_some() {
                return fail("invalid", "Consecutive PAX headers are not allowed.");
            }
            if size > 16 * 1024 {
                return fail("invalid", "PAX header exceeds size limit.");
            }
            long_path = read_pax_path(&tar[start..start + size])?;
            continue;
        }
        let name = tar_text(header, 0, 100)?;
        let prefix = if &header[257..262] == b"ustar" { tar_text(header, 345, 155)? } else { "" };
        let path = match long_path.take() {
            Some(path) => path,
            None if prefix.is_empty() => name.to_owned(),
            None => format!("{prefix}/{name}"),
        };
        let path = path.strip_prefix("./").unwrap_or(&path);
        if kind == b'5' {
            let path = path.strip_suffix('/').unwrap_or(path);
            if size != 0 {
                return fail("invalid", "Tar directory entry must have zero size.");
            }
            if !matches!(path, "" | ".") && !safe_member_path(path) {
                return fail("invalid", "Tar archive contains an invalid directory path.");
            }
            continue;
        }
        if kind != b'0' && kind != 0 {
            return fail("invalid", format!("Tar archive contains unsupported member type ({kind})."));
        }
        if !safe_member_path(path) {
            return fail("invalid", "Tar archive contains an unsafe or invalid member path.");
        }
        if path.split('/').any(denied_project_component) {
            return fail("denied", "Tar archive contains a restricted file path.");
        }
        if !seen.insert(path.to_owned()) {
            return fail("invalid", "Tar archive contains duplicate member paths.");
        }
        content += size as u64;
        if content > MAX_ARTIFACT_SITE_CONTENT_BYTES {
            return fail("too_large", format!("Site content exceeds the {MAX_ARTIFACT_SITE_CONTENT_BYTES} byte limit."));
        }
        if is_apple_double(path) {
            continue;
        }
        if members.len() as u64 >= MAX_ARTIFACT_SITE_FILES {
            return fail("too_large", format!("Site exceeds the {MAX_ARTIFACT_SITE_FILES} file limit."));
        }
        members.push((path.to_owned(), tar[start..start + size].to_vec()));
    }
    if long_path.is_some() {
        return fail("invalid", "Dangling PAX header at end of tar.");
    }
    if members.is_empty() {
        return fail("invalid", "Site tar archive contains no regular files.");
    }
    Ok(members)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::engine::{provision_child_thread_for_subtask, start_daemon, ChildThreadProvisionInput, DaemonRunOptions, RunningDaemon};
    use crate::protocol::RuntimeId;
    use crate::relay::{send_local_ipc, LocalIpcRequest};
    use crate::config::BosunPaths;
    use crate::local_relay::RelayChannel;

    fn path_request(path: &str) -> PublishRequest {
        PublishRequest { path: Some(path.into()), ..Default::default() }
    }

    fn code(result: Result<Packed>) -> &'static str {
        result.unwrap_err().code
    }

    fn validate_site_tar(tar: &[u8]) -> Result<(String, u64)> {
        build_site_tar(read_site_tar(tar)?).map(|(_, entry, files)| (entry, files))
    }

    #[test]
    fn a_directory_becomes_a_repeatable_tar_that_real_tar_can_read() {
        let dir = tempfile::tempdir().unwrap();
        let site = dir.path().join("site");
        let deep = format!("{}/{}", "长".repeat(40), "a".repeat(120));
        fs::create_dir_all(site.join(&deep).parent().unwrap()).unwrap();
        fs::create_dir_all(site.join(".git")).unwrap();
        fs::write(site.join("index.html"), "<h1>hi</h1>").unwrap();
        fs::write(site.join(&deep), vec![7u8; 700]).unwrap();
        fs::write(site.join(".git/config"), "x").unwrap();
        fs::write(site.join("._index.html"), "attributes").unwrap();
        std::os::unix::fs::symlink("/etc/passwd", site.join("leak")).unwrap();

        let packed = pack(&path_request("site"), dir.path()).unwrap();
        assert_eq!((packed.kind, packed.entry.as_deref(), packed.files), (ArtifactKind::Site, Some("index.html"), Some(2)));
        assert_eq!(packed.warnings, ["skipped symlink or special file: leak"]);
        assert_eq!(packed.title, "site");
        assert_eq!(pack(&path_request("./site/"), dir.path()).unwrap().bytes, packed.bytes);
        assert_eq!(validate_site_tar(&packed.bytes).unwrap(), ("index.html".into(), 2));

        fs::write(dir.path().join("made.tar"), &packed.bytes).unwrap();
        let out = dir.path().join("out");
        fs::create_dir(&out).unwrap();
        let status = std::process::Command::new("tar")
            .args(["-xf", "../made.tar"])
            .current_dir(&out)
            .status()
            .unwrap();
        assert!(status.success());
        assert_eq!(fs::read(out.join(&deep)).unwrap(), vec![7u8; 700]);
        let again = pack(&path_request("made.tar"), dir.path()).unwrap();
        assert_eq!((again.title.as_str(), again.bytes), ("made", packed.bytes));
    }

    #[test]
    fn a_tar_from_elsewhere_is_checked_and_bad_ones_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("web")).unwrap();
        fs::write(dir.path().join("web/start.html"), "<p>").unwrap();
        fs::write(dir.path().join("web/data.json"), "{}").unwrap();
        let made = std::process::Command::new("tar")
            .args(["-cf", "site.tar", "-C", "web", "."])
            .current_dir(dir.path())
            .status()
            .unwrap();
        assert!(made.success());
        let packed = pack(&path_request("site.tar"), dir.path()).unwrap();
        assert_eq!((packed.entry.as_deref(), packed.files), (Some("start.html"), Some(2)));

        let (good, ..) = build_site_tar(vec![("index.html".into(), b"x".to_vec())]).unwrap();
        let member = |name: &str, kind: u8| {
            let mut tar = good[..1024].to_vec();
            tar.extend_from_slice(&tar_header(name, "", 0, kind));
            tar.resize(tar.len() + 1024, 0);
            validate_site_tar(&tar).map_err(|err| err.code)
        };
        assert!(member("ok.txt", b'0').is_ok());
        assert_eq!(member("../up", b'0'), Err("invalid"));
        assert_eq!(member("link", b'2'), Err("invalid"));
        assert_eq!(member("index.html", b'0'), Err("invalid"));
        assert_eq!(member(".env", b'0'), Err("denied"));
        let with_record = |record: &[u8]| {
            let mut tar = tar_header("PaxHeaders", "", record.len(), b'x').to_vec();
            tar.extend_from_slice(record);
            tar.resize(tar.len().next_multiple_of(BLOCK), 0);
            tar.extend_from_slice(&good);
            validate_site_tar(&tar).map_err(|err| err.message)
        };
        assert_eq!(with_record(b"16 com.apple=\xff\x00\n"), Ok(("index.html".into(), 1)));
        assert_eq!(with_record(b"16 com.apple=\xff\x00\n19 path=start.html\n"), Ok(("start.html".into(), 1)));
        assert_eq!(with_record(b"10 path=\xff\n"), Err("Malformed PAX header.".into()));
        assert!(with_record(b"14 path=../up\n").unwrap_err().contains("unsafe"));
        // What tar on a Mac makes of one page: its attributes as a file of their own, and binary records.
        let mut mac = Vec::new();
        for (name, body) in [("./._start.html", b"\x00\x05\x16\x07".as_slice()), ("./start.html", b"<p>"), ("./._css/a.css", b"a")] {
            for (header, body) in [
                (tar_header("PaxHeaders", "", 16, b'x'), b"16 com.apple=\xff\x00\n".as_slice()),
                (tar_header(name, "", body.len(), b'0'), body),
            ] {
                mac.extend_from_slice(&header);
                mac.extend_from_slice(body);
                mac.resize(mac.len().next_multiple_of(BLOCK), 0);
            }
        }
        mac.resize(mac.len() + 2 * BLOCK, 0);
        fs::write(dir.path().join("mac.tar"), &mac).unwrap();
        let packed = pack(&path_request("mac.tar"), dir.path()).unwrap();
        assert_eq!((packed.entry.as_deref(), packed.files), (Some("start.html"), Some(2)));
        let plain = build_site_tar(vec![("start.html".into(), b"<p>".to_vec()), ("._css/a.css".into(), b"a".to_vec())]).unwrap();
        assert_eq!(packed.bytes, plain.0);
        assert_eq!(member("../._up", b'0'), Err("invalid"));
        assert_eq!(member("._link", b'2'), Err("invalid"));
        assert_eq!(member("._ok.html", b'0'), Ok(("index.html".into(), 1)));
        let mut broken = good.clone();
        broken[0] ^= 1;
        assert!(validate_site_tar(&broken).unwrap_err().message.contains("checksum"));
        let mut trailing = good.clone();
        *trailing.last_mut().unwrap() = 1;
        assert!(validate_site_tar(&trailing).is_err());
    }

    #[test]
    fn single_files_take_their_kind_from_the_name_and_stay_in_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("work");
        fs::create_dir(&folder).unwrap();
        fs::write(dir.path().join("outside.md"), "x").unwrap();
        for name in ["a.html", "b.md", "c.rs", ".env", "chart.png"] {
            fs::write(folder.join(name), "text").unwrap();
        }
        fs::write(folder.join("d.txt"), b"a\0b").unwrap();
        std::os::unix::fs::symlink("../outside.md", folder.join("link.md")).unwrap();
        std::os::unix::fs::symlink("..", folder.join("up")).unwrap();
        let kind = |name: &str| pack(&path_request(name), &folder).unwrap().kind;
        assert_eq!(kind("a.html"), ArtifactKind::Html);
        assert_eq!(kind("b.md"), ArtifactKind::Markdown);
        assert_eq!(kind(folder.join("c.rs").to_str().unwrap()), ArtifactKind::Text);
        for path in ["../outside.md", "/etc/passwd", "link.md", "up/outside.md", ".env", "sub/../../outside.md"] {
            assert_eq!(code(pack(&path_request(path), &folder)), "denied", "{path}");
        }
        assert_eq!(code(pack(&path_request("gone.md"), &folder)), "not_found");
        assert_eq!(code(pack(&path_request("d.txt"), &folder)), "unsupported_content");
        let forced = PublishRequest { kind: Some(ArtifactKind::Html), ..path_request(".") };
        assert_eq!(code(pack(&forced, &folder)), "invalid");
        assert_eq!(code(pack(&PublishRequest::default(), &folder)), "invalid");

        let shown = pack(&PublishRequest { title: Some("Q1 <chart>".into()), ..path_request("chart.png") }, &folder).unwrap();
        assert_eq!((shown.title.as_str(), shown.files), ("Q1 <chart>", Some(2)));
        assert!(String::from_utf8_lossy(&shown.bytes).contains(r#"<img src="./chart.png" alt="Q1 &lt;chart&gt;" />"#));
    }

    pub(crate) async fn start_quiet_daemon(dir: &Path) -> RunningDaemon {
        let options = DaemonRunOptions {
            local_socket_dir_override: Some(dir.join("run")),
            disable_background_probes: true,
            channel_override: Some(RelayChannel::Staging),
            runtime_probe_override: Some(Vec::new()),
            ..Default::default()
        };
        start_daemon(BosunPaths::new(dir.join("home")), options).await.unwrap()
    }

    pub(crate) fn thread_in(daemon: &RunningDaemon, project: &str) -> &'static str {
        let thread = "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa";
        let input = ChildThreadProvisionInput {
            account: "acct_test",
            list: None,
            task_id: "task_test",
            attempt_id: "att_1",
            child_thread: thread,
            parent_thread: "thr_bbbbbbbbbbbbbbbbbbbbbbbbbb",
            tnonce: None,
            project,
            runtime: RuntimeId::Codex,
            mode: PermissionMode::AutoEdit,
            model: None,
            effort: None,
            prompt: "report",
            thread_key: None,
            key_id: None,
            route_override: None,
        };
        provision_child_thread_for_subtask(&daemon.shared, &input).unwrap();
        thread
    }

    #[tokio::test]
    async fn a_thread_publishes_updates_lists_and_deletes_through_the_daemon() {
        let tmp = tempfile::tempdir().unwrap();
        let daemon = start_quiet_daemon(tmp.path()).await;
        let socket = daemon.paths.local_socket.clone();
        while !socket.exists() {
            tokio::task::yield_now().await;
        }
        let shared = &daemon.shared;
        let thread = thread_in(&daemon, "");
        let folder = shared.threads.lock().unwrap()[thread].cwd.clone();
        fs::write(folder.join("report.md"), "# Report").unwrap();

        let before = daemon.events.head(thread).unwrap().unwrap().seq;
        let push = |artifact| LocalIpcRequest::ArtifactPush { thread_id: thread.into(), artifact };
        let absolute = folder.join("report.md").to_str().unwrap().to_owned();
        let reply = send_local_ipc(&socket, &push(path_request(&absolute))).await.unwrap();
        let first = reply.data.expect(&format!("{:?}", reply.error));
        let id = first["artifact"].as_str().unwrap().to_owned();
        assert_eq!((&first["kind"], &first["version"], &first["title"]), (&json!("markdown"), &json!(1), &json!("report.md")));
        let stored = shared.artifacts.get(thread, &id).unwrap();
        assert_eq!(stored.bytes, Some(8));
        assert!(stored.blob.is_some() && stored.file_key.is_some());

        let tool = |name: &'static str, args: Value| async move {
            let reply = shared.call_artifact_tool(thread, name, &args).await;
            let text = reply["content"][0]["text"].as_str().unwrap().to_owned();
            serde_json::from_str::<Value>(&text).unwrap()
        };
        let second = tool("publish_artifact", json!({ "content": "<b>2</b>", "kind": "html", "id": id })).await;
        assert_eq!((&second["version"], &second["title"]), (&json!(2), &json!("report.md")));
        assert_eq!(tool("publish_artifact", json!({ "path": "../../config.json" })).await["error"], "denied");
        assert_eq!(tool("publish_artifact", json!({ "content": "x", "thread": "other" })).await["error"], "invalid");
        assert_eq!(tool("list_artifacts", json!({})).await["artifacts"][0]["artifact"], json!(id));
        assert_eq!(tool("delete_artifact", json!({ "id": id })).await["state"], "deleted");
        assert_eq!(tool("list_artifacts", json!({})).await["artifacts"], json!([]));
        assert_eq!(tool("publish_artifact", json!({ "content": "x", "id": id })).await["error"], "artifact_deleted");

        shared.permissions.set_thread_mode(thread, PermissionMode::ReadOnly);
        let refused = send_local_ipc(&socket, &push(path_request("report.md"))).await.unwrap();
        assert_eq!(refused.error.unwrap(), "read_only: Read-only threads cannot publish artifacts.");
        let unknown = LocalIpcRequest::ArtifactPush { thread_id: "thr_no".into(), artifact: path_request("a") };
        assert!(send_local_ipc(&socket, &unknown).await.unwrap().error.unwrap().starts_with("not_found:"));

        let records = daemon.events.head(thread).unwrap().unwrap().seq - before;
        assert_eq!(records, 3, "two versions and one tombstone");
        daemon.shutdown().await;
    }
}
