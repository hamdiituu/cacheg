use serde_json::{Value, json};

use super::{Ipc, Payload};
use crate::console::rules::{commands, default_confirmations};
use crate::error::{AppError, Result};

impl Ipc {
    pub(super) async fn console_request(&self, name: &str, payload: &Payload) -> Result<Value> {
        let id = payload.text("id");
        let session_id = payload.text("sessionId");
        let connections = &self.connections;
        match name {
            "open" => {
                let database = payload.0["database"].as_i64().unwrap_or_default() as i32;
                connections.open_console(id, session_id.into(), database)?;
                Ok(Value::Null)
            }
            "run" => connections.run_console(id, session_id, payload.parse()?).await.map(|output| json!(output)),
            "stop" => {
                let sequence = payload.0["sequence"].as_u64().unwrap_or_default() as u32;
                connections.supervisor.stop_console(id, session_id, sequence);
                Ok(Value::Null)
            }
            "close" => {
                connections.supervisor.close_console(id, session_id);
                Ok(Value::Null)
            }
            "commands" => {
                let lists = |memcached| json!({ "commands": commands(memcached), "defaults": default_confirmations(memcached) });
                Ok(json!({ "redis": lists(false), "memcached": lists(true) }))
            }
            "catalog" => connections.console_catalog(id).await.map(|catalog| json!(catalog)),
            _ => Err(AppError::validation("Unknown console operation.")),
        }
    }
}
