//! Lets the page end the app.

use std::sync::OnceLock;
use std::time::Duration;

/// The page gets its answer first.
const ANSWER_TIME: Duration = Duration::from_millis(300);

static REQUESTS: OnceLock<(async_channel::Sender<()>, async_channel::Receiver<()>)> = OnceLock::new();

fn channel() -> &'static (async_channel::Sender<()>, async_channel::Receiver<()>) {
    REQUESTS.get_or_init(|| async_channel::bounded(1))
}

pub fn ask() {
    std::thread::spawn(|| {
        std::thread::sleep(ANSWER_TIME);
        let _ = channel().0.try_send(());
    });
}

/// Returns when the page has asked for it.
pub async fn asked() {
    let _ = channel().1.recv().await;
}
