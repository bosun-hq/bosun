//! Sends saved command results again that the relay did not take (docs/protocol.md §5.1).
//!
//! A mailbox holds a limited number of messages. The one of an app that was closed can be full while thousands of
//! results wait for it here. Sending each of them again on its own clock used up what the relay takes from the whole
//! account, without end. So one result at a time asks whether there is room, and the others follow slowly.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use tokio::time::Instant;
use tracing::error;

use crate::engine::EngineShared;
use crate::upgrade::DirectRouteTarget;

/// All results together stay far below the 250 messages a second that the oldest relay takes from an account.
const EVERY: Duration = Duration::from_millis(50);
/// Unanswered results for one mailbox.
const WINDOW: usize = 8;
const ANSWER_TIMEOUT: Duration = Duration::from_secs(20);
/// How long a full mailbox is left alone: this at first, and twice as long each time.
const FULL: Duration = Duration::from_secs(1);
const FULL_AT_MOST: Duration = Duration::from_secs(60);
/// How often the task looks for work while every mailbox has to wait.
const LOOK_EVERY: Duration = Duration::from_millis(500);

#[derive(Default)]
struct Mailbox {
    in_flight: HashMap<String, Instant>,
    /// How often in a row it was full.
    full: u32,
    retry: Option<Instant>,
}

impl Mailbox {
    /// Whether another result may go to this mailbox now.
    fn has_room(&mut self, now: Instant) -> bool {
        self.in_flight.retain(|_, sent| now.duration_since(*sent) < ANSWER_TIMEOUT);
        self.retry.is_none_or(|retry| now >= retry) && self.in_flight.len() < if self.full > 0 { 1 } else { WINDOW }
    }

    fn was_full(&mut self, id: &str, now: Instant) {
        self.in_flight.remove(id);
        // Several can be on their way when the mailbox fills up. Together they count once.
        if self.retry.is_none_or(|retry| now >= retry) {
            self.retry = Some(now + (FULL * (1 << self.full.min(6))).min(FULL_AT_MOST));
            self.full += 1;
        }
    }
}

#[derive(Default)]
pub(crate) struct ResultOutbox {
    mailboxes: Mutex<HashMap<String, Mailbox>>,
    running: AtomicBool,
}

impl ResultOutbox {
    pub(crate) fn took(&self, recipient: Option<&str>, id: &str) {
        let mut mailboxes = self.mailboxes.lock().unwrap();
        let recipient = recipient.map(str::to_owned).or_else(|| {
            mailboxes.iter().find(|(_, mailbox)| mailbox.in_flight.contains_key(id)).map(|(recipient, _)| recipient.clone())
        });
        if let Some(mailbox) = recipient.and_then(|recipient| mailboxes.get_mut(&recipient)) {
            mailbox.in_flight.remove(id);
            (mailbox.full, mailbox.retry) = (0, None);
        }
    }

    pub(crate) fn was_full(&self, recipient: &str, id: &str) {
        self.mailboxes.lock().unwrap().entry(recipient.to_owned()).or_default().was_full(id, Instant::now());
    }

    /// A device that comes back empties its mailbox.
    pub(crate) fn device_online(&self, device: &str) {
        if let Some(mailbox) = self.mailboxes.lock().unwrap().get_mut(device) {
            (mailbox.full, mailbox.retry) = (0, None);
        }
    }

    /// What was on its way when the connection ended has to go again.
    fn reconnected(&self) {
        self.mailboxes.lock().unwrap().values_mut().for_each(|mailbox| mailbox.in_flight.clear());
    }
}

/// Starts at the beginning of a session with the relay, and when a mailbox was full.
pub(crate) fn start(shared: &Arc<EngineShared>, new_session: bool) {
    let outbox = &shared.commands.outbox;
    if new_session {
        outbox.reconnected();
    }
    if outbox.running.swap(true, Ordering::SeqCst) {
        return;
    }
    let shared = Arc::downgrade(shared);
    tokio::spawn(async move {
        while let Some(shared) = shared.upgrade() {
            let wait = match send_next(&shared) {
                Ok(Some(true)) => EVERY,
                Ok(Some(false)) => LOOK_EVERY,
                ended => {
                    if let Err(err) = ended {
                        error!(error = %err, "failed to read unsent command results");
                    }
                    shared.commands.outbox.running.store(false, Ordering::SeqCst);
                    return;
                }
            };
            drop(shared);
            tokio::time::sleep(wait).await;
        }
    });
}

/// Whether something was sent, or None when nothing is left to send or there is no relay.
fn send_next(shared: &EngineShared) -> Result<Option<bool>, crate::store::StoreError> {
    let (ledger, route, now) = (&shared.commands.ledger, DirectRouteTarget::Remote, Utc::now().timestamp_millis());
    let recipients = ledger.unsent_recipients(route, now)?;
    if recipients.is_empty() || !shared.direct_bridge.is_remote_connected() {
        return Ok(None);
    }
    for recipient in recipients {
        let mut mailboxes = shared.commands.outbox.mailboxes.lock().unwrap();
        let mailbox = mailboxes.entry(recipient.clone()).or_default();
        if !mailbox.has_room(Instant::now()) {
            continue;
        }
        // The latest first: somebody may still wait for that one.
        let unsent = ledger.unsent_results(route, &recipient, now, WINDOW + 1)?;
        let Some((id, result)) = unsent.into_iter().find(|(id, _)| !mailbox.in_flight.contains_key(id)) else { continue };
        mailbox.in_flight.insert(id, Instant::now());
        shared.send_raw_envelope_on(route, result);
        return Ok(Some(true));
    }
    Ok(Some(false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_full_mailbox_is_asked_by_one_result_at_a_time() {
        let mut mailbox = Mailbox::default();
        for id in ["a", "b", "c"] {
            assert!(mailbox.has_room(Instant::now()));
            mailbox.in_flight.insert(id.into(), Instant::now());
        }
        for id in ["a", "b", "c"] {
            mailbox.was_full(id, Instant::now());
        }
        assert_eq!(mailbox.full, 1);
        let mut asked = 0;
        for _ in 0..600 {
            if mailbox.has_room(Instant::now()) {
                asked += 1;
                mailbox.in_flight.insert("a".into(), Instant::now());
                assert!(!mailbox.has_room(Instant::now()));
                mailbox.was_full("a", Instant::now());
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        assert!((10..=16).contains(&asked), "{asked} in ten minutes");
    }

    #[test]
    fn a_device_that_comes_back_or_takes_one_gets_the_rest() {
        let outbox = ResultOutbox::default();
        let has_room = || outbox.mailboxes.lock().unwrap().get_mut("dev_a").unwrap().has_room(Instant::now());
        outbox.was_full("dev_a", "a");
        assert!(!has_room());
        outbox.device_online("dev_a");
        assert!(has_room());
        outbox.was_full("dev_a", "a");
        outbox.took(Some("dev_a"), "b");
        assert!(has_room());
    }
}
