use serde::Deserialize;
use serde_json::{Value, json};

use super::{Ipc, Payload};
use crate::audit::AuditContext;
use crate::error::{AppError, Result};
use crate::keys::{Scope, Search};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Inspect {
    scope: Scope,
    names: Vec<String>,
    include_size: bool,
}

impl Ipc {
    pub(super) async fn key_request(&self, name: &str, payload: &Payload) -> Result<Value> {
        let id = payload.text("id");
        let request_id = payload.text("requestId");
        let connections = &self.connections;
        match name {
            "start" => {
                let search: Search = payload.parse()?;
                connections.start_keys(id, request_id.into(), search)?;
                Ok(Value::Null)
            }
            "next" => connections.supervisor.next_keys(id, request_id).await.map(|page| json!(page)),
            "stop" => {
                connections.supervisor.stop_keys(id, request_id).await;
                Ok(Value::Null)
            }
            "value-start" => {
                connections.start_value(id, request_id.into(), payload.parse()?)?;
                Ok(Value::Null)
            }
            "value-next" => connections.supervisor.next_value(id, request_id).await.map(|page| json!(page)),
            "value-stop" => {
                connections.supervisor.stop_value(id, request_id).await;
                Ok(Value::Null)
            }
            "write" => {
                let input: crate::keys::values::write::Input = payload.parse()?;
                let (action, summary) = input.action.audit();
                let context = AuditContext {
                    connection_id: Some(id.into()),
                    ..AuditContext::new("connection", action, "write", summary)
                };
                self.audit
                    .run_async(context, async {
                        connections.write_key(id, request_id, input).await.map(|written| json!(written))
                    })
                    .await
            }
            "preview" => connections.preview_keys(id, payload.parse()?).await.map(|values| json!(values)),
            "databases" => connections.key_databases(id).await.map(|databases| json!(databases)),
            "maps" => connections.key_maps(id).await.map(|maps| json!(maps)),
            "inspect" => {
                let encoded_len: usize =
                    payload.0["names"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::len).sum();
                if encoded_len > crate::keys::MAX_ENCODED_NAMES {
                    return Err(AppError::validation("The key metadata request exceeds 16 MiB of names."));
                }
                let input: Inspect = payload.parse()?;
                if input.include_size && input.names.len() != 1 && !matches!(input.scope, Scope::Redis { .. }) {
                    return Err(AppError::validation("Open one key to request its size."));
                }
                connections.inspect_keys(id, input.scope, input.names, input.include_size).await.map(|keys| json!(keys))
            }
            _ => Err(AppError::validation("Unknown key operation.")),
        }
    }
}
