//! The files of a deleted thread in the user's own storage.

use super::*;
use crate::s3_storage::{S3Provider, UserS3StorageConfig};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[tokio::test]
async fn a_deleted_thread_takes_its_files_along_once_the_storage_is_known() {
    let tmp = tempdir().unwrap();
    let daemon = start_test_daemon(tmp.path()).await;
    let (mut client, bundle, _) = bootstrap_and_auth_client(&daemon).await;
    let shared = &daemon.shared;
    let new = ThreadDescriptor::new(&bundle.account, &daemon.identity.device).unwrap();
    let mut call = async |cmd: &str, body: Value| {
        let reply = call_client_cmd(&mut client, &bundle, &daemon, cmd, body).await;
        assert_eq!(reply["outcome"], "accepted", "{reply}");
    };
    call("cmd_create", json!({
        "op": "thread_create", "thread": new.thread, "nonce": new.nonce, "runtime": "codex", "mode": "read_only", "project": null,
    })).await;
    let storage = format!("stg_{}", "a".repeat(26));
    let file = |n: u8| json!({ "storageId": storage, "fileKey": b64u(&[n; 32]), "blob": b64u(&[n + 1; 32]), "bytes": 1 });
    let record = |item: &str, kind: &str, status: &str, data: Value| RecordBody {
        item: item.into(), kind: kind.into(), run: None, ts: 1, status: status.into(), data, native: None,
    };
    let artifact = format!("art_{}", "a".repeat(26));
    for body in [
        record("itm_1", "user_message", "completed", json!({ "text": "", "attachments": [file(1)] })),
        record(&artifact, "artifact", "completed", file(3)),
        record(&artifact, "artifact", "cancelled", json!({ "state": "deleted" })),
    ] {
        shared.emit_thread_record(&new.thread, &body).unwrap();
    }

    let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", server.local_addr().unwrap());
    let (seen, mut requests) = mpsc::unbounded_channel();
    let storage_task = tokio::spawn(async move {
        while let Ok((mut stream, _)) = server.accept().await {
            let mut request = vec![0; 4096];
            let read = stream.read(&mut request).await.unwrap();
            let line = String::from_utf8_lossy(&request[..read]).lines().next().unwrap_or_default().to_owned();
            let _ = stream.write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
            seen.send(line).unwrap();
        }
    });
    let connect = || {
        shared.user_s3.set_config(Some(UserS3StorageConfig {
            v: 1, updated_at: 1, key_rotated_at: None, enabled: false, provider: S3Provider::Custom, storage_id: storage.clone(), endpoint: endpoint.clone(),
            region: "auto".into(), bucket: "files".into(), prefix: "mine".into(), access_key_id: "key".into(),
            secret_access_key: "secret".into(), force_path_style: true, allow_insecure_local: true,
        })).unwrap();
        shared.retry_s3_deletes();
    };
    connect();
    let mut removed = async || tokio::time::timeout(Duration::from_secs(10), requests.recv()).await.unwrap().unwrap();
    assert!(removed().await.starts_with("DELETE /files/mine/"));

    // The storage is unknown when the thread goes, and comes back later.
    shared.user_s3.set_config(None).unwrap();
    call("cmd_delete", json!({
        "op": "thread_delete", "thread": new.thread, "expiresAt": Utc::now().timestamp_millis() + 60_000,
    })).await;
    tokio::time::timeout(Duration::from_secs(10), async {
        while daemon.events.head(&new.thread).unwrap().is_some() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    connect();
    assert!(removed().await.starts_with("DELETE /files/mine/"));
    storage_task.abort();
    daemon.shutdown().await;
}
