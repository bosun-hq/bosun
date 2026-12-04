use super::*;

fn session() -> Arc<Session> {
    Session::start().unwrap()
}

fn socket(session: &Session) -> TcpStream {
    let socket = TcpStream::connect(&session.authority).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    socket
}

fn request(session: &Session, head: &str) -> TcpStream {
    let mut socket = socket(session);
    socket.write_all(head.as_bytes()).unwrap();
    socket
}

fn request_text(method: &str, host: &str, fields: &str) -> String {
    format!("{method} / HTTP/1.1\r\nHost: {host}\r\n{fields}\r\n")
}

fn text(mut socket: TcpStream) -> String {
    let mut result = String::new();
    socket.read_to_string(&mut result).unwrap();
    result
}

fn wait_for_active(session: &Session, count: usize) {
    let deadline = Instant::now() + Duration::from_secs(2);
    while session.active.lock().unwrap().len() != count {
        assert!(Instant::now() < deadline);
        thread::sleep(POLL);
    }
}

#[test]
fn loopback_only_and_fixed_host() {
    let session = session();
    let address: std::net::SocketAddr = session.authority.parse().unwrap();
    assert_eq!(address.ip(), Ipv4Addr::LOCALHOST);
    assert_ne!(address.port(), 0);
    for host in ["localhost:1234", "127.0.0.1:1", "external.test"] {
        let result = text(request(&session, &request_text("GET", host, "")));
        assert!(result.starts_with("HTTP/1.1 421 "));
    }
    session.stop();
    assert!(TcpStream::connect(address).is_err());
}

#[test]
fn rejects_body_upgrades_and_oversized_heads_before_dispatch() {
    let session = session();
    for (fields, code) in [
        ("Content-Length: 1\r\n", 400),
        ("Transfer-Encoding: chunked\r\n", 400),
        ("Upgrade: websocket\r\n", 501),
        ("Connection: keep-alive, Upgrade\r\n", 501),
    ] {
        let result = text(request(
            &session,
            &request_text("GET", &session.authority, fields),
        ));
        assert!(result.starts_with(&format!("HTTP/1.1 {code} ")));
    }
    let fields = "x-field: x\r\n".repeat(64);
    let head = request_text("GET", &session.authority, &fields);
    assert!(text(request(&session, &head)).starts_with("HTTP/1.1 431 "));
    assert!(session.incoming.blocking_lock().try_recv().is_err());
    session.stop();
}

#[test]
fn no_more_than_eight_open_connections_and_stop_cancels_all() {
    let session = session();
    let clients: Vec<_> = (0..MAX_CONNECTIONS).map(|_| socket(&session)).collect();
    wait_for_active(&session, MAX_CONNECTIONS);
    assert!(text(socket(&session)).starts_with("HTTP/1.1 503 "));
    session.stop();
    assert!(session.active.lock().unwrap().is_empty());
    for client in clients {
        assert!(text(client).is_empty());
    }
    assert!(
        session
            .respond(1, response(200, json!([]), vec![]).unwrap())
            .is_err()
    );
}

#[test]
fn publishes_exact_target_and_lowercase_headers_and_framed_response() {
    let session = session();
    let head = format!(
        "GET /foo?q=bar HTTP/1.1\r\nHost: {}\r\nX-Test: Two  Spaces \r\n\r\n",
        session.authority
    );
    let socket = request(&session, &head);
    let event = session.incoming.blocking_lock().blocking_recv().unwrap();
    assert_eq!(event["target"], "/foo?q=bar");
    assert_eq!(event["headers"][1], json!(["x-test", "Two  Spaces "]));
    let req = event["req"].as_u64().unwrap() as u32;
    let done = session.disconnected(req).unwrap();
    let response = response(
        200,
        json!([["content-type", "text/html"]]),
        b"demo".to_vec(),
    )
    .unwrap();
    session.respond(req, response).unwrap();
    let answer = text(socket);
    assert!(answer.contains("Content-Length: 4\r\n"));
    assert!(answer.ends_with("\r\n\r\ndemo"));
    wait_for_active(&session, 0);
    assert!(*done.borrow());
    session.stop();
}

#[test]
fn peer_disconnect_cancels_a_pending_response() {
    let session = session();
    let socket = request(&session, &request_text("GET", &session.authority, ""));
    let event = session.incoming.blocking_lock().blocking_recv().unwrap();
    let req = event["req"].as_u64().unwrap() as u32;
    let done = session.disconnected(req).unwrap();
    drop(socket);
    wait_for_active(&session, 0);
    assert!(*done.borrow());
    assert!(
        session
            .respond(req, response(200, json!([]), vec![]).unwrap())
            .is_err()
    );
    session.stop();
}

#[test]
fn rejects_response_header_injection_and_download_headers() {
    assert!(response(200, json!([["x-field", "ok\r\nx-fake: value"]]), vec![]).is_err());
    assert!(response(200, json!([["Content-Disposition", "attachment"]]), vec![]).is_err());
    assert!(response(101, json!([]), vec![]).is_err());
    assert!(response(302, json!([["location", "/"]]), vec![]).is_err());
    assert!(response(200, json!([["set-cookie", "ignored"]]), vec![]).is_err());
}
