//! RFC 8785 JSON Canonicalization Scheme (JCS), matching `@bosun/crypto`.

use serde::Serialize;
use serde_json::Value;

use crate::CryptoError;

fn validate_jcs_value(value: &Value) -> Result<(), CryptoError> {
    match value {
        Value::Null | Value::Bool(_) | Value::String(_) => Ok(()),
        Value::Number(n) => {
            if let Some(f) = n.as_f64()
                && !f.is_finite()
            {
                return Err(CryptoError::Canonicalization(
                    "JCS numbers must be finite".into(),
                ));
            }
            Ok(())
        }
        Value::Array(items) => {
            for item in items {
                validate_jcs_value(item)?;
            }
            Ok(())
        }
        Value::Object(map) => {
            for v in map.values() {
                validate_jcs_value(v)?;
            }
            Ok(())
        }
    }
}

/// Serializes a `serde_json::Value` according to RFC 8785 (ECMA-262 number serialization & UTF-16 key ordering).
pub fn canonicalize_value(value: &Value) -> Result<String, CryptoError> {
    validate_jcs_value(value)?;
    serde_json_canonicalizer::to_string(value)
        .map_err(|err| CryptoError::Canonicalization(err.to_string()))
}

/// Serializes any `Serialize` value according to RFC 8785.
pub fn canonicalize<T: Serialize>(value: &T) -> Result<String, CryptoError> {
    let json = serde_json::to_value(value)?;
    canonicalize_value(&json)
}

/// Returns the UTF-8 bytes of the RFC 8785 canonical JSON representation of `value`.
pub fn canonical_bytes<T: Serialize>(value: &T) -> Result<Vec<u8>, CryptoError> {
    Ok(canonicalize(value)?.into_bytes())
}
