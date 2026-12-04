//! Trusted outer shell HTML, per-session `bosun-sdk.js`, `storage-shim.js`, and HTML `<head>` injection
//! that preserves UTF-8 BOM and `<meta charset>` within the first 1,024 bytes.

use serde_json::json;

/// JSON-encodes a string for safe embedding inside a `<script>` tag.
fn js_str(s: &str) -> String {
    json!(s)
        .to_string()
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

/// Neutralizes `<` and `>` case-insensitively so injected CSS can never close `<style>`.
pub(crate) fn sanitize_style_css(css: &str) -> String {
    css.replace('<', "\\3c ").replace('>', "\\3e ")
}

/// Percent-encodes each `/`-separated path segment for safe inclusion in an iframe `src` URL.
pub(crate) fn encode_url_path(rel_path: &str) -> String {
    rel_path
        .split('/')
        .map(encode_url_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn encode_url_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for &b in segment.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    out
}

/// Returns the per-session `bosun-sdk.js` served under `/s/<path_token>/bosun-sdk.js`.
/// Embeds `channel_token` directly so multi-page site navigation and SPA hash routers keep working.
pub(crate) fn sdk_script(channel_token: &str) -> String {
    let ch = js_str(channel_token);
    format!(
        r#"(function () {{
  if (window.bosun && typeof window.bosun.reply === "function") return;
  var CH = {ch};
  var pending = Object.create(null);
  var seq = 0;

  window.addEventListener("message", function (ev) {{
    if (ev.source !== window.parent) return;
    var msg = ev.data;
    if (!msg || typeof msg !== "object" || msg.ch !== CH) return;
    if (msg.type === "bosun.replyResult" && typeof msg.requestId === "string") {{
      var entry = pending[msg.requestId];
      if (!entry) return;
      delete pending[msg.requestId];
      if (msg.ok) {{
        entry.resolve({{
          outcome: msg.outcome || "accepted",
          disposition: msg.disposition || "dispatched",
          item: msg.item || null,
        }});
      }} else {{
        var err = new Error(msg.message || msg.reason || "Reply failed");
        err.code = msg.reason || "unavailable";
        entry.reject(err);
      }}
    }} else if (msg.type === "bosun.theme") {{
      var style = document.getElementById("bosun-theme-vars");
      if (!style) {{
        style = document.createElement("style");
        style.id = "bosun-theme-vars";
        (document.head || document.documentElement).appendChild(style);
      }}
      style.textContent = typeof msg.css === "string" ? msg.css : "";
      if (msg.colorScheme === "dark" || msg.colorScheme === "light") {{
        document.documentElement.style.colorScheme = msg.colorScheme;
        document.documentElement.dataset.bosunTheme = msg.colorScheme;
      }}
    }}
  }});

  window.bosun = Object.freeze({{
    reply: function (payload) {{
      return new Promise(function (resolve, reject) {{
        if (!CH) {{
          var e0 = new Error("Bosun reply channel unavailable");
          e0.code = "unavailable";
          reject(e0);
          return;
        }}
        var input = typeof payload === "string" ? {{ text: payload }} : (payload && typeof payload === "object" ? payload : null);
        if (!input) {{
          var e1 = new Error("bosun.reply expects an object {{ text?, data? }}");
          e1.code = "invalid";
          reject(e1);
          return;
        }}
        var requestId = "rep_" + (++seq) + "_" + Date.now();
        pending[requestId] = {{ resolve: resolve, reject: reject }};
        try {{
          window.parent.postMessage({{
            ch: CH,
            type: "bosun.reply",
            requestId: requestId,
            text: input.text,
            data: input.data,
          }}, "*");
        }} catch (err) {{
          delete pending[requestId];
          reject(err);
        }}
      }});
    }},
  }});

  // Forward trusted clicks on http/https links to the host so external pages open in the system browser.
  document.addEventListener("click", function (ev) {{
    if (!ev.isTrusted || ev.defaultPrevented || !CH) return;
    var node = ev.target;
    while (node && node.nodeType === 1 && node.tagName !== "A") node = node.parentElement;
    if (!node || node.tagName !== "A") return;
    var href = node.getAttribute("href");
    if (!href) return;
    try {{
      var parsed = new URL(href, location.href);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
      if (parsed.origin === location.origin && parsed.pathname.indexOf("/s/") === 0) return;
      ev.preventDefault();
      window.parent.postMessage({{ ch: CH, type: "bosun.openLink", url: parsed.href }}, "*");
    }} catch (_) {{}}
  }}, true);

  // Signal readiness so the host can push the latest live theme after any subpage navigation.
  try {{
    window.parent.postMessage({{ ch: CH, type: "bosun.ready" }}, "*");
  }} catch (_) {{}}
}})();
"#
    )
}

/// Inline storage shim injected before user scripts: replaces `localStorage` and `sessionStorage`
/// inside opaque-origin sandboxed iframes using synchronous `window.name` hydration + parent write relay.
fn storage_shim_script(channel_token: &str) -> String {
    let ch = js_str(channel_token);
    format!(
        r#"(function () {{
  var MAX_AREA_BYTES = 5 * 1024 * 1024;
  var PREFIX = "bosun-storage:";
  var CH = {ch};
  var seed = {{ v: 1, id: "", local: Object.create(null), session: Object.create(null) }};
  try {{
    if (typeof window.name === "string" && window.name.indexOf(PREFIX) === 0) {{
      var parsed = JSON.parse(window.name.slice(PREFIX.length));
      if (parsed && typeof parsed === "object") {{
        seed.id = typeof parsed.id === "string" ? parsed.id : "";
        if (parsed.local && typeof parsed.local === "object") {{
          Object.keys(parsed.local).forEach(function (k) {{
            if (typeof parsed.local[k] === "string") seed.local[k] = parsed.local[k];
          }});
        }}
        if (parsed.session && typeof parsed.session === "object") {{
          Object.keys(parsed.session).forEach(function (k) {{
            if (typeof parsed.session[k] === "string") seed.session[k] = parsed.session[k];
          }});
        }}
      }}
    }}
  }} catch (_) {{}}

  function utf8Bytes(str) {{
    try {{ return new TextEncoder().encode(str).byteLength; }} catch (_) {{ return str.length * 2; }}
  }}
  function quotaError() {{
    try {{ return new DOMException("Storage quota exceeded", "QuotaExceededError"); }}
    catch (_) {{ var e = new Error("Storage quota exceeded"); e.name = "QuotaExceededError"; return e; }}
  }}
  function syncWindowName() {{
    try {{
      window.name = PREFIX + JSON.stringify({{ v: 1, id: seed.id, local: seed.local, session: seed.session }});
    }} catch (_) {{}}
  }}
  function notifyHost(area, op, key, value) {{
    if (!CH) return;
    try {{
      window.parent.postMessage({{ ch: CH, type: "bosun.storageWrite", area: area, op: op, key: key, value: value }}, "*");
    }} catch (_) {{}}
  }}

  function makeArea(area, store) {{
    var api = {{
      get length() {{ return Object.keys(store).length; }},
      key: function (i) {{
        var keys = Object.keys(store);
        return i >= 0 && i < keys.length ? keys[i] : null;
      }},
      getItem: function (k) {{
        var key = String(k);
        return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null;
      }},
      setItem: function (k, v) {{
        var key = String(k);
        var val = String(v);
        var next = Object.assign(Object.create(null), store);
        next[key] = val;
        if (utf8Bytes(JSON.stringify(next)) > MAX_AREA_BYTES) throw quotaError();
        store[key] = val;
        syncWindowName();
        notifyHost(area, "set", key, val);
      }},
      removeItem: function (k) {{
        var key = String(k);
        if (!Object.prototype.hasOwnProperty.call(store, key)) return;
        delete store[key];
        syncWindowName();
        notifyHost(area, "remove", key);
      }},
      clear: function () {{
        Object.keys(store).forEach(function (k) {{ delete store[k]; }});
        syncWindowName();
        notifyHost(area, "clear");
      }},
    }};
    return api;
  }}

  var localShim = makeArea("local", seed.local);
  var sessionShim = makeArea("session", seed.session);
  try {{ Object.defineProperty(window, "localStorage", {{ configurable: true, enumerable: true, get: function () {{ return localShim; }} }}); }} catch (_) {{}}
  try {{ Object.defineProperty(window, "sessionStorage", {{ configurable: true, enumerable: true, get: function () {{ return sessionShim; }} }}); }} catch (_) {{}}
}})();"#
    )
}

/// Injects Bosun theme CSS variables, `storage-shim.js`, and `/s/<path_token>/bosun-sdk.js` into an HTML document
/// while preserving any leading UTF-8 BOM and keeping existing `<meta charset>` tags inside the first 1,024 bytes.
pub(crate) fn inject_html(
    raw: &[u8],
    path_token: &str,
    channel_token: &str,
    theme_css: &str,
    color_scheme: &str,
) -> Vec<u8> {
    let has_bom = raw.starts_with(&[0xEF, 0xBB, 0xBF]);
    let slice = if has_bom { &raw[3..] } else { raw };
    let html = String::from_utf8_lossy(slice);
    let safe_css = sanitize_style_css(theme_css);
    let scheme_attr = if color_scheme == "dark" { "dark" } else { "light" };
    let snippet = format!(
        "<style id=\"bosun-theme-vars\">:root{{color-scheme:{scheme_attr};}}{safe_css}</style>\
         <script>{}</script>\
         <script src=\"/s/{path_token}/bosun-sdk.js\"></script>",
        storage_shim_script(channel_token)
    );

    let insert_at = find_injection_offset(&html);
    let mut out = Vec::with_capacity(raw.len() + snippet.len() + 3);
    if has_bom {
        out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    out.extend_from_slice(html[..insert_at].as_bytes());
    out.extend_from_slice(snippet.as_bytes());
    out.extend_from_slice(html[insert_at..].as_bytes());
    out
}

/// Finds the earliest safe injection offset right after `<head>` AND after any `<meta charset=...>` /
/// `<meta http-equiv="content-type" ...>` within the first 1,024 bytes so browser encoding sniffing stays intact.
pub(crate) fn find_injection_offset(html: &str) -> usize {
    let lower = html.to_ascii_lowercase();
    let head_end = find_opening_tag_end(&lower, "head").unwrap_or_else(|| {
        find_opening_tag_end(&lower, "html")
            .or_else(|| find_opening_tag_end(&lower, "!doctype"))
            .unwrap_or(0)
    });

    // Safe UTF-8 boundary cap (never slices inside a multi-byte UTF-8 character).
    let limit = lower.floor_char_boundary(lower.len().min(1024));
    if head_end >= limit {
        return head_end;
    }

    // Scan early tags inside `head_end..limit` to preserve any `<meta charset>` even after
    // `<meta name="viewport">` or `<title>`, stopping at `<script>`, `<style>`, `</head>`, or `<body>`.
    let bytes = lower.as_bytes();
    let mut pos = head_end;
    let mut best = head_end;
    while pos < limit {
        while pos < limit && bytes[pos].is_ascii_whitespace() {
            pos += 1;
        }
        if pos >= limit || bytes[pos] != b'<' {
            break;
        }
        // Skip HTML comments <!-- ... -->
        if lower[pos..].starts_with("<!--") {
            let Some(rel_end) = lower[pos + 4..].find("-->") else {
                break;
            };
            let next = pos + 4 + rel_end + 3;
            if next > limit {
                break;
            }
            pos = next;
            continue;
        }
        let Some(tag_end) = scan_tag_close(&lower, pos) else {
            break;
        };
        if tag_end > limit {
            break;
        }
        let tag = &lower[pos..tag_end];
        if starts_with_tag(tag, "meta") {
            if tag.contains("charset") || tag.contains("content-type") {
                best = tag_end;
            }
            pos = tag_end;
            continue;
        }
        if starts_with_tag(tag, "title") {
            let Some(close_rel) = lower[tag_end..limit].find("</title>") else {
                break;
            };
            pos = tag_end + close_rel + "</title>".len();
            continue;
        }
        if starts_with_tag(tag, "base") || starts_with_tag(tag, "link") {
            pos = tag_end;
            continue;
        }
        // Stop before <script>, <style>, </head>, <body>, or any other tag.
        break;
    }
    best
}

fn starts_with_tag(tag: &str, name: &str) -> bool {
    let Some(rest) = tag.strip_prefix('<') else {
        return false;
    };
    let Some(after) = rest.strip_prefix(name) else {
        return false;
    };
    matches!(
        after.as_bytes().first().copied(),
        Some(b'>' | b' ' | b'\t' | b'\r' | b'\n' | b'/')
    )
}

/// Scans forward from a `<` at `start` to the byte offset immediately after its matching `>`,
/// respecting quoted attribute values so `>` inside `"..."` or `'...'` is ignored.
fn scan_tag_close(s: &str, start: usize) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut i = start + 1;
    let mut quote: u8 = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == quote {
                quote = 0;
            }
        } else if b == b'"' || b == b'\'' {
            quote = b;
        } else if b == b'>' {
            return Some(i + 1);
        }
        i += 1;
    }
    None
}

/// Finds the end offset of the first non-comment `<tag ...>` opening tag in `lower`.
/// Loops past comments (`<!-- ... -->`) and non-matching prefixes (e.g. `<header>` when looking for `head`).
fn find_opening_tag_end(lower: &str, tag_name: &str) -> Option<usize> {
    let bytes = lower.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let Some(rel_lt) = lower[i..].find('<') else {
            return None;
        };
        let pos = i + rel_lt;
        if lower[pos..].starts_with("<!--") {
            let rel_end = lower[pos + 4..].find("-->")?;
            i = pos + 4 + rel_end + 3;
            continue;
        }
        if starts_with_tag(&lower[pos..], tag_name) {
            return scan_tag_close(lower, pos);
        }
        i = pos + 1;
    }
    None
}

/// Builds the trusted outer shell HTML loaded directly by `<WebView src="http://127.0.0.1:<port>/shell/<shell_token>">`.
/// Holds closure-private `HOST_TOKEN` and `CHANNEL_TOKEN`; the untrusted child iframe sits inside `sandbox`
/// without `allow-same-origin` and cannot access `window.nsh` or guess `shell_token`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn outer_shell_html(
    path_token: &str,
    host_token: &str,
    channel_token: &str,
    artifact_id: &str,
    entry_path: &str,
    theme_css: &str,
    color_scheme: &str,
    storage_seed_json: &str,
) -> String {
    let encoded_entry = encode_url_path(entry_path);
    let iframe_src = format!("/s/{path_token}/a/{artifact_id}/{encoded_entry}");
    let safe_css = sanitize_style_css(theme_css);
    let scheme = if color_scheme == "dark" { "dark" } else { "light" };
    let fallback_bg = if scheme == "dark" { "#1d1d1c" } else { "#fbfaf9" };

    format!(
        r##"<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style id="bosun-shell-theme">
  :root {{ color-scheme: {scheme}; }}
  {safe_css}
  html, body {{ margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: var(--background, {fallback_bg}); }}
  iframe {{ border: 0; width: 100%; height: 100%; display: block; background: transparent; }}
</style>
</head>
<body>
<iframe id="artifact-frame"
  sandbox="allow-scripts allow-popups allow-forms allow-modals allow-downloads"
  referrerpolicy="no-referrer"></iframe>
<script>
(function () {{
  var HOST_TOKEN = {host_tok};
  var CH = {ch_tok};
  var IFRAME_SRC = {src};
  var STORAGE_SEED = {seed};
  var frame = document.getElementById("artifact-frame");

  function postToNative(payload) {{
    if (!window.nsh || typeof window.nsh.postMessage !== "function") return true;
    try {{
      var serialized = JSON.stringify(Object.assign({{ hostToken: HOST_TOKEN }}, payload));
      window.nsh.postMessage(serialized);
      return true;
    }} catch (_) {{
      return false;
    }}
  }}

  // Relay authenticated iframe messages up to NSH TSX host.
  window.addEventListener("message", function (ev) {{
    if (ev.source !== frame.contentWindow) return;
    var msg = ev.data;
    if (!msg || typeof msg !== "object" || msg.ch !== CH) return;
    if (msg.type === "bosun.reply" && typeof msg.requestId === "string") {{
      var sent = postToNative({{ type: "bosun.reply", requestId: msg.requestId, text: msg.text, data: msg.data }});
      if (!sent && frame.contentWindow) {{
        frame.contentWindow.postMessage({{
          ch: CH,
          type: "bosun.replyResult",
          requestId: msg.requestId,
          ok: false,
          reason: "invalid",
          message: "Reply payload is not valid JSON",
        }}, "*");
      }}
    }} else if (msg.type === "bosun.storageWrite" && (msg.area === "local" || msg.area === "session")) {{
      postToNative({{ type: "bosun.storageWrite", area: msg.area, op: msg.op, key: msg.key, value: msg.value }});
    }} else if (msg.type === "bosun.openLink" && typeof msg.url === "string") {{
      postToNative({{ type: "bosun.openLink", url: msg.url }});
    }} else if (msg.type === "bosun.ready") {{
      postToNative({{ type: "bosun.ready" }});
    }}
  }});

  function handleNativeMessage(raw) {{
    var msg = raw;
    if (typeof raw === "string") {{
      try {{ msg = JSON.parse(raw); }} catch (_) {{ return; }}
    }}
    if (!msg || typeof msg !== "object" || msg.hostToken !== HOST_TOKEN) return;
    if (msg.type === "bosun.theme") {{
      var style = document.getElementById("bosun-shell-theme");
      var sch = msg.colorScheme === "dark" ? "dark" : "light";
      var bg = sch === "dark" ? "#1d1d1c" : "#fbfaf9";
      if (style && typeof msg.css === "string") {{
        style.textContent = ":root{{color-scheme:" + sch + ";}}" + msg.css +
          "html,body{{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:var(--background," + bg + ");}}" +
          "iframe{{border:0;width:100%;height:100%;display:block;background:transparent;}}";
      }}
      if (frame.contentWindow) {{
        frame.contentWindow.postMessage({{ ch: CH, type: "bosun.theme", css: msg.css || "", colorScheme: sch }}, "*");
      }}
    }} else if (msg.type === "bosun.replyResult" && frame.contentWindow) {{
      frame.contentWindow.postMessage({{
        ch: CH,
        type: "bosun.replyResult",
        requestId: msg.requestId,
        ok: !!msg.ok,
        outcome: msg.outcome,
        disposition: msg.disposition,
        item: msg.item,
        reason: msg.reason,
        message: msg.message,
      }}, "*");
    }}
  }}

  if (window.nsh && typeof window.nsh.onMessage === "function") {{
    window.nsh.onMessage(handleNativeMessage);
  }}
  window.addEventListener("message", function (ev) {{
    if (ev.source === frame.contentWindow) return;
    handleNativeMessage(ev.data);
  }});
  document.addEventListener("message", function (ev) {{
    handleNativeMessage(ev.data);
  }});

  frame.name = "bosun-storage:" + STORAGE_SEED;
  frame.src = IFRAME_SRC;
  postToNative({{ type: "bosun.shellReady" }});
}})();
</script>
</body>
</html>
"##,
        host_tok = js_str(host_token),
        ch_tok = js_str(channel_token),
        src = js_str(&iframe_src),
        seed = js_str(storage_seed_json),
    )
}
