use nsh_core::{JsonValue, prelude::*};

#[module]
pub struct AccountHttp;

#[module(name = "accountHttp")]
impl AccountHttp {
    /// Fixed-destination website transport. The Apple bridge validates the parsed URL
    /// against the publish API and its signed storage host before opening a socket.
    pub fn begin_publish(
        url: String,
        method: String,
        headers: JsonValue,
        body: String,
        sys: System,
    ) -> Result<AccountHttpRequest, JsError> {
        if let Some(refuse) = sys.refuse_connections {
            return Err(refuse("https://here.now"));
        }
        #[cfg(target_os = "macos")]
        return apple::begin(url, method, headers, Some(body), true);
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (method, headers, body);
            Err(JsError::Error("Website transport unavailable".into()))
        }
    }

    /// Starts an account request without the system cookie or credential stores.
    pub fn begin(
        url: String,
        method: String,
        headers: JsonValue,
        body: Option<String>,
        sys: System,
    ) -> Result<AccountHttpRequest, JsError> {
        if !sys.access.allows_http(&method, &url) {
            return Err(JsError::access_denied(
                "Account request is outside the app's network capabilities",
                "network",
                "",
            ));
        }
        if let Some(refuse) = sys.refuse_connections {
            return Err(refuse(&url));
        }
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        return apple::begin(url, method, headers, body, false);
        #[cfg(not(any(target_os = "macos", target_os = "ios")))]
        {
            let _ = (headers, body);
            Err(JsError::Error("Apple account transport unavailable".into()))
        }
    }
}

#[class]
pub struct AccountHttpRequest {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    task: Option<apple::Task>,
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    reply: Option<std::sync::mpsc::Receiver<Result<Vec<u8>, &'static str>>>,
}

#[class]
impl AccountHttpRequest {
    pub async fn response(this: Instance<Self>) -> Result<JsonValue, String> {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        {
            let reply = this
                .with_mut(|request| request.reply.take())
                .ok_or("Account response already read")?;
            let result = blocking(move || reply.recv_timeout(std::time::Duration::from_secs(35))).await;
            this.with_mut(|request| request.task = None);
            let bytes = result
                .map_err(|_| "Account request worker stopped")?
                .map_err(|_| "Account request timed out")??;
            return serde_json::from_slice(&bytes).map_err(|_| "Invalid account response".into());
        }
        #[cfg(not(any(target_os = "macos", target_os = "ios")))]
        {
            let _ = this;
            Err("Apple account transport unavailable".into())
        }
    }

    pub fn cancel(this: Instance<Self>) {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        this.with_mut(|request| request.task = None);
        #[cfg(not(any(target_os = "macos", target_os = "ios")))]
        let _ = this;
    }
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
mod apple {
    use super::*;
    use std::{ffi::c_void, ptr::NonNull, slice, sync::mpsc};

    type Response = Result<Vec<u8>, &'static str>;
    type Reply = unsafe extern "C" fn(usize, i32, *const u8, usize);

    unsafe extern "C" {
        fn bosun_apple_account_http_start(
            request: *const u8,
            len: usize,
            context: usize,
            reply: Reply,
        ) -> *mut c_void;
        fn bosun_apple_account_http_cancel(task: *mut c_void);
    }

    pub(super) struct Task(NonNull<c_void>);

    impl Drop for Task {
        fn drop(&mut self) {
            // The bridge transfers one retained session handle to Task.
            unsafe { bosun_apple_account_http_cancel(self.0.as_ptr()) }
        }
    }

    pub(super) fn begin(
        url: String,
        method: String,
        headers: JsonValue,
        body: Option<String>,
        publish: bool,
    ) -> Result<AccountHttpRequest, JsError> {
        let method_allowed = if publish { matches!(method.as_str(), "POST" | "PUT") }
            else { matches!(method.as_str(), "GET" | "POST") };
        if !method_allowed || !headers.as_array().is_some_and(|headers| {
            headers.iter().all(|header| valid_header(header, publish))
        })
        {
            return Err(JsError::Type("Invalid account request".into()));
        }
        let request = serde_json::json!({ "url": url, "method": method, "headers": headers, "body": body, "publish": publish });
        let bytes = serde_json::to_vec(&request).map_err(|_| JsError::Type("Invalid account request".into()))?;
        let (sender, receiver) = mpsc::channel::<Response>();
        let context = Box::into_raw(Box::new(sender)) as usize;
        // The bridge copies the request synchronously and calls the callback
        // exactly once, even if the URL is invalid or the session is cancelled.
        let task = unsafe {
            bosun_apple_account_http_start(bytes.as_ptr(), bytes.len(), context, receive)
        };
        let task =
            NonNull::new(task).ok_or_else(|| JsError::Type("Invalid account URL".into()))?;
        Ok(AccountHttpRequest { task: Some(Task(task)), reply: Some(receiver) })
    }

    fn valid_header(header: &JsonValue, publish: bool) -> bool {
        let Some(values) = header.as_array() else { return false };
        let [name, value] = values.as_slice() else { return false };
        let allowed = if publish {
            matches!(name.as_str(), Some("content-type" | "authorization" | "x-herenow-client"))
        } else {
            matches!(name.as_str(), Some("accept" | "content-type" | "cookie" | "origin"))
        };
        allowed && value.as_str().is_some_and(|value| !value.bytes().any(|byte| matches!(byte, 0 | b'\r' | b'\n')))
    }

    unsafe extern "C" fn receive(context: usize, status: i32, bytes: *const u8, len: usize) {
        let sender = unsafe { Box::from_raw(context as *mut mpsc::Sender<Response>) };
        let result = match status {
            0 if !bytes.is_null() => Ok(unsafe { slice::from_raw_parts(bytes, len) }.to_vec()),
            2 => Err("Account response exceeds size limit"),
            _ => Err("Account request failed"),
        };
        let _ = sender.send(result);
    }
}
