//! The files attached to a message, as local files for the runtime.

use std::collections::HashMap;

use crate::engine::{attachment_thread_scoped, EngineShared};
use crate::thread_ops::{
    materialize_attachments, materialize_attachments_with_scope, BlobReference, MaterializedAttachments,
    ThreadOpError,
};
use crate::upgrade::{DirectRouteTarget, RemoteRelayStatus};

/// The files of messages that joined a running turn, by run. They stay until it ends.
pub(crate) type SteeredFiles = std::sync::Mutex<HashMap<String, Vec<MaterializedAttachments>>>;

/// Keeps `files` until `run` ends.
pub(crate) fn keep(shared: &EngineShared, thread: &str, run: &str, files: MaterializedAttachments) {
    shared.steered_files.lock().unwrap().entry(run.to_owned()).or_default().push(files);
    let runs = shared.threads.lock().unwrap().get(thread).is_some_and(|t| t.active_run.as_deref() == Some(run));
    if !runs {
        release(&shared.steered_files, run);
    }
}

pub(crate) fn release(files: &SteeredFiles, run: &str) {
    for files in files.lock().unwrap().remove(run).into_iter().flatten() {
        files.cleanup();
    }
}

/// Reads the files from the local encrypted cache, the person's S3 storage or the server's.
pub(crate) async fn read(
    shared: &EngineShared,
    thread: &str,
    attachments: &[BlobReference],
) -> Result<MaterializedAttachments, ThreadOpError> {
    let backend = shared.blob_backend.lock().unwrap().clone();
    let Some(backend) = backend else {
        let broker = shared.local_broker.lock().unwrap().clone().ok_or_else(|| {
            ThreadOpError::new("attachment_unavailable", "attachment storage unavailable")
        })?;
        return materialize_attachments(&shared.paths.home, thread, attachments, broker.blobs());
    };
    let copy = shared.account_copy_of(thread);
    let route = match copy {
        Some(_) => DirectRouteTarget::Remote,
        None => shared.thread_route(thread),
    };
    let relay = shared.remote_relay.lock().unwrap().as_ref().map(|relay| relay.status_rx());
    let (scoped, connected) = {
        let status = relay.as_ref().map(|rx| rx.borrow());
        (attachment_thread_scoped(route, status.as_deref()),
            matches!(status.as_deref(), Some(RemoteRelayStatus::Connected { .. })))
    };
    let files = materialize_attachments_with_scope(
        &shared.paths.home, copy.as_deref().unwrap_or(thread), attachments, &backend, scoped,
    ).await;
    if files.is_err() {
        tracing::warn!(?route, scoped, connected, "attachment dispatch scope at request time");
    }
    files
}
