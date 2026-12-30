use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};

use super::{Database, Persist};
use crate::error::{AppError, Result};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionGroup {
    pub id: String,
    pub name: String,
    pub collapsed: bool,
    pub sort_order: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ServerType {
    Redis,
    Valkey,
    Memcached,
    Hazelcast,
}

impl ServerType {
    pub fn supports_password(self) -> bool {
        matches!(self, Self::Redis | Self::Valkey)
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Redis => "redis",
            Self::Valkey => "valkey",
            Self::Memcached => "memcached",
            Self::Hazelcast => "hazelcast",
        }
    }

    fn read(row: &Row) -> rusqlite::Result<Self> {
        match row.get::<_, String>("server_type")?.as_str() {
            "redis" => Ok(Self::Redis),
            "valkey" => Ok(Self::Valkey),
            "memcached" => Ok(Self::Memcached),
            "hazelcast" => Ok(Self::Hazelcast),
            _ => Err(rusqlite::Error::InvalidQuery),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionFields {
    pub group_id: Option<String>,
    pub name: String,
    pub color: Option<String>,
    pub server_type: ServerType,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub tls: bool,
    pub ca_file: Option<String>,
    pub tls_insecure: bool,
    pub database: i32,
    pub cluster_name: String,
    pub read_only: bool,
}

impl ConnectionFields {
    pub fn validate(&self) -> Result<()> {
        if self.port == 0
            || self.host.is_empty()
            || self.host.len() > 253
            || !self.host.bytes().all(|ch| ch.is_ascii_alphanumeric() || b"._:[]%-".contains(&ch))
        {
            return Err(AppError::validation("Enter a hostname or IP address and a valid port."));
        }
        let redis = self.server_type.supports_password();
        if self.database < 0 || (!redis && (!self.username.is_empty() || self.tls || self.database != 0)) {
            return Err(AppError::validation("These connection options are unavailable for this server type."));
        }
        if (!self.tls && (self.ca_file.is_some() || self.tls_insecure))
            || self.ca_file.as_ref().is_some_and(|path| path.trim().is_empty() || path.contains('\0'))
        {
            return Err(AppError::validation("Enter a valid CA file path with TLS enabled."));
        }
        if match self.server_type {
            ServerType::Hazelcast => {
                self.cluster_name.trim().is_empty() || self.cluster_name.encode_utf16().count() > 255
            }
            _ => !self.cluster_name.is_empty(),
        } {
            return Err(AppError::validation("A cluster name is required for Hazelcast only."));
        }
        Ok(())
    }

    pub fn same_endpoint(&self, other: &Self) -> bool {
        self.server_type == other.server_type
            && self.host == other.host
            && self.port == other.port
            && self.username == other.username
            && self.tls == other.tls
            && self.ca_file == other.ca_file
            && self.tls_insecure == other.tls_insecure
            && self.database == other.database
            && self.cluster_name == other.cluster_name
    }

    pub fn hostname(&self) -> &str {
        self.host.strip_prefix('[').and_then(|host| host.strip_suffix(']')).unwrap_or(&self.host)
    }

    pub fn address(&self) -> String {
        let host = self.hostname();
        if host.contains(':') { format!("[{host}]:{}", self.port) } else { format!("{host}:{}", self.port) }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfile {
    pub id: String,
    #[serde(flatten)]
    pub fields: ConnectionFields,
    pub has_secret: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

pub enum SecretBlobChange {
    Keep,
    Clear,
    Replace(Vec<u8>),
}

const PROFILE_COLUMNS: &str = "id, group_id, name, color, server_type, host, port, username, tls, ca_file, tls_insecure, database_number, cluster_name, read_only, created_at, updated_at";
const HAS_SECRET: &str = "EXISTS (SELECT 1 FROM secrets WHERE secrets.key = 'profile:' || connection_profiles.id)";

fn profile(row: &Row) -> rusqlite::Result<ConnectionProfile> {
    Ok(ConnectionProfile {
        id: row.get("id")?,
        fields: ConnectionFields {
            group_id: row.get("group_id")?,
            name: row.get("name")?,
            color: row.get("color")?,
            server_type: ServerType::read(row)?,
            host: row.get("host")?,
            port: row.get("port")?,
            username: row.get("username")?,
            tls: row.get("tls")?,
            ca_file: row.get("ca_file")?,
            tls_insecure: row.get("tls_insecure")?,
            database: row.get("database_number")?,
            cluster_name: row.get("cluster_name")?,
            read_only: row.get("read_only")?,
        },
        has_secret: row.get("has_secret")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn group(row: &Row) -> rusqlite::Result<ConnectionGroup> {
    Ok(ConnectionGroup {
        id: row.get(0)?,
        name: row.get(1)?,
        collapsed: row.get(2)?,
        sort_order: row.get(3)?,
        created_at: row.get(4)?,
    })
}

impl Database {
    pub fn profiles(&self) -> Result<Vec<ConnectionProfile>> {
        let db = self.lock();
        db.prepare(&format!(
            "SELECT {PROFILE_COLUMNS}, {HAS_SECRET} AS has_secret FROM connection_profiles ORDER BY name ASC"
        ))
        .and_then(|mut statement| statement.query_map([], profile)?.collect())
        .persist("list profiles")
    }

    pub fn profile(&self, id: &str) -> Result<Option<ConnectionProfile>> {
        self.lock()
            .query_row(
                &format!("SELECT {PROFILE_COLUMNS}, {HAS_SECRET} AS has_secret FROM connection_profiles WHERE id = ?"),
                [id],
                profile,
            )
            .optional()
            .persist("read profile")
    }

    /// Commit the public fields and credential change together.
    pub fn save_profile(&self, p: &ConnectionProfile, secret: SecretBlobChange) -> Result<()> {
        let mut db = self.lock();
        let tx = db.transaction().persist("save profile")?;
        let f = &p.fields;
        tx.execute(
            &format!(
                "INSERT INTO connection_profiles ({PROFILE_COLUMNS})
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                   group_id = excluded.group_id, name = excluded.name, color = excluded.color,
                   server_type = excluded.server_type, host = excluded.host, port = excluded.port, username = excluded.username,
                   tls = excluded.tls, ca_file = excluded.ca_file, tls_insecure = excluded.tls_insecure,
                   database_number = excluded.database_number, cluster_name = excluded.cluster_name, read_only = excluded.read_only, updated_at = excluded.updated_at"
            ),
            params![
                p.id,
                f.group_id,
                f.name,
                f.color,
                f.server_type.as_str(),
                f.host,
                f.port,
                f.username,
                f.tls,
                f.ca_file,
                f.tls_insecure,
                f.database,
                f.cluster_name,
                f.read_only,
                p.created_at,
                p.updated_at
            ],
        )
        .persist("save profile")?;
        let key = format!("profile:{}", p.id);
        match secret {
            SecretBlobChange::Keep => {}
            SecretBlobChange::Clear => {
                tx.execute("DELETE FROM secrets WHERE key = ?", [key]).persist("clear password")?;
            }
            SecretBlobChange::Replace(blob) => {
                tx.execute(
                    "INSERT INTO secrets (key, blob, created_at, updated_at) VALUES (?, ?, ?3, ?3)
                     ON CONFLICT(key) DO UPDATE SET blob = excluded.blob, updated_at = excluded.updated_at",
                    params![key, blob, p.updated_at],
                )
                .persist("save password")?;
            }
        }
        tx.commit().persist("save profile")
    }

    pub fn remove_profile(&self, id: &str) -> Result<()> {
        let mut db = self.lock();
        let tx = db.transaction().persist("delete profile")?;
        tx.execute("DELETE FROM secrets WHERE key = ?", [format!("profile:{id}")]).persist("delete password")?;
        let removed = tx.execute("DELETE FROM connection_profiles WHERE id = ?", [id]).persist("delete profile")?;
        if removed == 0 {
            return Err(crate::error::AppError::not_found("Connection profile not found."));
        }
        tx.commit().persist("delete profile")
    }

    pub fn groups(&self) -> Result<Vec<ConnectionGroup>> {
        let db = self.lock();
        db.prepare(
            "SELECT id, name, collapsed, sort_order, created_at FROM connection_groups
             ORDER BY sort_order ASC, name ASC",
        )
        .and_then(|mut statement| statement.query_map([], group)?.collect())
        .persist("list groups")
    }

    pub fn save_group(&self, g: &ConnectionGroup) -> Result<()> {
        self.lock()
            .execute(
                "INSERT INTO connection_groups (id, name, collapsed, sort_order, created_at)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                   name = excluded.name, collapsed = excluded.collapsed, sort_order = excluded.sort_order",
                params![g.id, g.name, g.collapsed, g.sort_order, g.created_at],
            )
            .persist("save group")?;
        Ok(())
    }

    pub fn remove_group(&self, id: &str) -> Result<()> {
        self.lock().execute("DELETE FROM connection_groups WHERE id = ?", [id]).persist("delete group")?;
        Ok(())
    }
}
