//! Mirrors the application settings in the shared TypeScript domain.
use serde_json::{Value, json};

use crate::console::rules::{confirmation_list, default_confirmations};
use crate::error::{AppError, Result};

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
        "views": {
            "keys": if source["views"]["keys"] == "list" { "list" } else { "table" },
            "values": if source["views"]["values"] == "plain" { "plain" } else { "table" },
        },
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
        // Null stands for the defaults, so a list that cannot be read never turns confirmations off.
        "confirmations": {
            "redis": confirmation_list(&source["confirmations"]["redis"], false),
            "memcached": confirmation_list(&source["confirmations"]["memcached"], true),
        },
    })
}

/// The console commands that ask first, from the stored settings.
pub fn confirmations(settings: &Value, memcached: bool) -> Vec<String> {
    let name = if memcached { "memcached" } else { "redis" };
    confirmation_list(&settings["confirmations"][name], memcached).unwrap_or_else(|| default_confirmations(memcached))
}

/// Reports an entry the console cannot run, instead of storing the defaults in its place.
pub fn check_confirmations(settings: &Value) -> Result<()> {
    for (name, memcached) in [("redis", false), ("memcached", true)] {
        let list = &settings["confirmations"][name];
        if !list.is_null() && confirmation_list(list, memcached).is_none() {
            return Err(AppError::validation("The confirmation list holds a command that the console cannot run."));
        }
    }
    Ok(())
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
        assert_eq!(out["views"], json!({ "keys": "table", "values": "table" }));
        let views =
            |keys, values| normalize_settings(&json!({ "views": { "keys": keys, "values": values } }))["views"].clone();
        assert_eq!(views("list", "plain"), json!({ "keys": "list", "values": "plain" }));
        assert_eq!(views("plain", "list"), out["views"]);
    }

    #[test]
    fn confirmation_lists_fall_back_to_the_defaults_and_keep_an_empty_choice() {
        let asks = |value: Value| confirmations(&json!({ "confirmations": { "redis": value } }), false);
        let defaults = default_confirmations(false);
        assert_eq!(confirmations(&Value::Null, false), defaults);
        assert_eq!(confirmations(&json!({ "confirmations": "x" }), true), default_confirmations(true));
        for bad in [json!(null), json!("DEL"), json!([1]), json!(["SET", "NOPE"])] {
            assert_eq!(asks(bad), defaults);
        }
        assert_eq!(asks(json!([])), Vec::<String>::new());
        assert_eq!(asks(json!(["set"])), ["SET"]);
        let out = normalize_settings(&json!({ "confirmations": { "redis": ["get", "DEL"], "memcached": ["bad"] } }));
        assert_eq!(out["confirmations"], json!({ "redis": ["DEL", "GET"], "memcached": null }));
        assert!(check_confirmations(&out).is_ok());
        assert!(check_confirmations(&json!({ "confirmations": { "redis": ["MONITOR"] } })).is_err());
    }
}
