fn validate_default_origin(var_name: &str, raw: &str) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    let (scheme, rest) = trimmed.split_once("://").unwrap_or_else(|| {
        panic!("{var_name} must include https://, wss://, or loopback http:///ws:// scheme (got {trimmed:?})");
    });
    if rest.is_empty()
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('@')
        || rest.chars().any(char::is_whitespace)
    {
        panic!(
            "{var_name} must not contain credentials, query parameters, fragments, or whitespace (got {trimmed:?})"
        );
    }
    let authority = rest.split('/').next().unwrap_or("");
    let host = if authority.starts_with('[') {
        authority
            .split(']')
            .next()
            .map(|h| h.trim_start_matches('['))
            .unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    if host.is_empty() {
        panic!("{var_name} is missing a host (got {trimmed:?})");
    }
    let is_loopback = host == "localhost"
        || host == "::1"
        || host == "127.0.0.1"
        || host.starts_with("127.");
    let scheme_ok = match scheme {
        "https" | "wss" => true,
        "http" | "ws" => is_loopback,
        _ => false,
    };
    if !scheme_ok {
        panic!(
            "{var_name} must use https:// or wss:// (plaintext http:// or ws:// is only allowed on loopback; got {trimmed:?})"
        );
    }
}

fn main() {
    println!("cargo:rerun-if-env-changed=BOSUN_DEFAULT_API_ORIGIN");
    println!("cargo:rerun-if-env-changed=BOSUN_DEFAULT_ACCOUNT_URL");
    println!("cargo:rerun-if-env-changed=BOSUN_DEFAULT_RELAY_URL");

    for var_name in [
        "BOSUN_DEFAULT_API_ORIGIN",
        "BOSUN_DEFAULT_ACCOUNT_URL",
        "BOSUN_DEFAULT_RELAY_URL",
    ] {
        if let Ok(val) = std::env::var(var_name) {
            validate_default_origin(var_name, &val);
        }
    }
}
