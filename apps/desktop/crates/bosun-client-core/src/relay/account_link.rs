//! The connection of a signed-in app. This computer's daemon is reached over its socket and through the
//! account relay at the same time (protocol §11.15.2): what goes to it takes the socket, and what it
//! writes comes on both ways, so the first one counts. Without the socket everything takes the relay;
//! without the relay this computer stays usable. The engine sees one connection.

use std::collections::{HashMap, HashSet, VecDeque};
use std::time::Instant;

use tokio::sync::Notify;

use super::*;

/// How long the relay may take before this computer is shown without it.
const RELAY_GRACE: Duration = Duration::from_secs(2);
const RETRY_AT_ONCE_AFTER: Duration = Duration::from_secs(1);
const REMEMBERED: usize = 4096;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Way {
    Relay,
    Socket,
}

enum Step {
    Out(RelayOutbound),
    Relay(RelayEvent),
    Opened { machine: String, tx: mpsc::UnboundedSender<RelayOutbound> },
    Socket(RelayWireMessage),
    Closed,
    /// The relay had its time.
    Waited,
}

/// The last ids that passed.
#[derive(Default)]
struct Recent {
    known: HashMap<String, Way>,
    order: VecDeque<String>,
}

impl Recent {
    /// Returns false for one that was here before.
    fn add(&mut self, id: String, way: Way) -> bool {
        if self.known.contains_key(&id) {
            return false;
        }
        self.known.insert(id.clone(), way);
        self.order.push_back(id);
        if self.order.len() > REMEMBERED
            && let Some(oldest) = self.order.pop_front()
        {
            self.known.remove(&oldest);
        }
        true
    }
}

struct Socket {
    machine: String,
    tx: mpsc::UnboundedSender<RelayOutbound>,
}

struct Link {
    events: mpsc::Sender<RelayEvent>,
    relay: mpsc::UnboundedSender<RelayOutbound>,
    retry_socket: Arc<Notify>,
    device: String,
    socket: Option<Socket>,
    /// Who is online at the relay, while it is connected.
    online: Option<HashSet<String>>,
    /// The last try to reach the relay failed.
    relay_failed: bool,
    /// What the engine works with now.
    shown: Option<Way>,
    /// Followed threads with the position the engine has.
    threads: HashMap<String, (Option<u64>, Option<u64>)>,
    /// Commands that the daemon has not taken yet.
    sent: VecDeque<(String, Value)>,
    commands: Recent,
    frames: Recent,
}

/// Connects to the account relay and to the daemon at `socket_path`.
pub fn spawn_account_link(
    config: RelayClientConfig,
    socket_path: PathBuf,
) -> Result<(RelayHandle, mpsc::Receiver<RelayEvent>), RelayError> {
    let (account, identity) = (config.account_id.clone(), config.identity.clone());
    let backoff = config.backoff.clone();
    let timeout = config.handshake_timeout;
    let (relay, mut relay_events) = RelayClient::spawn(config)?;
    let (out_tx, mut out_rx) = mpsc::channel::<RelayOutbound>(128);
    let (events, event_rx) = mpsc::channel::<RelayEvent>(256);
    let (shut_tx, shut_rx) = watch::channel(false);
    let retry_socket = Arc::new(Notify::new());

    let (step_tx, mut steps) = mpsc::channel::<Step>(256);
    let to_relay = forward(relay.outbound.clone());
    let mut link = Link {
        events,
        relay: to_relay,
        retry_socket: Arc::clone(&retry_socket),
        device: identity.device.clone(),
        socket: None,
        online: None,
        relay_failed: false,
        shown: None,
        threads: HashMap::new(),
        sent: VecDeque::new(),
        commands: Recent::default(),
        frames: Recent::default(),
    };

    let from_relay = step_tx.clone();
    tokio::spawn(async move {
        while let Some(event) = relay_events.recv().await {
            if from_relay.send(Step::Relay(event)).await.is_err() {
                return;
            }
        }
    });
    tokio::spawn(keep_socket(
        socket_path, account, identity, backoff, timeout, retry_socket, step_tx.clone(), shut_rx.clone(),
    ));
    let mut shut_rx = shut_rx;
    tokio::spawn(async move {
        loop {
            let step = tokio::select! {
                _ = shut_rx.changed() => break,
                out = out_rx.recv() => match out {
                    Some(out) => Step::Out(out),
                    None => break,
                },
                Some(step) = steps.recv() => step,
            };
            if let Step::Opened { .. } = &step {
                let waited = step_tx.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(RELAY_GRACE).await;
                    let _ = waited.send(Step::Waited).await;
                });
            }
            if link.step(step).await.is_none() {
                break;
            }
        }
        relay.close();
    });

    Ok((RelayHandle { outbound: out_tx, shutdown: Arc::new(RelayShutdownGuard { shutdown: shut_tx }) }, event_rx))
}

/// Never blocks the sender: one way must not wait for the other.
fn forward(to: mpsc::Sender<RelayOutbound>) -> mpsc::UnboundedSender<RelayOutbound> {
    let (tx, mut rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Some(message) = rx.recv().await {
            if to.send(message).await.is_err() {
                return;
            }
        }
    });
    tx
}

#[allow(clippy::too_many_arguments)]
async fn keep_socket(
    path: PathBuf,
    account: String,
    identity: DeviceIdentity,
    backoff: BackoffSchedule,
    timeout: Duration,
    retry: Arc<Notify>,
    steps: mpsc::Sender<Step>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut failures = 0;
    while !*shutdown.borrow() {
        let result = match open_local_session(&path, &account, &identity, timeout, true).await {
            Ok(session) => {
                let started = Instant::now();
                let (out_tx, mut out_rx) = mpsc::channel(128);
                let (event_tx, mut events) = mpsc::channel(256);
                let opened = Step::Opened { machine: session.machine.clone(), tx: forward(out_tx) };
                if steps.send(opened).await.is_err() {
                    return;
                }
                let pump = session.pump(&mut out_rx, &event_tx, &mut shutdown);
                tokio::pin!(pump);
                let result = loop {
                    tokio::select! {
                        result = &mut pump => break result,
                        Some(event) = events.recv() => {
                            if let RelayEvent::Message(message) = event
                                && steps.send(Step::Socket(message)).await.is_err()
                            {
                                return;
                            }
                        }
                    }
                };
                while let Ok(RelayEvent::Message(message)) = events.try_recv() {
                    let _ = steps.send(Step::Socket(message)).await;
                }
                if steps.send(Step::Closed).await.is_err() {
                    return;
                }
                if started.elapsed() >= STABLE_AFTER {
                    failures = 0;
                }
                result
            }
            Err(err) => Err(err),
        };
        let Err(err) = result else {
            return;
        };
        failures += 1;
        let delay = backoff.delay_for_attempt(failures);
        debug!(%err, failures, retry_ms = delay.as_millis() as u64, "no direct way to this computer's daemon");
        let sooner = async {
            tokio::time::sleep(RETRY_AT_ONCE_AFTER).await;
            retry.notified().await;
        };
        tokio::select! {
            _ = shutdown.changed() => return,
            _ = tokio::time::sleep(delay) => {}
            // Somebody came online: it may be this computer's daemon, which has just joined.
            _ = sooner => {}
        }
    }
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

impl Link {
    /// Returns None once the engine is gone.
    async fn step(&mut self, step: Step) -> Option<()> {
        match step {
            Step::Out(message) => self.send(message).await,
            Step::Relay(event) => self.on_relay(event).await,
            Step::Socket(message) => self.on_message(Way::Socket, message).await,
            Step::Waited => {
                if self.shown.is_none() && self.socket.is_some() {
                    return self.show_this_computer().await;
                }
                Some(())
            }
            Step::Opened { machine, tx } => {
                self.socket = Some(Socket { machine: machine.clone(), tx });
                match self.shown {
                    Some(_) => {
                        for (thread, position) in &self.threads {
                            self.to_socket(self.request(thread, *position));
                        }
                        let known = self.online.as_ref().is_some_and(|online| online.contains(&machine));
                        if known { Some(()) } else { self.presence(machine, true).await }
                    }
                    None if self.relay_failed => self.show_this_computer().await,
                    None => Some(()),
                }
            }
            Step::Closed => self.on_socket_closed().await,
        }
    }

    async fn emit(&self, event: RelayEvent) -> Option<()> {
        self.events.send(event).await.ok()
    }

    async fn presence(&self, device: String, online: bool) -> Option<()> {
        self.emit(RelayEvent::Message(RelayWireMessage::Presence { device, online })).await
    }

    fn to_socket(&self, message: RelayOutbound) -> bool {
        self.socket.as_ref().is_some_and(|socket| socket.tx.send(message).is_ok())
    }

    fn to_relay(&self, message: RelayOutbound) {
        if self.online.is_some() {
            let _ = self.relay.send(message);
        }
    }

    fn is_this_computer(&self, device: &str) -> bool {
        self.socket.as_ref().is_some_and(|socket| socket.machine == device)
    }

    /// Goes on with this computer alone.
    async fn show_this_computer(&mut self) -> Option<()> {
        let machine = self.socket.as_ref()?.machine.clone();
        self.shown = Some(Way::Socket);
        self.threads.clear();
        self.emit(RelayEvent::Connected {
            device: self.device.clone(),
            online: vec![machine],
            meta_resume: false,
            thread_delete: false,
            stores_files: false,
            server_away: true,
        })
        .await
    }

    async fn on_relay(&mut self, event: RelayEvent) -> Option<()> {
        match event {
            RelayEvent::Connecting { .. } if self.shown.is_some() => Some(()),
            RelayEvent::Connecting { .. } => self.emit(event).await,
            RelayEvent::Connected { device, mut online, meta_resume, thread_delete, stores_files, server_away } => {
                self.online = Some(online.iter().cloned().collect());
                self.relay_failed = false;
                if let Some(socket) = &self.socket
                    && !online.contains(&socket.machine)
                {
                    online.push(socket.machine.clone());
                }
                self.shown = Some(Way::Relay);
                self.threads.clear();
                self.retry_socket.notify_one();
                self.emit(RelayEvent::Connected { device, online, meta_resume, thread_delete, stores_files, server_away }).await
            }
            RelayEvent::Disconnected { .. } => {
                let was_connected = self.online.take().is_some();
                self.relay_failed = true;
                match self.shown {
                    Some(Way::Socket) if !was_connected => Some(()),
                    _ if self.socket.is_some() => self.show_this_computer().await,
                    _ => {
                        self.shown = None;
                        self.emit(event).await
                    }
                }
            }
            RelayEvent::Message(message) => self.on_message(Way::Relay, message).await,
            // This device is out of the account, so the way over the socket ends with it.
            RelayEvent::Refused { .. } => {
                self.emit(event).await?;
                None
            }
        }
    }

    async fn on_socket_closed(&mut self) -> Option<()> {
        let Some(socket) = self.socket.take() else {
            return Some(());
        };
        if let Some(online) = &self.online {
            // The daemon recognizes one that it did take.
            for (_, command) in std::mem::take(&mut self.sent) {
                self.to_relay(RelayOutbound::Raw(command));
            }
            if !online.contains(&socket.machine) {
                return self.presence(socket.machine, false).await;
            }
            return Some(());
        }
        // Without both ways the engine sends again what it still waits for, once one of them is back.
        self.sent.clear();
        if self.shown.take().is_some() {
            self.emit(RelayEvent::Disconnected { reason: "the daemon stopped".into(), next_retry_ms: 0 }).await?;
        }
        Some(())
    }

    async fn on_message(&mut self, way: Way, message: RelayWireMessage) -> Option<()> {
        match &message {
            RelayWireMessage::Record { thread, epoch, seq, .. } => {
                if let Some(position) = self.threads.get_mut(thread)
                    && (*epoch, *seq) == (position.0.unwrap_or(0), position.1.unwrap_or(0) + 1)
                {
                    *position = (Some(*epoch), Some(*seq));
                }
            }
            RelayWireMessage::Frame { envelope, .. } => {
                let signature = text(envelope, "sig");
                if !signature.is_empty() && !self.frames.add(signature.to_owned(), way) {
                    return Some(());
                }
            }
            RelayWireMessage::Command { envelope } => {
                let (from, id) = (text(envelope, "from"), text(envelope, "id"));
                if !self.commands.add(format!("{from} {id}"), way) {
                    let ack = RelayOutbound::Ack { v: 0, id: id.to_owned(), from: Some(from.to_owned()) };
                    match way {
                        Way::Relay => self.to_relay(ack),
                        Way::Socket => drop(self.to_socket(ack)),
                    }
                    return Some(());
                }
            }
            RelayWireMessage::Presence { device, online } if way == Way::Relay => {
                if let Some(known) = &mut self.online {
                    if *online { known.insert(device.clone()) } else { known.remove(device) };
                }
                if *online && self.socket.is_none() {
                    self.retry_socket.notify_one();
                }
                if !*online && self.is_this_computer(device) {
                    return Some(());
                }
            }
            RelayWireMessage::CmdAck { id, .. } | RelayWireMessage::Error { id: Some(id), .. } if way == Way::Socket => {
                self.sent.retain(|(sent, _)| sent != id);
            }
            // The relay has the whole account, so its lists and ends are the ones that count.
            RelayWireMessage::Presence { .. }
            | RelayWireMessage::PageEnd { .. }
            | RelayWireMessage::DevsEnd { .. }
            | RelayWireMessage::GrantsEnd { .. }
            | RelayWireMessage::DiscsEnd { .. }
            | RelayWireMessage::Error { .. }
                if way == Way::Socket && self.shown == Some(Way::Relay) =>
            {
                return Some(());
            }
            _ => {}
        }
        if self.shown.is_none() {
            return Some(());
        }
        self.emit(RelayEvent::Message(message)).await
    }

    async fn send(&mut self, message: RelayOutbound) -> Option<()> {
        let alone = self.shown == Some(Way::Socket);
        match message {
            RelayOutbound::Raw(command) if command["t"] == "cmd" => {
                if self.is_this_computer(text(&command, "to")) {
                    let id = text(&command, "id").to_owned();
                    if self.to_socket(RelayOutbound::Raw(command.clone())) {
                        self.sent.push_back((id, command));
                        return Some(());
                    }
                }
                if alone {
                    let id = Some(text(&command, "id").to_owned());
                    let error = RelayWireMessage::Error { code: "offline".into(), message: "offline".into(), id };
                    return self.emit(RelayEvent::Message(error)).await;
                }
                self.to_relay(RelayOutbound::Raw(command));
            }
            // Nothing keeps a live message, so one without a way comes back at once.
            RelayOutbound::Raw(packet) if packet["t"] == "device_direct" => {
                let to = text(&packet["cmd"], "to");
                if self.is_this_computer(to) && self.to_socket(RelayOutbound::Raw(packet.clone())) {
                    return Some(());
                }
                if alone {
                    let id = Some(text(&packet["cmd"], "id").to_owned());
                    let error = RelayWireMessage::Error { code: "direct_unavailable".into(), message: String::new(), id };
                    return self.emit(RelayEvent::Message(error)).await;
                }
                self.to_relay(RelayOutbound::Raw(packet));
            }
            RelayOutbound::Ack { v, id, from } => {
                let key = format!("{} {id}", from.as_deref().unwrap_or_default());
                let ack = RelayOutbound::Ack { v, id, from };
                match self.commands.known.get(&key) {
                    Some(Way::Socket) => drop(self.to_socket(ack)),
                    _ => self.to_relay(ack),
                }
            }
            RelayOutbound::Sub { thread, epoch, after, .. } if alone => {
                self.follow(thread, (Some(epoch), Some(after)));
            }
            RelayOutbound::Sub { ref thread, epoch, after, .. } => {
                self.follow(thread.clone(), (Some(epoch), Some(after)));
                self.to_relay(message);
            }
            RelayOutbound::Raw(ref request) if request["t"] == "sub" => {
                let position = (request["epoch"].as_u64(), request["after"].as_u64());
                self.follow(text(request, "thread").to_owned(), position);
                self.to_relay(message);
            }
            RelayOutbound::Devs { .. } | RelayOutbound::Grants { .. } | RelayOutbound::Discs { .. } if alone => {
                self.to_socket(message);
            }
            RelayOutbound::Raw(ref request) if alone && text(request, "id").starts_with(BLOB_EXCHANGE_ID_PREFIX) => {
                let reply = json!({ "v": 0, "t": "rejected", "id": request["id"], "code": "offline" });
                return self.emit(RelayEvent::Message(RelayWireMessage::BlobReply(reply))).await;
            }
            // Without the relay, metadata waits in the engine.
            other => self.to_relay(other),
        }
        Some(())
    }

    fn follow(&mut self, thread: String, position: (Option<u64>, Option<u64>)) {
        self.to_socket(self.request(&thread, position));
        self.threads.insert(thread, position);
    }

    fn request(&self, thread: &str, (epoch, after): (Option<u64>, Option<u64>)) -> RelayOutbound {
        // The relay sends a long history better: it knows where the last snapshot is.
        let recent = self.shown == Some(Way::Relay);
        RelayOutbound::Raw(json!({
            "v": 0, "t": "sub", "thread": thread, "epoch": epoch.unwrap_or(0), "after": after.unwrap_or(0),
            "recent": recent,
        }))
    }
}
