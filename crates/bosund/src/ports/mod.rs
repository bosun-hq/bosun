//! Forwards the development servers that a thread's agent started to a client, and previews them (protocol §5.8 and
//! §5.8.1, `apps/bosund/src/ports/service.ts`). Off until a client turns it on for the machine, or `BOSUN_DEV_PORTS=1`.

mod engine;
mod stream;
mod system;
mod wire;

use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch};
use tracing::info;

use crate::crypto::DeviceIdentity;
use crate::identity_ext::DeviceList;
use crate::terminal::terminal_handle as port_handle;
pub(crate) use engine::{handle_set, inventory, observe, receive, start, EngineHost};
use stream::{Command, StreamHooks};
use system::Listener;
pub(crate) use system::{capture_launch, Launch};
use wire::{Body, Opened, Request};

const SCAN_INTERVAL: Duration = Duration::from_secs(3);
const REQUEST_MS: i64 = 10_000;
const STREAM_MS: i64 = 10 * 60_000;
const MAX_LISTENERS: usize = 32;
const MAX_STREAMS: usize = 8;
const MAX_CLIENT_STREAMS: usize = 2;
const MAX_RECENT_REQUESTS: usize = 256;
const MAX_OFFERS: usize = 256;
const MAX_PREVIEWS: usize = 8;
const MAX_RETAINED_PREVIEWS: usize = 256;
const PEER_PROOF: Duration = Duration::from_secs(2);
const PEER_PROOF_RETRY: Duration = Duration::from_millis(100);

/// The connection a message came over. Offers, leases and streams stay on theirs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Route {
    LocalRelay,
    /// An app on this computer that works in the machine's account (`account_door`).
    Door,
    Relay,
    Private,
}

/// What a client's thread id stands for on this machine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Target {
    Unknown,
    Scratch,
    /// The thread's own id. A client of the account may know it by another.
    Thread(String),
}

/// What the ports need from the rest of the daemon.
pub(crate) trait Host: Send + Sync + 'static {
    fn now(&self) -> i64;
    fn target(&self, thread: &str) -> Target;
    fn launches(&self) -> Vec<Launch>;
    /// Whether the thread's project is being removed.
    fn closing(&self, thread: &str) -> bool;
    fn send(&self, route: Route, device: &str, text: &str) -> bool;
}

#[derive(Clone)]
struct Offer {
    client: String,
    /// As the client names it.
    thread: String,
    own_thread: String,
    route: Route,
    expires_at: i64,
    listener: Listener,
}

struct Preview {
    offer: Offer,
    id: String,
    /// The handle of the offer it started from.
    listener: String,
    expires_at: i64,
    closed: bool,
    reply_id: Option<String>,
}

struct Stream {
    offer: Offer,
    handle: String,
    preview: Option<String>,
    /// Our side of the connection, once the client was told of the stream.
    local_port: Option<u16>,
    commands: mpsc::UnboundedSender<Command>,
}

#[derive(Default)]
struct State {
    listeners: HashMap<String, Vec<Listener>>,
    offers: HashMap<String, Offer>,
    previews: HashMap<String, Preview>,
    streams: HashMap<String, Stream>,
    /// Requests seen, by client and id, until they expire.
    seen: HashMap<(String, String), i64>,
    stopping: HashSet<u32>,
    selected: HashMap<String, Route>,
    stopped: bool,
}

impl State {
    fn close_stream(&mut self, id: &str, notify: bool) {
        if let Some(stream) = self.streams.remove(id) {
            let _ = stream.commands.send(Command::Close { notify });
        }
    }

    fn close_streams(&mut self, notify: bool, matches: impl Fn(&Stream) -> bool) {
        let ids: Vec<String> = self.streams.iter().filter(|(_, stream)| matches(stream)).map(|(id, _)| id.clone()).collect();
        for id in ids {
            self.close_stream(&id, notify);
        }
    }

    fn close_previews(&mut self, notify: bool, matches: impl Fn(&Preview) -> bool) {
        let open = self.previews.iter_mut().filter(|(_, preview)| !preview.closed && matches(preview));
        let ids: Vec<String> = open
            .map(|(id, preview)| {
                preview.closed = true;
                id.clone()
            })
            .collect();
        self.close_streams(notify, |stream| stream.preview.as_ref().is_some_and(|preview| ids.contains(preview)));
    }
}

pub(crate) struct Ports<H> {
    host: H,
    identity: DeviceIdentity,
    list: Arc<Mutex<DeviceList>>,
    state: Mutex<State>,
    on: watch::Sender<bool>,
}

impl<H: Host> Ports<H> {
    fn new(host: H, identity: DeviceIdentity, list: Arc<Mutex<DeviceList>>) -> Arc<Self> {
        Arc::new(Self { host, identity, list, state: Mutex::default(), on: watch::Sender::new(true) })
    }

    pub(crate) fn has_tunnel(&self, thread: &str) -> bool {
        self.state.lock().unwrap().streams.values().any(|stream| stream.offer.own_thread == thread)
    }

    pub(crate) fn has_preview(&self, thread: &str) -> bool {
        let now = self.host.now();
        let state = self.state.lock().unwrap();
        state.previews.values().any(|p| p.offer.own_thread == thread && !p.closed && p.expires_at > now)
    }

    pub(crate) fn is_on(&self) -> bool {
        *self.on.borrow()
    }

    fn set_on(&self, on: bool) {
        if self.on.send_replace(on) == on {
            return;
        }
        if on {
            self.state.lock().unwrap().stopped = false;
        } else {
            self.stop();
        }
    }

    pub(crate) fn stop(&self) {
        let mut state = self.state.lock().unwrap();
        state.close_streams(false, |_| true);
        *state = State { stopped: true, ..State::default() };
    }

    /// Ends what a client opened over a connection that closed or was replaced. `None` stands for every client.
    pub(crate) fn connection_changed(&self, device: Option<&str>, route: Route) {
        let mut state = self.state.lock().unwrap();
        let matches = |offer: &Offer| offer.route == route && device.is_none_or(|device| device == offer.client);
        state.offers.retain(|_, offer| !matches(offer));
        state.close_previews(false, |preview| matches(&preview.offer));
        state.close_streams(false, |stream| matches(&stream.offer));
        state.selected.retain(|client, selected| *selected != route || device.is_some_and(|device| device != client));
    }

    pub(crate) fn undelivered(&self, id: &str) {
        let mut state = self.state.lock().unwrap();
        state.close_previews(false, |preview| preview.reply_id.as_deref() == Some(id));
        for stream in state.streams.values() {
            let _ = stream.commands.send(Command::Undelivered(id.to_owned()));
        }
    }

    fn is_client(&self, device: &str) -> bool {
        let list = self.list.lock().unwrap();
        !list.frozen()
            && list.require_active(device, Some(crate::crypto::DeviceRole::Client)).is_ok()
            && list.is_active(&self.identity.device)
    }

    fn authorized(&self, state: &State, client: &str, thread: &str) -> bool {
        !state.stopped && self.is_client(client) && matches!(self.host.target(thread), Target::Thread(_))
    }

    fn listens(&self, state: &State, offer: &Offer) -> bool {
        self.host.launches().iter().any(|launch| launch.thread == offer.own_thread && offer.listener.launched_by(launch))
            && state.listeners.get(&offer.own_thread).is_some_and(|rows| rows.iter().any(|row| row.same(&offer.listener)))
    }

    fn current(&self, state: &State, offer: &Offer) -> bool {
        offer.expires_at > self.host.now() && self.listens(state, offer)
    }

    fn preview_runs(&self, state: &State, preview: &Preview) -> bool {
        !preview.closed && preview.expires_at > self.host.now() && self.listens(state, &preview.offer)
    }

    fn stream_allowed(&self, state: &State, id: &str) -> bool {
        let Some(Stream { offer, preview, .. }) = state.streams.get(id) else { return false };
        let selected = state.selected.get(&offer.client) == Some(&offer.route);
        let leased = preview.as_ref().is_none_or(|id| state.previews.get(id).is_some_and(|p| self.preview_runs(state, p)));
        selected && leased && self.listens(state, offer) && self.authorized(state, &offer.client, &offer.thread)
    }

    fn prune(&self, state: &mut State) {
        let now = self.host.now();
        state.seen.retain(|_, expiry| *expiry > now);
        state.offers.retain(|_, offer| offer.expires_at > now);
        state.close_previews(false, |preview| preview.expires_at <= now);
        state.previews.retain(|_, preview| preview.expires_at > now);
    }

    /// Ends what a removed client, a changed thread or a gone listener leaves behind.
    fn recheck(&self, state: &mut State) {
        let gone: Vec<String> = state
            .offers
            .iter()
            .filter(|(_, offer)| !self.current(state, offer))
            .map(|(id, _)| id.clone())
            .collect();
        state.offers.retain(|id, _| !gone.contains(id));
        let lost: Vec<String> = state
            .previews
            .iter()
            .filter(|(_, p)| !self.preview_runs(state, p) || !self.authorized(state, &p.offer.client, &p.offer.thread))
            .map(|(id, _)| id.clone())
            .collect();
        for id in lost {
            state.close_previews(false, |preview| preview.id == id);
        }
        let ended: Vec<String> = state.streams.keys().filter(|id| !self.stream_allowed(state, id)).cloned().collect();
        for id in ended {
            state.close_stream(&id, false);
        }
    }

    async fn refresh(self: &Arc<Self>) {
        self.prune(&mut self.state.lock().unwrap());
        let launches = self.host.launches();
        let found = tokio::task::spawn_blocking(move || system::discover(&launches)).await;
        let mut found = found.ok().and_then(Result::ok).unwrap_or_default();
        let mut holders: HashMap<(IpAddr, u16), usize> = HashMap::new();
        for row in found.values().flatten() {
            *holders.entry((row.address, row.port)).or_default() += 1;
        }
        for rows in found.values_mut() {
            rows.retain(|row| holders[&(row.address, row.port)] == 1);
            rows.sort_by_key(|row| row.port);
            rows.truncate(MAX_LISTENERS);
        }
        let started: Vec<(String, Listener, u16)> = {
            let mut state = self.state.lock().unwrap();
            if state.stopped {
                return;
            }
            state.listeners = found;
            self.recheck(&mut state);
            let ports = state.streams.iter().filter_map(|(id, s)| Some((id.clone(), s.offer.listener.clone(), s.local_port?)));
            ports.collect()
        };
        for (id, listener, port) in started {
            if !verify(listener, Some(port)).await {
                self.state.lock().unwrap().close_stream(&id, true);
            }
        }
    }

    fn send(&self, route: Route, client: &str, body: Value) -> Option<String> {
        let id = format!("tun_{}", port_handle());
        let text = wire::build(&self.list.lock().unwrap(), &self.identity, client, body, &id)?;
        self.host.send(route, client, &text).then_some(id)
    }

    pub(crate) fn receive(self: &Arc<Self>, raw: &Value, route: Route) {
        let opened = wire::open(raw, &mut self.list.lock().unwrap(), &self.identity);
        let (id, sender, thread, body) = match opened {
            Some(Opened::Message { id, sender, thread, body }) => (id, sender, thread, body),
            Some(Opened::BadFrame { sender, thread, listener, stream }) => {
                let mut state = self.state.lock().unwrap();
                if self.stream_of(&state, &stream, &sender, &thread, &listener, route).is_some() {
                    state.close_stream(&stream, true);
                }
                return;
            }
            None => return,
        };
        let details = body == Body::Details;
        let request = match body {
            Body::Stream { listener, stream, frame } => {
                let state = self.state.lock().unwrap();
                if let Some(stream) = self.stream_of(&state, &stream, &sender, &thread, &listener, route) {
                    let _ = stream.commands.send(Command::Frame(frame));
                }
                return;
            }
            Body::List | Body::Details => None,
            Body::Request { request, target, expires_at } => Some((request, target, expires_at)),
        };
        let asked = Asked { ports: Arc::clone(self), id, client: sender, thread, route, preview: request.as_ref().is_some_and(|r| r.0.is_preview()) };
        let mut state = self.state.lock().unwrap();
        if state.stopped {
            return;
        }
        self.prune(&mut state);
        let key = (asked.client.clone(), asked.id.clone());
        if state.seen.contains_key(&key) {
            return;
        }
        let now = self.host.now();
        let own_thread = match self.host.target(&asked.thread) {
            Target::Thread(own) if self.is_client(&asked.client) => own,
            Target::Scratch if matches!(request, Some((Request::PreviewStart, ..))) => return asked.fail("unavailable"),
            _ => return asked.fail("denied"),
        };
        let Some((request, target, expires_at)) = request else {
            if state.seen.len() < MAX_RECENT_REQUESTS {
                state.seen.insert(key, now + REQUEST_MS);
                self.list(&mut state, &asked, own_thread, details);
            }
            return;
        };
        if expires_at <= now || expires_at - now > REQUEST_MS {
            return asked.fail("stale");
        }
        if state.seen.len() >= MAX_RECENT_REQUESTS {
            return asked.fail("busy");
        }
        state.seen.insert(key, expires_at);
        if self.host.closing(&own_thread) {
            return asked.fail("unavailable");
        }
        if matches!(request, Request::PreviewConnect | Request::PreviewClose) {
            let Some(preview) = state.previews.get(&target) else { return asked.fail("stale") };
            let selected = state.selected.get(&asked.client) == Some(&route);
            if !asked.made(&preview.offer) || !selected {
                return asked.fail("denied");
            }
            if request == Request::PreviewClose {
                state.close_previews(true, |preview| preview.id == target);
                asked.reply(json!({ "closed": true }));
            } else if !self.preview_runs(&state, preview) {
                asked.fail("stale");
            } else {
                let offer = preview.offer.clone();
                let listener = preview.listener.clone();
                let lease = Some((target, preview.expires_at));
                self.open(&mut state, asked, offer, listener, expires_at, lease);
            }
            return;
        }
        let Some(offer) = state.offers.get(&target).filter(|offer| asked.made(offer) && self.current(&state, offer)).cloned() else {
            return asked.fail("denied");
        };
        // A list has no deadline and can't move a client to another connection. A signed operation proves that the
        // client received its offer here.
        if state.selected.insert(asked.client.clone(), route).is_some_and(|old| old != route) {
            let elsewhere = |offer: &Offer| offer.client == asked.client && offer.route != route;
            state.offers.retain(|_, offer| !elsewhere(offer));
            state.close_previews(false, |preview| elsewhere(&preview.offer));
            state.close_streams(false, |stream| elsewhere(&stream.offer));
        }
        match request {
            Request::PreviewStart => self.start_preview(&mut state, &asked, offer, target),
            Request::Open => self.open(&mut state, asked, offer, target, expires_at, None),
            _ => self.stop_listener(&mut state, asked, offer, target, expires_at),
        }
    }

    fn stream_of<'a>(&self, state: &'a State, id: &str, client: &str, thread: &str, handle: &str, route: Route) -> Option<&'a Stream> {
        let stream = state.streams.get(id)?;
        let Offer { client: own, thread: named, route: over, .. } = &stream.offer;
        (own == client && named == thread && *over == route && stream.handle == handle && stream.local_port.is_some()).then_some(stream)
    }

    fn list(&self, state: &mut State, asked: &Asked<H>, own_thread: String, details: bool) {
        let rows = state.listeners.get(&own_thread).cloned().unwrap_or_default();
        let mut listeners = Vec::new();
        for row in rows {
            let known = state.offers.iter().find(|(_, offer)| asked.made(offer) && offer.listener.same(&row));
            let (handle, expires_at) = match known {
                Some((handle, offer)) => (handle.clone(), offer.expires_at),
                None if state.offers.len() >= MAX_OFFERS => break,
                None => {
                    let offer = Offer {
                        client: asked.client.clone(),
                        thread: asked.thread.clone(),
                        own_thread: own_thread.clone(),
                        route: asked.route,
                        expires_at: self.host.now() + REQUEST_MS,
                        listener: row.clone(),
                    };
                    if !self.current(state, &offer) {
                        continue;
                    }
                    let (handle, expires_at) = (port_handle(), offer.expires_at);
                    state.offers.insert(handle.clone(), offer);
                    (handle, expires_at)
                }
            };
            let process = details.then(|| system::name(&row.owner)).flatten();
            listeners.push((row.port, handle, expires_at, process.map(|name| (name, row.owner.pid))));
        }
        listeners.sort();
        let listener = |(port, handle, at, process): (u16, String, i64, Option<(String, u32)>)| {
            let mut entry = json!({ "listener": handle, "port": port, "expiresAt": at });
            if let Some((name, pid)) = process {
                entry["process"] = json!({ "name": name, "pid": pid });
            }
            entry
        };
        let listeners: Vec<Value> = listeners.into_iter().map(listener).collect();
        asked.reply(json!({ "listeners": listeners }));
    }

    fn start_preview(&self, state: &mut State, asked: &Asked<H>, offer: Offer, handle: String) {
        let family = if offer.listener.address.is_ipv4() { "ipv4" } else { "ipv6" };
        let active: Vec<&Preview> = state.previews.values().filter(|preview| self.preview_runs(state, preview)).collect();
        if state.previews.len() >= MAX_RETAINED_PREVIEWS
            || active.len() >= MAX_PREVIEWS
            || active.iter().any(|preview| preview.offer.client == asked.client)
        {
            return asked.fail("busy");
        }
        let id = port_handle();
        let expires_at = self.host.now() + STREAM_MS;
        let reply_id = asked.reply(json!({
            "preview": { "id": id, "listener": handle, "expiresAt": expires_at, "hostFamily": family }
        }));
        if reply_id.is_some() {
            info!(device = %asked.client, thread = %asked.thread, outcome = "started", "development preview");
        }
        let closed = reply_id.is_none();
        state.previews.insert(id.clone(), Preview { offer, listener: handle, id, expires_at, closed, reply_id });
    }

    fn stop_listener(self: &Arc<Self>, state: &mut State, asked: Asked<H>, offer: Offer, handle: String, deadline: i64) {
        let group = offer.listener.group();
        if state.stopping.len() >= MAX_STREAMS || !state.stopping.insert(group) {
            return asked.fail("busy");
        }
        let ports = Arc::clone(self);
        tokio::spawn(async move {
            let (checker, listener, client) = (Arc::clone(&ports), offer.listener.clone(), asked.client.clone());
            let thread = asked.thread.clone();
            let stopped = tokio::task::spawn_blocking(move || {
                let still_asked = || {
                    let state = checker.state.lock().unwrap();
                    checker.host.now() < deadline
                        && state.offers.get(&handle).is_some_and(|offer| checker.current(&state, offer))
                        && checker.authorized(&state, &client, &thread)
                };
                system::stop_group(&listener, still_asked, |listener| system::verify(listener, None))
            });
            let stopped = stopped.await.unwrap_or(false);
            let mut state = ports.state.lock().unwrap();
            state.stopping.remove(&group);
            if state.selected.get(&asked.client) != Some(&asked.route) {
                return;
            }
            if !stopped {
                return asked.fail("unavailable");
            }
            state.close_previews(true, |preview| preview.offer.listener.same(&offer.listener));
            state.close_streams(true, |stream| stream.offer.listener.same(&offer.listener));
            asked.reply(json!({ "stopped": true }));
        });
    }

    /// `lease` is the id and the expiry of the preview that connects.
    fn open(self: &Arc<Self>, state: &mut State, asked: Asked<H>, offer: Offer, handle: String, deadline: i64, lease: Option<(String, i64)>) {
        let own = state.streams.values().filter(|stream| stream.offer.client == asked.client).count();
        if state.streams.len() >= MAX_STREAMS || own >= MAX_CLIENT_STREAMS {
            return asked.fail("busy");
        }
        let id = port_handle();
        let now = self.host.now();
        let expires_at = lease.as_ref().map_or(i64::MAX, |(_, at)| *at).min(now + STREAM_MS);
        let deadline = deadline.min(lease.as_ref().map_or(offer.expires_at, |(_, at)| *at));
        let (commands, receiver) = mpsc::unbounded_channel();
        let stream = Stream { offer: offer.clone(), handle: handle.clone(), preview: lease.map(|(id, _)| id), local_port: None, commands };
        state.streams.insert(id.clone(), stream);
        let ports = Arc::clone(self);
        tokio::spawn(async move {
            let opened = ports.connect(&id, &offer, &handle, deadline).await;
            let socket = {
                let mut state = ports.state.lock().unwrap();
                let Some((socket, port)) = opened.filter(|_| ports.may_open(&state, &id, &handle, deadline)) else {
                    state.close_stream(&id, false);
                    if state.selected.get(&asked.client) == Some(&asked.route) {
                        asked.fail("stale");
                    }
                    return;
                };
                let Some(reply) = asked.reply(json!({ "stream": { "id": id, "listener": handle, "expiresAt": expires_at } })) else {
                    return state.close_stream(&id, false);
                };
                if let Some(stream) = state.streams.get_mut(&id) {
                    stream.local_port = Some(port);
                }
                (socket, reply)
            };
            let (allowed, sender, own) = (Arc::clone(&ports), Arc::clone(&ports), id.clone());
            let frame = json!({ "op": "port_stream", "thread": asked.thread, "listener": handle, "stream": id });
            let hooks = StreamHooks {
                authorized: Box::new(move || allowed.stream_allowed(&allowed.state.lock().unwrap(), &own)),
                send: Box::new(move |payload| {
                    let mut body = frame.clone();
                    body.as_object_mut()?.extend(payload.as_object()?.clone());
                    sender.send(asked.route, &asked.client, body)
                }),
            };
            let lifetime = Duration::from_millis(u64::try_from(expires_at - ports.host.now()).unwrap_or(0));
            stream::run(socket.0, socket.1, lifetime, hooks, receiver).await;
            ports.state.lock().unwrap().streams.remove(&id);
        });
    }

    fn may_open(&self, state: &State, id: &str, handle: &str, deadline: i64) -> bool {
        let offered = state.streams.get(id).is_some_and(|stream| {
            stream.preview.is_some() || state.offers.get(handle).is_some_and(|offer| self.current(state, offer))
        });
        offered && self.host.now() < deadline && self.stream_allowed(state, id)
    }

    /// Connects, and proves that the listener's own process took the connection.
    async fn connect(&self, id: &str, offer: &Offer, handle: &str, deadline: i64) -> Option<(TcpStream, u16)> {
        let listener = &offer.listener;
        let pending = || self.may_open(&self.state.lock().unwrap(), id, handle, deadline);
        if !verify(listener.clone(), None).await || !pending() {
            return None;
        }
        let left = Duration::from_millis(u64::try_from(deadline - self.host.now()).ok()?);
        let socket = tokio::time::timeout(left, TcpStream::connect((listener.address, listener.port))).await.ok()?.ok()?;
        let local = socket.local_addr().ok().filter(|local| local.ip() == listener.address)?;
        // On Linux a deferred accept may not expose the server-side socket until a TCP retransmission. Never send data
        // to trigger acceptance.
        let started = Instant::now();
        while pending() && started.elapsed() < PEER_PROOF {
            if verify(listener.clone(), Some(local.port())).await {
                return (started.elapsed() < PEER_PROOF).then_some((socket, local.port()));
            }
            tokio::time::sleep(PEER_PROOF_RETRY).await;
        }
        None
    }
}

async fn verify(listener: Listener, peer: Option<u16>) -> bool {
    tokio::task::spawn_blocking(move || system::verify(&listener, peer)).await.unwrap_or(false)
}

/// One request of a client, with what its answer needs.
struct Asked<H> {
    ports: Arc<Ports<H>>,
    id: String,
    client: String,
    thread: String,
    route: Route,
    preview: bool,
}

impl<H: Host> Asked<H> {
    fn made(&self, offer: &Offer) -> bool {
        offer.client == self.client && offer.thread == self.thread && offer.route == self.route
    }

    fn reply(&self, mut answer: Value) -> Option<String> {
        answer.as_object_mut()?.extend([
            ("op".to_owned(), json!("port_reply")),
            ("thread".to_owned(), json!(self.thread)),
            ("replyTo".to_owned(), json!(self.id)),
        ]);
        self.ports.send(self.route, &self.client, answer)
    }

    fn fail(&self, error: &str) {
        if self.preview && error == "denied" {
            info!(device = %self.client, thread = %self.thread, outcome = "denied", "development preview");
        }
        self.reply(json!({ "error": error }));
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests;
