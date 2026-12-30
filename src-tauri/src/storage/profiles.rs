use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};

use super::{Database, Persist};
use crate::error::Result;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionGroup {
    pub id: String,
    pub name: String,
    pub collapsed: bool,
    pub sort_order: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionFields {
    pub group_id: Option<String>,
    pub name: String,
    pub color: Option<String>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub tls: bool,
    pub read_only: bool,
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

const PROFILE_COLUMNS: &str = "id, group_id, name, color, host, port, username, tls, read_only, created_at, updated_at";
const HAS_SECRET: &str = "EXISTS (SELECT 1 FROM secrets WHERE secrets.key = 'profile:' || connection_profiles.id)";

fn profile(row: &Row) -> rusqlite::Result<ConnectionProfile> {
    Ok(ConnectionProfile {
        id: row.get("id")?,
        fields: ConnectionFields {
            group_id: row.get("group_id")?,
            name: row.get("name")?,
            color: row.get("color")?,
            host: row.get("host")?,
            port: row.get("port")?,
            username: row.get("username")?,
            tls: row.get("tls")?,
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
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                   group_id = excluded.group_id, name = excluded.name, color = excluded.color,
                   host = excluded.host, port = excluded.port, username = excluded.username,
                   tls = excluded.tls, read_only = excluded.read_only, updated_at = excluded.updated_at"
            ),
            params![
                p.id,
                f.group_id,
                f.name,
                f.color,
                f.host,
                f.port,
                f.username,
                f.tls,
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
