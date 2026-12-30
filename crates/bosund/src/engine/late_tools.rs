//! Tool calls of Antigravity that are still running when their turn ends. What the same process reports
//! about them later finishes their row in the run it started in (protocol §10.5, Records).

use super::*;

/// Rows of one thread that may stay open.
const LIMIT: usize = 256;

type Key = (String, String);

/// How a call ended after its turn.
pub(crate) struct Finish {
    pub status: &'static str,
    pub output: Value,
    /// `kind` and `data` of the whole row, for an edit, which has none until it ends.
    pub row: Option<(&'static str, Value)>,
}

struct Late {
    run: String,
    tracked: Option<TrackedToolCall>,
    finish: Option<Finish>,
}

#[derive(Default)]
pub(crate) struct LateTools(Mutex<HashMap<Key, Late>>);

impl LateTools {
    /// The turn is ending and `call` still runs. Returns `false` when its row can't stay open.
    pub(crate) fn expect(&self, shared: &EngineShared, thread: &str, call: &str) -> bool {
        let run = shared.threads.lock().unwrap().get(thread).and_then(|t| t.active_run.clone());
        let (Some(run), mut open) = (run, self.0.lock().unwrap()) else { return false };
        if open.keys().filter(|(owner, _)| owner == thread).count() >= LIMIT {
            return false;
        }
        open.insert((thread.to_owned(), call.to_owned()), Late { run, tracked: None, finish: None });
        true
    }

    /// Takes the row over from the turn. A call nobody expects to report again is given back.
    pub(super) fn keep(
        &self, shared: &EngineShared, thread: &str, call: &str, tracked: TrackedToolCall,
    ) -> Result<(), TrackedToolCall> {
        let key = (thread.to_owned(), call.to_owned());
        let mut open = self.0.lock().unwrap();
        let Some(late) = open.get_mut(&key) else { return Err(tracked) };
        late.tracked = Some(tracked);
        if late.finish.is_some() {
            let late = open.remove(&key).unwrap();
            drop(open);
            write(shared, thread, call, late);
        }
        Ok(())
    }

    /// Returns the row that was written, if any.
    pub(crate) fn finish(&self, shared: &EngineShared, thread: &str, call: &str, finish: Finish) -> Option<String> {
        let key = (thread.to_owned(), call.to_owned());
        let mut open = self.0.lock().unwrap();
        let late = open.get_mut(&key)?;
        let ready = late.tracked.is_some() || finish.row.is_some();
        late.finish = Some(finish);
        if !ready {
            return None;
        }
        let late = open.remove(&key).unwrap();
        drop(open);
        write(shared, thread, call, late)
    }

    /// Nothing more will be reported, about `call` or about every call of the thread.
    pub(crate) fn close(&self, shared: &EngineShared, thread: &str, call: Option<&str>) {
        let closed: Vec<(Key, Late)> = self.0.lock().unwrap()
            .extract_if(|(owner, id), _| owner == thread && call.is_none_or(|call| call == id))
            .collect();
        for ((_, call), late) in closed.into_iter().filter(|(_, late)| late.tracked.is_some()) {
            let finish = Some(Finish { status: "interrupted", output: Value::Null, row: None });
            write(shared, thread, &call, Late { finish, ..late });
        }
    }
}

fn write(shared: &EngineShared, thread: &str, call: &str, late: Late) -> Option<String> {
    let finish = late.finish?;
    let saved = late.tracked.as_ref().and_then(|tracked| {
        let row = shared.events.latest_record_of_item(thread, &tracked.item_id).ok()??;
        Some((serde_json::from_str::<RecordBody>(&row).ok()?, tracked.started_at.elapsed().as_millis() as u64))
    });
    let mut body = match (finish.row, saved) {
        (Some((kind, data)), _) => RecordBody {
            item: gen_id("itm"), kind: kind.to_owned(), run: Some(late.run), ts: 0, status: String::new(),
            data, native: native_operation_ref(RuntimeId::Agy, thread, call),
        },
        (None, Some((mut body, duration))) => {
            body.data["durationMs"] = json!(duration);
            if let Some(text) = finish.output.as_str().filter(|_| body.kind == "command") {
                let (clipped, bytes, truncated) = truncate_command_output(text);
                body.data["output"] = json!(clipped);
                body.data["outputBytes"] = json!(bytes);
                body.data["outputTruncated"] = json!(truncated);
            } else if body.kind == "tool_call" {
                let field = if finish.status == "failed" { "error" } else { "output" };
                body.data[field] = extract_tool_images(&finish.output, None).1;
            }
            body
        }
        _ => return None,
    };
    body.ts = Utc::now().timestamp_millis();
    body.status = finish.status.to_owned();
    let _ = shared.emit_thread_record(thread, &body);
    Some(body.item)
}
