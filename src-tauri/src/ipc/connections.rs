use serde_json::{Value, json};

use super::{Ipc, Payload};
use crate::audit::AuditContext;
use crate::error::{AppError, Result};
use crate::settings::as_integer;

impl Ipc {
    pub(super) fn connection_request(&self, name: &str, payload: &Payload) -> Result<Value> {
        let connections = &self.connections;
        let id = payload.text("id");
        let name_field = payload.text("name");
        let context = |action, summary, profile_id| AuditContext {
            connection_id: profile_id,
            ..AuditContext::new("connection", action, "connection", summary)
        };
        match name {
            "list-groups" => self.db.groups().map(|groups| json!(groups)),
            "list-profiles" => self.db.profiles().map(|profiles| json!(profiles)),
            "create-group" => self.audit.run(context("group.create", "Create connection group", None), || {
                connections.create_group(name_field).map(|group| json!(group))
            }),
            "update-group" => self.audit.run(context("group.update", "Update connection group", None), || {
                connections
                    .group(
                        Some(id),
                        name_field,
                        payload.0["collapsed"] == true,
                        as_integer(&payload.0["sortOrder"]).unwrap_or_default(),
                    )
                    .map(|_| Value::Null)
            }),
            "delete-group" => self.audit.run(context("group.delete", "Delete connection group", None), || {
                connections.delete_group(id).map(|()| Value::Null)
            }),
            "create-profile" => self.audit.run(context("profile.create", "Create connection profile", None), || {
                connections.save_profile(None, payload.parse()?).map(|profile| json!(profile))
            }),
            "update-profile" => {
                self.audit.run(context("profile.update", "Update connection profile", Some(id.into())), || {
                    connections.save_profile(Some(id), payload.parse()?).map(|profile| json!(profile))
                })
            }
            "delete-profile" => {
                self.audit.run(context("profile.delete", "Delete connection profile", Some(id.into())), || {
                    connections.delete_profile(id).map(|()| Value::Null)
                })
            }
            _ => Err(AppError::validation("Unknown connection operation.")),
        }
    }
}
