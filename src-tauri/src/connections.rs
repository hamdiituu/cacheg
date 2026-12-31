use std::sync::{Arc, Mutex};

use serde::Deserialize;

use crate::error::{AppError, Category, Result};
use crate::keys::{self, KeyMetadata, Scope, Search};
use crate::redaction::contains_known_secret_material;
use crate::servers::ServerDetails;
use crate::settings::confirmations;
use crate::storage::{ConnectionFields, ConnectionGroup, ConnectionProfile, Database, SecretBlobChange, ServerType};
use crate::supervisor::{self, Supervisor};
use crate::util::{new_id, now_ms};
use crate::vault::SecretVault;
use crate::{console, servers, summary};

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
    vault: Arc<SecretVault>,
    pub supervisor: Arc<Supervisor>,
    mutations: Mutex<()>,
}

impl Connections {
    pub fn new(db: Arc<Database>, vault: SecretVault, supervisor: Arc<Supervisor>) -> Self {
        Self { db, vault: Arc::new(vault), supervisor, mutations: Mutex::new(()) }
    }

    pub fn save_profile(&self, id: Option<&str>, input: ProfileInput) -> Result<ConnectionProfile> {
        let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
        let ProfileInput { fields, secret } = input;
        fields.validate()?;
        if [&fields.name, &fields.username, &fields.cluster_name]
            .into_iter()
            .any(|value| contains_known_secret_material(value))
        {
            return Err(AppError::validation("Use the password field to store credentials."));
        }
        let existing = id
            .map(|id| self.db.profile(id)?.ok_or_else(|| AppError::not_found("Connection profile not found.")))
            .transpose()?;
        let now = now_ms();
        let id = id.map_or_else(new_id, str::to_owned);
        let key = format!("profile:{id}");
        let change_secret = !matches!(secret, PasswordChange::Keep);
        let (change, has_secret) = match secret {
            _ if !fields.server_type.supports_password() => (SecretBlobChange::Clear, false),
            PasswordChange::Keep => {
                (SecretBlobChange::Keep, existing.as_ref().is_some_and(|profile| profile.has_secret))
            }
            PasswordChange::Clear => (SecretBlobChange::Clear, false),
            PasswordChange::Replace { password } => {
                (SecretBlobChange::Replace(self.vault.seal(&key, &password)?), true)
            }
        };
        let reset_connection = existing.as_ref().is_some_and(|profile| {
            !profile.fields.same_endpoint(&fields) || (change_secret && (profile.has_secret || has_secret))
        });
        let read_only_changed = existing.as_ref().is_some_and(|profile| profile.fields.read_only != fields.read_only);
        let profile = ConnectionProfile {
            id,
            fields,
            has_secret,
            created_at: existing.map_or(now, |p| p.created_at),
            updated_at: now,
        };
        self.db.save_profile(&profile, change)?;
        if reset_connection {
            self.supervisor.disconnect(&profile.id);
        } else if read_only_changed {
            self.supervisor.clear_consoles(&profile.id);
        }
        Ok(profile)
    }

    pub fn delete_profile(&self, id: &str) -> Result<()> {
        let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
        self.db.remove_profile(id)?;
        self.supervisor.disconnect(id);
        Ok(())
    }

    pub async fn connect(&self, id: &str) -> Result<ServerDetails> {
        let attempt = {
            let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
            let profile = self.db.profile(id)?.ok_or_else(|| AppError::not_found("Connection profile not found."))?;
            let key = profile.has_secret.then(|| format!("profile:{id}"));
            self.supervisor.connect(id, profile.fields, read_password(self.vault.clone(), key))?
        };
        supervisor::wait(attempt).await
    }

    pub(crate) fn open_console(&self, id: &str, session_id: String, database: i32) -> Result<()> {
        let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
        let fields = self.key_profile(id)?.fields;
        self.supervisor.open_console(id, session_id, console::Session::new(fields.server_type, database)?)
    }

    pub(crate) async fn run_console(
        &self,
        id: &str,
        session_id: &str,
        input: console::Input,
    ) -> Result<console::Output> {
        let (job, key) = {
            let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
            let profile = self.key_profile(id)?;
            let key = profile.has_secret.then(|| format!("profile:{id}"));
            let asks = confirmations(&self.db.app_settings(), profile.fields.server_type == ServerType::Memcached);
            match self.supervisor.prepare_console(id, session_id, input, profile.fields, &asks)? {
                console::Prepared::Output(output) => return Ok(output),
                console::Prepared::Job(job) => (job, key),
            }
        };
        job.run(read_password(self.vault.clone(), key)).await
    }

    pub(crate) async fn console_catalog(&self, id: &str) -> Result<Vec<console::Suggestion>> {
        let (profile, _, mut cancelled) = self.live_profile(id)?;
        if profile.fields.server_type == ServerType::Hazelcast {
            return Err(AppError::validation("Hazelcast has no command console."));
        }
        let key = profile.has_secret.then(|| format!("profile:{id}"));
        tokio::select! {
            biased;
            _ = cancelled.changed() => Err(servers::cancelled()),
            result = tokio::time::timeout(
                servers::CONNECT_TIMEOUT * 2,
                console::suggestions(profile.fields, read_password(self.vault.clone(), key)),
            ) => result.map_err(|_| servers::timeout()),
        }
    }

    pub(crate) async fn server_summary(&self, id: &str) -> Result<summary::Summary> {
        let (profile, details, mut cancelled) = self.live_profile(id)?;
        let key = profile.has_secret.then(|| format!("profile:{id}"));
        tokio::select! {
            biased;
            _ = cancelled.changed() => Err(servers::cancelled()),
            result = tokio::time::timeout(
                servers::CONNECT_TIMEOUT * 3,
                summary::read(profile.fields, details, read_password(self.vault.clone(), key)),
            ) => result.unwrap_or_else(|_| Err(servers::timeout())),
        }
    }

    fn live_profile(&self, id: &str) -> Result<(ConnectionProfile, ServerDetails, tokio::sync::watch::Receiver<()>)> {
        let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
        let profile = self.key_profile(id)?;
        let (details, cancelled) = self.supervisor.live_details(id)?;
        Ok((profile, details, cancelled))
    }

    pub(crate) fn start_keys(&self, id: &str, request_id: String, search: Search) -> Result<()> {
        let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
        let profile = self.key_profile(id)?;
        let key = profile.has_secret.then(|| format!("profile:{id}"));
        self.supervisor.start_keys(id, request_id, profile.fields, search, read_password(self.vault.clone(), key))
    }

    pub(crate) fn start_value(&self, id: &str, request_id: String, input: keys::values::Input) -> Result<()> {
        let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
        let profile = self.key_profile(id)?;
        let key = profile.has_secret.then(|| format!("profile:{id}"));
        self.supervisor.start_value(id, request_id, profile.fields, input, read_password(self.vault.clone(), key))
    }

    pub(crate) async fn write_key(
        &self,
        id: &str,
        request_id: &str,
        input: keys::values::write::Input,
    ) -> Result<keys::values::write::Written> {
        use keys::values::write;
        let (profile, access) = {
            let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
            let profile = self.key_profile(id)?;
            writable(&profile)?;
            (profile, self.supervisor.write_access(id, request_id, input.action == write::Action::Create)?)
        };
        let key = profile.has_secret.then(|| format!("profile:{id}"));
        // Keep the per-profile write permit through the confirmed reply.
        let _transport = access._transport;
        tokio::time::timeout(
            std::time::Duration::from_secs(24),
            write::apply(input, profile.fields, access.address, access.guard, read_password(self.vault.clone(), key)),
        )
        .await
        .unwrap_or_else(|_| Err(write::unknown()))
    }

    pub(crate) async fn key_maps(&self, id: &str) -> Result<Vec<String>> {
        let (fields, access) = {
            let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
            (self.key_profile(id)?.fields, self.supervisor.key_access(id, false)?)
        };
        if fields.server_type != ServerType::Hazelcast {
            return Err(AppError::validation("Map listing requires a Hazelcast connection."));
        }
        let address = access.address.clone();
        access.run(async |cached| keys::maps(cached, &address, &fields.cluster_name).await).await
    }

    pub(crate) async fn key_databases(&self, id: &str) -> Result<Option<Vec<keys::DatabaseInfo>>> {
        let (profile, access) = {
            let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
            (self.key_profile(id)?, self.supervisor.key_access(id, false)?)
        };
        let key = profile.has_secret.then(|| format!("profile:{id}"));
        access
            .run(async move |cached| {
                keys::databases(cached, profile.fields, read_password(self.vault.clone(), key)).await
            })
            .await
    }

    pub(crate) async fn preview_keys(
        &self,
        id: &str,
        input: keys::values::preview::Input,
    ) -> Result<Vec<keys::values::preview::Preview>> {
        let (profile, access) = {
            let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
            (self.key_profile(id)?, self.supervisor.key_access(id, true)?)
        };
        let key = profile.has_secret.then(|| format!("profile:{id}"));
        let address = access.address.clone();
        access
            .run(async move |cached| {
                keys::values::preview::read(
                    cached,
                    profile.fields,
                    address,
                    input,
                    read_password(self.vault.clone(), key),
                )
                .await
            })
            .await
    }

    pub(crate) async fn inspect_keys(
        &self,
        id: &str,
        scope: Scope,
        names: Vec<String>,
        include_size: bool,
    ) -> Result<Vec<KeyMetadata>> {
        let (profile, access) = {
            let _mutation = self.mutations.lock().unwrap_or_else(|error| error.into_inner());
            (self.key_profile(id)?, self.supervisor.key_access(id, false)?)
        };
        let key = profile.has_secret.then(|| format!("profile:{id}"));
        let address = access.address.clone();
        access
            .run(async move |cached| {
                keys::inspect(
                    cached,
                    profile.fields,
                    address,
                    scope,
                    names,
                    include_size,
                    read_password(self.vault.clone(), key),
                )
                .await
            })
            .await
    }

    fn key_profile(&self, id: &str) -> Result<ConnectionProfile> {
        self.db.profile(id)?.ok_or_else(|| AppError::not_found("Connection profile not found."))
    }

    pub async fn test(&self, id: Option<&str>, request_id: &str, input: ProfileInput) -> Result<ServerDetails> {
        let ProfileInput { fields, secret } = input;
        fields.validate()?;
        let key = match (fields.server_type.supports_password(), &secret, id) {
            (true, PasswordChange::Keep, Some(id)) => Some(format!("profile:{id}")),
            _ => None,
        };
        let credential = async {
            match secret {
                PasswordChange::Replace { password } if fields.server_type.supports_password() => Ok(Some(password)),
                _ => read_password(self.vault.clone(), key).await,
            }
        };
        self.supervisor.test(request_id, fields.clone(), credential).await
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

async fn read_password(vault: Arc<SecretVault>, key: Option<String>) -> Result<Option<String>> {
    let Some(key) = key else { return Ok(None) };
    let unavailable = || {
        AppError::new(
            Category::SecureStorageFailure,
            "The stored password could not be read. Enter it again in the connection profile.",
        )
    };
    tokio::task::spawn_blocking(move || vault.get(&key)).await.map_err(|_| unavailable())?.map_err(|_| unavailable())
}

/// Gate for mutations against a remote server. Pass the current saved profile before dispatching a write.
pub fn writable(profile: &ConnectionProfile) -> Result<()> {
    if profile.fields.read_only {
        Err(AppError::new(Category::ReadOnly, "This connection is read-only."))
    } else {
        Ok(())
    }
}
