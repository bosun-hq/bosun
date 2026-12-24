use std::io::{Read, Write};
use std::net::TcpStream;

use bosun_client_core::{
    ArtifactHost, ArtifactHostKind, ArtifactStartOptions, SANDBOX_CSP, SHELL_CSP,
    validate_browser_url,
};

fn http_request(addr: &str, method: &str, path: &str, host: &str) -> (u16, String, String) {
    let mut s = TcpStream::connect(addr).unwrap();
    let req = format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    s.write_all(req.as_bytes()).unwrap();
    let mut resp = Vec::new();
    s.read_to_end(&mut resp).unwrap();
    let text = String::from_utf8_lossy(&resp).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap();
    let status: u16 = head
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    (status, head.to_owned(), body.to_owned())
}

fn make_ustar_header(name: &str, size: usize, typeflag: u8) -> [u8; 512] {
    let mut h = [0u8; 512];
    let nb = name.as_bytes();
    h[..nb.len().min(100)].copy_from_slice(&nb[..nb.len().min(100)]);
    h[100..108].copy_from_slice(b"0000644\0");
    h[108..116].copy_from_slice(b"0000000\0");
    h[116..124].copy_from_slice(b"0000000\0");
    let sz = format!("{size:011o}\0");
    h[124..136].copy_from_slice(sz.as_bytes());
    h[136..148].copy_from_slice(b"00000000000\0");
    h[156] = typeflag;
    h[257..263].copy_from_slice(b"ustar\0");
    h[263..265].copy_from_slice(b"00");
    h[148..156].fill(b' ');
    let sum: u64 = h.iter().map(|&b| u64::from(b)).sum();
    let chk = format!("{sum:06o}\0 ");
    h[148..156].copy_from_slice(chk.as_bytes());
    h
}

fn build_tar(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    for &(name, data) in entries {
        out.extend_from_slice(&make_ustar_header(name, data.len(), b'0'));
        out.extend_from_slice(data);
        let pad = (512 - (data.len() % 512)) % 512;
        out.resize(out.len() + pad, 0);
    }
    out.resize(out.len() + 1024, 0);
    out
}

#[test]
fn artifact_host_serves_html_and_site_with_csp_and_path_token_auth() {
    let host = ArtifactHost::new();
    let html = b"<!doctype html><html><head><meta charset=\"utf-8\"></head><body><h1>Hello Bosun</h1></body></html>";
    let session = host
        .start_inline_html("art_demo_html", Some("Demo HTML".into()), html, None, Some("light".into()))
        .unwrap();

    let authority = session.origin.strip_prefix("http://").unwrap();
    let shell_path = session.shell_url.strip_prefix(&session.origin).unwrap();
    let content_path = session.content_url.strip_prefix(&session.origin).unwrap();

    // 1. Shell endpoint has SHELL_CSP + X-Frame-Options: DENY + no-store
    let (status, head, body) = http_request(authority, "GET", shell_path, authority);
    assert_eq!(status, 200);
    assert!(head.contains(&format!("Content-Security-Policy: {SHELL_CSP}")));
    assert!(head.contains("X-Frame-Options: DENY"));
    assert!(head.contains("X-Content-Type-Options: nosniff"));
    assert!(head.contains("Cache-Control: no-store"));
    assert!(body.contains("<iframe id=\"artifact-frame\""));

    // 2. Content endpoint has SANDBOX_CSP + injected SDK + original markup
    let (status, head, body) = http_request(authority, "GET", content_path, authority);
    assert_eq!(status, 200);
    assert!(head.contains(&format!("Content-Security-Policy: {SANDBOX_CSP}")));
    assert!(head.contains("X-Content-Type-Options: nosniff"));
    assert!(head.contains("Referrer-Policy: no-referrer"));
    assert!(body.contains("<h1>Hello Bosun</h1>"));
    assert!(body.contains(&format!("/s/{}/bosun-sdk.js", session.path_token)));

    // 3. SDK endpoint returns JS under SANDBOX_CSP
    let sdk_path = format!("/s/{}/bosun-sdk.js", session.path_token);
    let (status, head, body) = http_request(authority, "GET", &sdk_path, authority);
    assert_eq!(status, 200);
    assert!(head.contains("application/javascript"));
    assert!(head.contains(&format!("Content-Security-Policy: {SANDBOX_CSP}")));
    assert!(body.contains("window.bosun"));

    // 4. Security boundaries: wrong Host -> 403, wrong token -> 404, traversal -> 400, POST -> 405
    assert_eq!(http_request(authority, "GET", shell_path, "evil.example:80").0, 403);
    assert_eq!(http_request(authority, "GET", "/shell/deadbeef", authority).0, 404);
    assert_eq!(
        http_request(authority, "GET", "/s/wrongtoken/a/art_demo_html/index.html", authority).0,
        404
    );
    assert_eq!(
        http_request(
            authority,
            "GET",
            &format!("/s/{}/a/art_demo_html/../etc/passwd", session.path_token),
            authority
        )
        .0,
        400
    );
    assert_eq!(http_request(authority, "POST", shell_path, authority).0, 405);

    host.stop(session.id);

    // 5. Un-extracted `.tar` site artifact serving
    let dir = tempfile::tempdir().unwrap();
    let tar_path = dir.path().join("site.tar");
    std::fs::write(
        &tar_path,
        build_tar(&[
            ("index.html", b"<!doctype html><html><head></head><body>Site Home</body></html>"),
            ("assets/data.json", br#"{"ok":true}"#),
        ]),
    )
    .unwrap();

    let site = host
        .start(ArtifactStartOptions {
            file_path: tar_path,
            kind: ArtifactHostKind::Site,
            entry: Some("index.html".into()),
            artifact_id: "art_demo_site".into(),
            title: Some("Site".into()),
            theme_css: None,
            color_scheme: Some("dark".into()),
            storage_seed_json: None,
        })
        .unwrap();
    let site_auth = site.origin.strip_prefix("http://").unwrap();
    let json_path = format!("/s/{}/a/art_demo_site/assets/data.json", site.path_token);
    let (status, head, body) = http_request(site_auth, "GET", &json_path, site_auth);
    assert_eq!(status, 200);
    assert!(head.contains("application/json"));
    assert!(head.contains(&format!("Content-Security-Policy: {SANDBOX_CSP}")));
    assert_eq!(body, r#"{"ok":true}"#);
    host.stop(site.id);
}

#[test]
fn browser_url_validation_allows_only_loopback_127_and_https() {
    assert!(validate_browser_url("http://127.0.0.1:43210/shell/abcdef").is_ok());
    assert!(validate_browser_url("https://bosun.dev/docs").is_ok());

    for disallowed in [
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,<h1>hi</h1>",
        "http://example.com/index.html",
        "http://localhost:8080/shell/abc",
        "http://127.0.0.1/no-port",
        "https://user:secret@bosun.dev/",
        "",
    ] {
        assert!(
            validate_browser_url(disallowed).is_err(),
            "Should reject {disallowed}"
        );
    }
}

#[test]
fn an_artifact_can_be_opened_while_another_page_of_it_closes() {
    let html = b"<!doctype html><html><head></head><body>Shared</body></html>";
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                let host = ArtifactHost::new();
                for _ in 0..50 {
                    let page = host
                        .start_inline_html("art_shared", None, html, None, None)
                        .expect("closing another page must not remove this page's file");
                    host.stop(page.id);
                }
            });
        }
    });
}
