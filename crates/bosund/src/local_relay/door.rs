//! The way of an app on this computer to the threads that this machine writes in the user's account
//! (docs/protocol.md §11.15.2). The account relay keeps everything; here goes only what this machine
//! writes and what the app asks of it, so both are there at once and also without a network.

use super::*;

/// Reads the sealed records of a thread after a position, with the position of each.
pub(crate) type ReadRecords = Arc<dyn Fn(&str, (u64, u64), usize) -> Vec<(u64, u64, String)> + Send + Sync>;

#[derive(Clone)]
pub(super) struct Door {
    pub(super) account: String,
    records: ReadRecords,
}

impl LocalRelayBroker {
    pub(crate) fn open_door(&self, account: &str, records: ReadRecords) {
        *self.door.lock().unwrap() = Some(Door { account: account.to_owned(), records });
    }

    /// The machine left the account. Nothing of it stays readable here.
    pub(crate) fn close_door(&self) {
        let Some(door) = self.door.lock().unwrap().take() else {
            return;
        };
        let conns: Vec<u64> = {
            let state = self.state.lock().unwrap();
            state.conns.iter().filter(|(_, conn)| conn.at_door).map(|(id, _)| *id).collect()
        };
        for conn in conns {
            self.close_conn(conn, 4401, "left");
        }
        let db = self.db.lock().unwrap();
        for table in ["local_relay_grants", "local_relay_discs", "local_relay_mailbox"] {
            if let Err(err) = db.execute(&format!("DELETE FROM {table} WHERE account = ?1"), [&door.account]) {
                warn!(error = %err, table, "failed to forget what the account told this machine");
            }
        }
    }

    pub(super) fn at_door(&self, conn_id: u64) -> bool {
        self.state.lock().unwrap().conns.get(&conn_id).is_some_and(|conn| conn.at_door)
    }

    pub(crate) fn has_app_at_door(&self, device: &str) -> bool {
        let state = self.state.lock().unwrap();
        state.conns.values().any(|conn| {
            conn.at_door && conn.external && !conn.closed && conn.mailbox_ready && conn.device.as_deref() == Some(device)
        })
    }

    pub(super) fn on_door(&self, conn_id: u64, t: &str, msg: &Value, raw: &str) {
        let from_machine = {
            let state = self.state.lock().unwrap();
            state.conns.get(&conn_id).is_some_and(|conn| !conn.external && conn.device.as_deref() == Some(&self.daemon.device))
        };
        match t {
            "devs" => self.on_devs(conn_id, msg),
            "discs" => self.on_discs(conn_id, msg),
            "ack" => self.on_ack(conn_id, msg),
            "grants" => self.on_door_grants(conn_id, msg),
            "sub" => self.on_door_sub(conn_id, msg),
            "unsub" => self.on_door_unsub(conn_id, msg),
            "cmd" => self.on_door_cmd(conn_id, msg, raw, from_machine),
            // Between an app and this machine only. The relay carries what is for others.
            "device_direct" if from_machine || msg["cmd"]["to"] == self.daemon.device.as_str() => {
                self.on_device_direct(conn_id, msg, raw);
            }
            "grant" if from_machine => self.on_grant(conn_id, msg, raw),
            "disc" if from_machine => self.on_disc(conn_id, msg, raw),
            "frm" if from_machine => self.on_frm(conn_id, msg, raw),
            // Everything else has its place at the account relay.
            _ => self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "unavailable", "id": msg.get("id") })),
        }
    }

    /// Positions here are not those of the account relay, so the app gets all grants that are here.
    fn on_door_grants(&self, conn_id: u64, msg: &Value) {
        let state = self.state.lock().unwrap();
        let Some(conn) = state.conns.get(&conn_id) else {
            return;
        };
        let (Some(account), Some(device)) = (conn.account.as_deref(), conn.device.as_deref()) else {
            return;
        };
        let grants = self.grants_of(account, device);
        for grant in &grants {
            conn.send_raw(grant);
        }
        conn.send_json(&json!({
            "v": PROTOCOL_VERSION, "t": "grants_end", "to": device, "count": grants.len(),
            "next": msg["after"].as_u64().unwrap_or(0), "more": false,
        }));
    }

    pub(crate) fn grants_of(&self, account: &str, device: &str) -> Vec<String> {
        let sql = "SELECT envelope FROM local_relay_grants WHERE account = ?1 AND recipient = ?2 ORDER BY n";
        let db = self.db.lock().unwrap();
        let read = db.prepare_cached(sql).and_then(|mut stmt| {
            stmt.query_map(params![account, device], |row| row.get(0))?.collect::<Result<Vec<String>, _>>()
        });
        read.unwrap_or_else(|err| {
            warn!(error = %err, "failed to read grants");
            Vec::new()
        })
    }

    /// Keeps a key that the account relay gave this machine, for a start without the relay. The reader
    /// verifies it.
    pub(crate) fn keep_grant(&self, grant: &Value) {
        let Ok(parsed) = parse_grant(grant) else {
            return;
        };
        if parsed.to != self.daemon.device {
            return;
        }
        let sql = "INSERT OR IGNORE INTO local_relay_grants (account, scope, key_id, recipient, author, envelope) \
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6)";
        let row = params![&parsed.account, &parsed.scope, &parsed.key, &parsed.to, &parsed.author, grant.to_string()];
        if let Err(err) = self.db.lock().unwrap().execute(sql, row) {
            warn!(error = %err, "failed to keep a key of the account");
        }
    }

    /// The number of the last inventory that this machine sent to the account.
    pub(crate) fn last_disc_seq(&self, account: &str) -> u64 {
        let sql = "SELECT seq FROM local_relay_discs WHERE account = ?1 AND author = ?2";
        let db = self.db.lock().unwrap();
        db.query_row(sql, params![account, self.daemon.device], |row| row.get::<_, i64>(0)).unwrap_or(0) as u64
    }

    fn on_door_sub(&self, conn_id: u64, msg: &Value) {
        let Some(door) = self.door.lock().unwrap().clone() else {
            return;
        };
        let mut state = self.state.lock().unwrap();
        let Some(conn) = state.conns.get_mut(&conn_id) else {
            return;
        };
        let Some(thread) = msg["thread"].as_str().filter(|thread| !thread.is_empty()) else {
            return conn.send_json(&json!({ "v": 0, "t": "error", "code": "invalid" }));
        };
        let after = (msg["epoch"].as_u64().unwrap_or(0), msg["after"].as_u64().unwrap_or(0));
        let mut sub = LocalSubscription { epoch: after.0, after: after.1, live: true, meta: false, resume: None };
        // An app that is connected to the relay too gets a long history from there.
        let is_long = msg["recent"] == true && (door.records)(thread, after, PAGE_SIZE).len() == PAGE_SIZE;
        let count = if is_long { skip_records(&door, thread, &mut sub) } else { send_records(conn, &door, thread, &mut sub) };
        conn.send_json(&json!({
            "v": PROTOCOL_VERSION, "t": "page_end", "thread": thread, "epoch": sub.epoch, "after": after.1,
            "count": count, "more": false, "head": Value::Null,
        }));
        conn.subs.insert(thread.to_owned(), sub);
    }

    fn on_door_unsub(&self, conn_id: u64, msg: &Value) {
        let mut state = self.state.lock().unwrap();
        if let (Some(conn), Some(thread)) = (state.conns.get_mut(&conn_id), msg["thread"].as_str()) {
            conn.subs.remove(thread);
        }
    }

    /// Sends the records that `thread` got since to everybody who reads it.
    pub(crate) fn thread_grew(&self, thread: &str) {
        let Some(door) = self.door.lock().unwrap().clone() else {
            return;
        };
        let mut state = self.state.lock().unwrap();
        for conn in state.conns.values_mut().filter(|conn| conn.at_door) {
            if let Some(mut sub) = conn.subs.remove(thread) {
                send_records(conn, &door, thread, &mut sub);
                conn.subs.insert(thread.to_owned(), sub);
            }
        }
    }

    /// A command to this machine is kept until it is done. A result goes to an app that is here now; the
    /// account relay has it for all others.
    fn on_door_cmd(&self, conn_id: u64, msg: &Value, raw: &str, from_machine: bool) {
        if from_machine {
            let to = msg["to"].as_str().unwrap_or_default();
            let state = self.state.lock().unwrap();
            let is_here = |conn: &PeerConn| conn.at_door && !conn.closed && conn.device.as_deref() == Some(to);
            if !state.conns.values().any(is_here) {
                return;
            }
        } else if msg["to"] != self.daemon.device.as_str() {
            return self.send_to(conn_id, &json!({ "v": 0, "t": "error", "code": "unavailable", "id": msg.get("id") }));
        }
        self.on_cmd(conn_id, msg, raw);
    }
}

fn send_records(conn: &PeerConn, door: &Door, thread: &str, sub: &mut LocalSubscription) -> usize {
    let mut count = 0;
    loop {
        let records = (door.records)(thread, (sub.epoch, sub.after), PAGE_SIZE);
        for (epoch, seq, raw) in &records {
            conn.send_raw(raw);
            (sub.epoch, sub.after) = (*epoch, *seq);
        }
        count += records.len();
        if records.len() < PAGE_SIZE {
            return count;
        }
    }
}

fn skip_records(door: &Door, thread: &str, sub: &mut LocalSubscription) -> usize {
    while let Some((epoch, seq, _)) = (door.records)(thread, (sub.epoch, sub.after), PAGE_SIZE).last() {
        (sub.epoch, sub.after) = (*epoch, *seq);
    }
    0
}
