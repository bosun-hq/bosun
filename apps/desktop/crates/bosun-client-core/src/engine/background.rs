//! The work an engine does by itself while it is connected, and the end of the engine. Such work holds the engine,
//! and with it the store, whose lock the next engine in the same folder needs.

use std::future::Future;
use std::sync::Mutex;

use tokio::task::JoinHandle;

use super::ClientEngine;

#[derive(Default)]
pub(super) struct Background {
    closed: bool,
    tasks: Vec<JoinHandle<()>>,
}

impl ClientEngine {
    fn background(&self) -> std::sync::MutexGuard<'_, Background> {
        let background: &Mutex<Background> = &self.inner.background;
        background.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Runs `work` until it is done or the connection it belongs to ends.
    pub(super) fn in_background(&self, work: impl Future<Output = ()> + Send + 'static) {
        let mut background = self.background();
        if background.closed {
            return;
        }
        background.tasks.retain(|task| !task.is_finished());
        background.tasks.push(tokio::spawn(work));
    }

    pub(super) fn end_background_work(&self) {
        for task in &self.background().tasks {
            task.abort();
        }
    }

    /// Ends the connection and the work behind it, and closes the store. Once this returned, the folder of the
    /// store can be opened again, also while somebody still holds a clone of this engine. Such a clone keeps what
    /// it shows, and saves nothing more.
    pub async fn close(&self) {
        self.background().closed = true;
        self.disconnect_relay();
        let tasks = std::mem::take(&mut self.background().tasks);
        for task in tasks {
            // One that was cut short ends with an error, and that is what is wanted here.
            let _ = task.await;
        }
        let store = self.inner.store.lock().unwrap_or_else(|e| e.into_inner()).take();
        drop(store);
    }
}
