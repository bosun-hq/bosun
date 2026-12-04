use nsh_core::{JsonValue, prelude::*};

#[native_module("bosun/live-activity")]
fn native(registry: &mut Registry) {
    registry.module::<LiveActivity>();
}

#[module]
pub struct LiveActivity;

#[module(name = "liveActivity")]
impl LiveActivity {
    pub async fn execute(command: JsonValue) -> Result<JsonValue, String> {
        #[cfg(target_os = "ios")]
        return blocking(move || ios::execute(command))
            .await
            .map_err(|_| "Live Activity worker stopped".to_owned())?;
        #[cfg(not(target_os = "ios"))]
        {
            let _ = command;
            Ok(JsonValue::Null)
        }
    }
}

#[cfg(target_os = "ios")]
mod ios {
    use std::{slice, sync::mpsc, time::Duration};

    use nsh_core::JsonValue;

    type ActivityResult = Result<Vec<u8>, String>;
    type Reply = unsafe extern "C" fn(usize, i32, *const u8, usize);

    unsafe extern "C" {
        fn bosun_live_activity_command(bytes: *const u8, len: usize, id: usize, reply: Reply);
    }

    pub(super) fn execute(command: JsonValue) -> Result<JsonValue, String> {
        let data = serde_json::to_vec(&command).map_err(|_| "Invalid Live Activity command")?;
        let (sender, receiver) = mpsc::channel::<ActivityResult>();
        let id = Box::into_raw(Box::new(sender)) as usize;

        // Swift copies the input synchronously and calls reply exactly once, including on errors.
        unsafe { bosun_live_activity_command(data.as_ptr(), data.len(), id, reply) };
        let result = receiver
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| "Live Activity command timed out")??;
        serde_json::from_slice(&result).map_err(|_| "Invalid Live Activity response".into())
    }

    unsafe extern "C" fn reply(id: usize, status: i32, bytes: *const u8, len: usize) {
        // Ownership was transferred to this callback and the response buffer is C-call scoped.
        let sender = unsafe { Box::from_raw(id as *mut mpsc::Sender<ActivityResult>) };
        let result = if status == 0 && !bytes.is_null() && (1..=2_048).contains(&len) {
            Ok(unsafe { slice::from_raw_parts(bytes, len) }.to_owned())
        } else {
            Err("Live Activity is unavailable".into())
        };
        let _ = sender.send(result);
    }
}
