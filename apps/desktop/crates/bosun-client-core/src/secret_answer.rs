//! The sealed answer to a machine's `secret_request` (wire contract: `apps/bosund/src/secrets`,
//! `secretValue`).
//!
//! The machine opens the sealed box with its own box key and accepts the plaintext only when it
//! is the RFC 8785 canonical JSON of exactly `{ request, bind, value }` naming the request it is
//! answering. The plaintext is written straight into one pre-sized, zeroize-on-drop buffer, so no
//! intermediate copy of the value (a `serde_json::Value`, a growing `Vec`) is left behind in
//! freed memory. The unit tests hold the output equal to `bosun_crypto::canonical_bytes`.

use bosun_crypto::{CryptoError, b64u, seal_box};
use zeroize::Zeroizing;

const HEX: &[u8; 16] = b"0123456789abcdef";

/// Length of `raw` as an RFC 8785 string body (without the surrounding quotes).
fn escaped_len(raw: &str) -> usize {
    raw.bytes()
        .map(|b| match b {
            b'"' | b'\\' | 0x08 | 0x09 | 0x0a | 0x0c | 0x0d => 2,
            0x00..=0x1f => 6,
            _ => 1,
        })
        .sum()
}

/// Appends `raw` as an RFC 8785 string body: only `"`, `\` and C0 controls are escaped, every
/// other character is emitted as its UTF-8 bytes.
fn push_escaped(out: &mut Vec<u8>, raw: &str) {
    for b in raw.bytes() {
        match b {
            b'"' => out.extend_from_slice(b"\\\""),
            b'\\' => out.extend_from_slice(b"\\\\"),
            0x08 => out.extend_from_slice(b"\\b"),
            0x09 => out.extend_from_slice(b"\\t"),
            0x0a => out.extend_from_slice(b"\\n"),
            0x0c => out.extend_from_slice(b"\\f"),
            0x0d => out.extend_from_slice(b"\\r"),
            0x00..=0x1f => {
                out.extend_from_slice(b"\\u00");
                out.push(HEX[usize::from(b >> 4)]);
                out.push(HEX[usize::from(b & 0x0f)]);
            }
            other => out.push(other),
        }
    }
}

/// Canonical JSON bytes of `{ "bind", "request", "value" }` (keys in canonical order).
pub(crate) fn secret_answer_plaintext(request: &str, bind: &str, value: &str) -> Zeroizing<Vec<u8>> {
    const BIND: &[u8] = b"{\"bind\":\"";
    const REQUEST: &[u8] = b"\",\"request\":\"";
    const VALUE: &[u8] = b"\",\"value\":\"";
    const END: &[u8] = b"\"}";
    let len = BIND.len()
        + escaped_len(bind)
        + REQUEST.len()
        + escaped_len(request)
        + VALUE.len()
        + escaped_len(value)
        + END.len();
    // Sized exactly up front: a reallocation would leave a copy of the value in freed memory.
    let mut out = Zeroizing::new(Vec::with_capacity(len));
    out.extend_from_slice(BIND);
    push_escaped(&mut out, bind);
    out.extend_from_slice(REQUEST);
    push_escaped(&mut out, request);
    out.extend_from_slice(VALUE);
    push_escaped(&mut out, value);
    out.extend_from_slice(END);
    debug_assert_eq!(out.len(), len);
    out
}

/// Seals the answer to `machine_box_pk` and returns the `sealed` field of `secret_provide`
/// (base64url). Only the machine holding the matching box secret key can read the value.
pub(crate) fn seal_secret_answer(
    machine_box_pk: &[u8; 32],
    request: &str,
    bind: &str,
    value: &str,
) -> Result<String, CryptoError> {
    let plaintext = secret_answer_plaintext(request, bind, value);
    Ok(b64u(&seal_box(machine_box_pk, &plaintext)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use bosun_crypto::{canonical_bytes, from_b64u, open_sealed_box, random_bytes, x25519_public_key};
    use serde_json::json;

    #[test]
    fn plaintext_is_the_canonical_json_of_request_bind_value() {
        let every_control: String = (0u8..0x20).map(char::from).collect();
        let values = [
            "ghp_plainToken123",
            "with \"quotes\" and \\backslashes\\ and / slashes",
            "line one\nline two\r\n\ttabbed\u{8}\u{c}",
            every_control.as_str(),
            "\u{7f} del, nbsp \u{a0}, separators \u{2028}\u{2029}",
            "密钥 ключ 🔑 e\u{301}",
            " leading and trailing spaces ",
            "<script>&amp;</script>",
        ];
        for value in values {
            for (request, bind) in [("sec_1", "bind_1"), ("sec \"q\"\n", "b\\ind\u{1}")] {
                let expected =
                    canonical_bytes(&json!({ "request": request, "bind": bind, "value": value }))
                        .unwrap();
                let got = secret_answer_plaintext(request, bind, value);
                assert_eq!(
                    got.as_slice(),
                    expected.as_slice(),
                    "value {value:?} must serialize canonically"
                );
                assert_eq!(got.capacity(), got.len(), "the buffer must never have been regrown");
            }
        }
    }

    #[test]
    fn only_the_target_machine_can_open_the_sealed_answer() {
        let machine_sk = random_bytes::<32>();
        let machine_pk = x25519_public_key(&machine_sk);
        let sealed = seal_secret_answer(&machine_pk, "sec_1", "bind_1", "s3cr3t-value").unwrap();
        assert!(!sealed.contains("s3cr3t-value"));
        let sealed = from_b64u(&sealed).unwrap();

        let opened = open_sealed_box(&machine_sk, &sealed).unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&opened).unwrap();
        assert_eq!(
            parsed,
            json!({ "request": "sec_1", "bind": "bind_1", "value": "s3cr3t-value" })
        );
        assert!(open_sealed_box(&random_bytes::<32>(), &sealed).is_err());
    }
}
