use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Projection {
    pub history_stage: Option<HistoryStage>,
    pub threads: Vec<Thread>,
    pub cursors: Vec<Cursor>,
    pub records: Vec<Record>,
    pub meta: Vec<Meta>,
    pub meta_envelopes: Vec<Value>,
    pub meta_sync: Vec<MetaSync>,
    pub meta_read_admissions: Vec<MetaReadAdmissions>,
    pub search_archives: Vec<SearchArchive>,
    pub attachments: Vec<Attachment>,
    pub devices: Vec<Entity>,
    pub machines: Vec<Entity>,
    pub projects: Vec<Entity>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SearchArchive {
    pub thread: String,
    pub archived: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HistoryStage {
    pub id: String,
    pub thread: String,
    pub operation: HistoryOperation,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind", deny_unknown_fields)]
pub(crate) enum HistoryOperation {
    Append,
    Discard,
    Install { epoch: i64, seq: i64, hash: String },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MetaSync {
    pub account: String,
    pub thread: String,
    pub revision: i64,
    pub value: Value,
    #[serde(default)]
    pub replace_proofs: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MetaReadAdmissions {
    pub account: String,
    pub thread: String,
    pub signatures: Vec<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Thread {
    pub id: String,
    pub machine_id: String,
    pub project_id: Option<String>,
    pub header: Value,
    pub unread: i64,
    pub pinned: bool,
    pub archived: bool,
    #[serde(default, skip_serializing)]
    pub preserve_local_flags: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Cursor {
    pub thread_id: String,
    pub head_hash: Option<String>,
    pub frame_key: Option<String>,
    #[serde(flatten)]
    pub position: Position,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct Position {
    pub epoch: i64,
    pub seq: i64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Record {
    pub thread_id: String,
    #[serde(flatten)]
    pub position: Position,
    #[serde(default, skip_serializing)]
    pub first_epoch: Option<i64>,
    #[serde(default, skip_serializing)]
    pub first_seq: Option<i64>,
    pub item_id: String,
    pub item: Value,
    #[serde(default, skip_serializing)]
    pub searchable: String,
    #[serde(default, skip_serializing)]
    pub seed: bool,
    #[serde(default, skip_serializing)]
    pub seed_order: Option<i64>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Meta {
    pub thread_id: String,
    pub field: String,
    pub value: Value,
    pub hlc: Hlc,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct Hlc {
    pub wall: i64,
    pub n: i64,
    pub dev: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Attachment {
    pub id: String,
    pub thread_id: String,
    pub metadata: Value,
    pub file_key: String,
}

#[derive(Deserialize)]
pub(crate) struct Entity {
    pub id: String,
    pub value: Value,
}
