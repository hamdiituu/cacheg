use std::sync::{Arc, Mutex};

use serde::Deserialize;

use crate::error::{AppError, Result};
use crate::redaction::contains_known_secret_material;
use crate::storage::{ConnectionFields, ConnectionGroup, ConnectionProfile, Database, SecretBlobChange};
use crate::util::{new_id, now_ms};
use crate::vault::SecretVault;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
enum PasswordChange {
    Keep,
    Clear,
    Replace { password: String },
}

#[derive(Deserialize)]
pub struct ProfileInput {
    #[serde(flatten)]
    fields: ConnectionFields,
    secret: PasswordChange,
}

pub struct Connections {
    db: Arc<Database>,
    vault: SecretVault,
    mutations: Mutex<()>,
}

impl Connections {
    pub fn new(db: Arc<Database>, vault: SecretVault) -> Self {
        Self { db, vault, mutations: Mutex::new(()) }
    }

    pub fn save_profile(&self, id: Option<&str>, input: ProfileInput) -> Result<ConnectionProfile> {
        let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
        let ProfileInput { fields, secret } = input;
        if [&fields.name, &fields.username].into_iter().any(|value| contains_known_secret_material(value)) {
            return Err(AppError::validation("Use the password field to store credentials."));
        }
        let existing = id
            .map(|id| self.db.profile(id)?.ok_or_else(|| AppError::not_found("Connection profile not found.")))
            .transpose()?;
        let now = now_ms();
        let id = id.map_or_else(new_id, str::to_owned);
        let key = format!("profile:{id}");
        let (change, has_secret) = match secret {
            PasswordChange::Keep => {
                (SecretBlobChange::Keep, existing.as_ref().is_some_and(|profile| profile.has_secret))
            }
            PasswordChange::Clear => (SecretBlobChange::Clear, false),
            PasswordChange::Replace { password } => {
                (SecretBlobChange::Replace(self.vault.seal(&key, &password)?), true)
            }
        };
        let profile = ConnectionProfile {
            id,
            fields,
            has_secret,
            created_at: existing.map_or(now, |p| p.created_at),
            updated_at: now,
        };
        self.db.save_profile(&profile, change)?;
        Ok(profile)
    }

    pub fn delete_profile(&self, id: &str) -> Result<()> {
        let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
        self.db.remove_profile(id)
    }

    pub fn create_group(&self, name: &str) -> Result<ConnectionGroup> {
        self.group(None, name, false, 0)
    }

    pub fn group(&self, id: Option<&str>, name: &str, collapsed: bool, sort_order: i64) -> Result<ConnectionGroup> {
        let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
        if contains_known_secret_material(name) {
            return Err(AppError::validation("Group names cannot contain credentials."));
        }
        let groups = self.db.groups()?;
        let existing = groups.iter().find(|group| Some(group.id.as_str()) == id);
        if id.is_some() && existing.is_none() {
            return Err(AppError::not_found("Connection group not found."));
        }
        if groups.iter().any(|group| Some(group.id.as_str()) != id && group.name.to_lowercase() == name.to_lowercase())
        {
            return Err(AppError::validation("A group with this name already exists."));
        }
        let group = ConnectionGroup {
            id: id.map_or_else(new_id, str::to_owned),
            name: name.into(),
            collapsed,
            sort_order,
            created_at: existing.map_or_else(now_ms, |group| group.created_at),
        };
        self.db.save_group(&group)?;
        Ok(group)
    }

    pub fn delete_group(&self, id: &str) -> Result<()> {
        let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
        self.db.remove_group(id)
    }
}
