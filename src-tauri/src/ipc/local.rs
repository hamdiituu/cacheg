use serde_json::{Value, json};

use super::{Ipc, Payload};
use crate::audit::AuditContext;
use crate::error::{AppError, Result};
use crate::redaction::value_contains_known_secret_material;
use crate::settings::{as_integer, check_confirmations, normalize_settings};

impl Ipc {
    pub(super) async fn local_request(&self, name: &str, payload: &Payload) -> Result<Value> {
        let (db, input, id) = (&self.db, &payload.0, payload.text("id"));
        let save = |category, action, summary, operation: &dyn Fn() -> Result<Value>| {
            let context = AuditContext::new(category, action, "write", summary);
            self.audit.run(context, || {
                if value_contains_known_secret_material(input) {
                    return Err(AppError::validation("Remove credential material before saving."));
                }
                operation()
            })
        };
        match name {
            "system:info" => Ok(json!({
                "appVersion": self.version, "platform": std::env::consts::OS,
                "updatesConfigured": self.updates.is_configured(),
            })),
            "workspace:save" => {
                let state = &input["state"];
                if value_contains_known_secret_material(state) {
                    return Err(AppError::validation("Remove credential material before saving the workspace."));
                }
                db.save_workspace(state).map(|()| Value::Null)
            }
            "workspace:load" => Ok(db.workspace()?.unwrap_or(Value::Null)),
            "workspace:recover" => {
                self.connections.supervisor.clear_page_sessions();
                Ok(self.recovery.lock().unwrap().clone())
            }
            "workspace:remember" => {
                *self.recovery.lock().unwrap() = payload.0["state"].clone();
                Ok(Value::Null)
            }
            "settings:save" => {
                let result = save("settings", "settings.save", "Save application settings", &|| {
                    check_confirmations(&input["settings"])?;
                    let settings = normalize_settings(&input["settings"]);
                    db.set_setting("app", &settings.to_string())?;
                    self.connections
                        .supervisor
                        .set_idle_seconds(settings["connections"]["idleSeconds"].as_u64().unwrap_or(300));
                    Ok(Value::Null)
                });
                self.audit.prune_safely();
                result
            }
            "settings:load" => Ok(normalize_settings(&db.app_settings())),
            "saved:list" => db.saved_library(),
            "saved:folder:create" => {
                save("saved", "folder.create", "Create saved folder", &|| db.create_saved_folder(input))
            }
            "saved:folder:update" => {
                save("saved", "folder.update", "Update saved folder", &|| db.update_saved_folder(input))
            }
            "saved:folder:delete" => {
                save("saved", "folder.delete", "Delete saved folder", &|| db.delete_saved_folder(id))
            }
            "saved:item:create" => save("saved", "note.create", "Save note", &|| db.save_item(input)),
            "saved:item:update" => save("saved", "note.update", "Update saved note", &|| db.save_item(input)),
            "saved:item:delete" => {
                save("saved", "note.delete", "Delete saved note", &|| db.delete_saved_item(id).map(|()| Value::Null))
            }
            "audit:list" => {
                let number = |name: &str| as_integer(&input[name]).unwrap_or_default();
                db.list_audit(&input["filter"], number("limit"), number("offset"))
            }
            "audit:summary" => self.audit.summary(&input["filter"], payload.text("bucket")),
            "audit:delete" => self.audit.delete_entry(id).map(|count| json!({ "deleted": count })),
            "audit:clear" => self.audit.clear(&input["filter"]).map(|count| json!({ "deleted": count })),
            "updates:check" => Ok(self.updates.check().await),
            "updates:install" => self.updates.install().await.map(|()| Value::Null),
            "updates:dismiss" => {
                self.updates.dismiss();
                Ok(Value::Null)
            }
            _ => Err(AppError::validation("Unknown local operation.")),
        }
    }
}
