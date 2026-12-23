//! Number/currency formatting and composer paste classification matching Bosun UI conventions.

use chrono::Utc;

/// Pasted text strictly larger than 400 KiB is promoted into a `.txt` attachment instead of
/// inline composer text (matching `apps/client/src/data/composer-paste.ts`).
pub const PASTE_TEXT_LIMIT: usize = 400 * 1024;

/// Maximum UTF-16 code units allowed in an inline message command payload.
pub const MAX_COMMAND_TEXT_UNITS: usize = 100_000;

/// Result of classifying pasted clipboard text in the composer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PasteClassification {
    /// Keep inline in the text composer.
    Inline(String),
    /// Promote into a `.txt` file attachment (exceeded `PASTE_TEXT_LIMIT` or `MAX_COMMAND_TEXT_UNITS`).
    Attachment {
        filename: String,
        mime_type: String,
        bytes: Vec<u8>,
        byte_len: usize,
        preview: String,
    },
}

/// Classifies pasted text according to the 400 KB / 100k UTF-16 code unit Bosun composer rule.
pub fn classify_paste(text: &str) -> PasteClassification {
    let byte_len = text.len();
    let utf16_units: usize = text.encode_utf16().count();
    if byte_len <= PASTE_TEXT_LIMIT && utf16_units <= MAX_COMMAND_TEXT_UNITS {
        return PasteClassification::Inline(text.to_owned());
    }
    let stamp = Utc::now().format("%Y%m%d-%H%M%S");
    let filename = format!("pasted-text-{stamp}.txt");
    let preview: String = text.chars().take(120).collect();
    PasteClassification::Attachment {
        filename,
        mime_type: "text/plain".to_owned(),
        bytes: text.as_bytes().to_vec(),
        byte_len,
        preview,
    }
}

/// Compact human-readable number formatting matching `apps/client/src/ui/charts/fish/scale.ts`:
/// - `72513.0` -> `"72.5k"`
/// - `1_250_000.0` -> `"1.25M"`
/// - `999.0` -> `"999"`
/// - `0.0` -> `"0"`
pub fn format_compact_number(value: f64) -> String {
    if !value.is_finite() {
        return "0".to_owned();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    let abs = value.abs();
    if abs < 999.5 {
        return format!("{sign}{}", abs.round() as i64);
    }

    const UNITS: [(&str, f64); 4] = [
        ("k", 1e3),
        ("M", 1e6),
        ("B", 1e9),
        ("T", 1e12),
    ];

    let mut idx = 0;
    while idx + 1 < UNITS.len() && abs >= UNITS[idx + 1].1 {
        idx += 1;
    }

    let mut scaled = abs / UNITS[idx].1;
    let decimals = if scaled >= 100.0 {
        0
    } else if scaled >= 10.0 {
        1
    } else {
        2
    };
    let factor = 10f64.powi(decimals);
    let mut rounded = (scaled * factor).round() / factor;

    // Bump to the next unit if rounding carried into 1000 (e.g., 999.96k -> 1M).
    if rounded >= 1000.0 && idx + 1 < UNITS.len() {
        idx += 1;
        scaled = abs / UNITS[idx].1;
        let next_decimals = if scaled >= 100.0 {
            0
        } else if scaled >= 10.0 {
            1
        } else {
            2
        };
        let next_factor = 10f64.powi(next_decimals);
        rounded = (scaled * next_factor).round() / next_factor;
        let formatted = trim_trailing_zeros(rounded, next_decimals as usize);
        return format!("{sign}{formatted}{}", UNITS[idx].0);
    }

    let formatted = trim_trailing_zeros(rounded, decimals as usize);
    format!("{sign}{formatted}{}", UNITS[idx].0)
}

fn trim_trailing_zeros(val: f64, decimals: usize) -> String {
    let mut s = format!("{val:.decimals$}");
    if decimals > 0 && s.contains('.') {
        while s.ends_with('0') {
            s.pop();
        }
        if s.ends_with('.') {
            s.pop();
        }
    }
    s
}

/// Formats a USD cost figure with `US$` prefix, thousands separators, and 2 decimal places:
/// - `946.42` -> `"US$946.42"`
/// - `1234.5` -> `"US$1,234.50"`
/// - `0.004` -> `"<US$0.01"`
/// - `0.0` -> `"US$0.00"`
pub fn format_usd(value: f64) -> String {
    if !value.is_finite() || value == 0.0 {
        return "US$0.00".to_owned();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    let abs = value.abs();
    if abs > 0.0 && abs < 0.01 {
        return format!("{sign}<US$0.01");
    }
    let cents = (abs * 100.0).round() as u64;
    let dollars = cents / 100;
    let frac = cents % 100;
    let dollars_grouped = group_thousands(dollars);
    format!("{sign}US${dollars_grouped}.{frac:02}")
}

/// Formats a `0.0..=1.0` fraction as an integer percentage (e.g., `0.86` -> `"86%"`).
pub fn format_percent(fraction: f64) -> String {
    if !fraction.is_finite() {
        return "0%".to_owned();
    }
    let pct = (fraction.clamp(0.0, 1.0) * 100.0).round() as u32;
    format!("{pct}%")
}

fn group_thousands(n: u64) -> String {
    let digits = n.to_string();
    let len = digits.len();
    let mut out = String::with_capacity(len + len / 3);
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (len - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compact_number_formatting_matches_bosun_scale() {
        assert_eq!(format_compact_number(0.0), "0");
        assert_eq!(format_compact_number(42.0), "42");
        assert_eq!(format_compact_number(999.0), "999");
        assert_eq!(format_compact_number(1_000.0), "1k");
        assert_eq!(format_compact_number(72_513.0), "72.5k");
        assert_eq!(format_compact_number(156_400.0), "156k");
        assert_eq!(format_compact_number(1_250_000.0), "1.25M");
        assert_eq!(format_compact_number(999_960.0), "1M");
        assert_eq!(format_compact_number(-12_340.0), "-12.3k");
    }

    #[test]
    fn usd_formatting_matches_bosun_convention() {
        assert_eq!(format_usd(0.0), "US$0.00");
        assert_eq!(format_usd(0.004), "<US$0.01");
        assert_eq!(format_usd(946.42), "US$946.42");
        assert_eq!(format_usd(12_345.6), "US$12,345.60");
    }

    #[test]
    fn paste_rule_converts_over_400kb_to_attachment() {
        let small = "a".repeat(1024);
        assert!(matches!(classify_paste(&small), PasteClassification::Inline(_)));

        let exact = "a".repeat(PASTE_TEXT_LIMIT);
        assert!(matches!(
            classify_paste(&exact),
            PasteClassification::Attachment { .. }
        )); // 400 KiB = 409,600 ASCII chars > MAX_COMMAND_TEXT_UNITS (100,000)

        let just_under_units = "a".repeat(MAX_COMMAND_TEXT_UNITS);
        assert!(matches!(
            classify_paste(&just_under_units),
            PasteClassification::Inline(_)
        ));

        let large = "x".repeat(PASTE_TEXT_LIMIT + 1);
        match classify_paste(&large) {
            PasteClassification::Attachment {
                filename,
                mime_type,
                byte_len,
                ..
            } => {
                assert!(filename.ends_with(".txt"));
                assert_eq!(mime_type, "text/plain");
                assert_eq!(byte_len, PASTE_TEXT_LIMIT + 1);
            }
            PasteClassification::Inline(_) => panic!("Expected attachment"),
        }
    }
}
