//! Mirrors the application settings in the shared TypeScript domain.
use serde_json::{Value, json};

pub fn as_integer(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_f64().filter(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0).map(|n| n as i64))
}

fn integer(value: &Value, min: i64, max: i64, fallback: i64) -> i64 {
    as_integer(value).filter(|n| (min..=max).contains(n)).unwrap_or(fallback)
}

pub fn normalize_settings(source: &Value) -> Value {
    let (editor, audit) = (&source["editor"], &source["audit"]);
    let theme = source["theme"].as_str().filter(|theme| matches!(*theme, "light" | "system")).unwrap_or("dark");
    json!({
        "theme": theme,
        "editor": {
            "fontSize": integer(&editor["fontSize"], 8, 72, 13),
            "mouseWheelZoom": editor["mouseWheelZoom"].as_bool().unwrap_or(true),
            "tabSize": integer(&editor["tabSize"], 1, 16, 2),
            "wordWrap": editor["wordWrap"].as_bool().unwrap_or(false),
            "minimap": editor["minimap"].as_bool().unwrap_or(false),
        },
        "toolbar": {
            "note": source["toolbar"]["note"].as_bool().unwrap_or(true),
            "search": source["toolbar"]["search"].as_bool().unwrap_or(true),
        },
        "connections": { "idleSeconds": integer(&source["connections"]["idleSeconds"], 0, 86_400, 300) },
        "audit": {
            "retentionDays": integer(&audit["retentionDays"], 1, 36_500, 90),
            "maxEntries": integer(&audit["maxEntries"], 100, 1_000_000, 50_000),
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_valid_preferences_and_replaces_invalid_ones() {
        let out = normalize_settings(&json!({
            "theme": "light", "editor": { "fontSize": 200, "tabSize": 4 },
            "audit": { "retentionDays": 12, "maxEntries": 2 },
        }));
        assert_eq!(out["theme"], "light");
        assert_eq!(out["editor"]["fontSize"], 13);
        assert_eq!(out["editor"]["tabSize"], 4);
        assert_eq!(out["audit"]["retentionDays"], 12);
        assert_eq!(out["audit"]["maxEntries"], 50_000);
    }
}
