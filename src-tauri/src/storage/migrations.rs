use rusqlite::{Connection, TransactionBehavior};

pub(super) const APP_ID: i64 = 0x43414348;

pub fn migrate_up(db: &mut Connection) -> rusqlite::Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let version: i64 = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
    let app_id: i64 = tx.pragma_query_value(None, "application_id", |row| row.get(0))?;
    match (app_id, version) {
        (0, 0) => {
            tx.execute_batch(include_str!("v1.sql"))?;
            tx.pragma_update(None, "application_id", APP_ID)?;
            tx.pragma_update(None, "user_version", 1)?;
        }
        (APP_ID, 1) => {}
        _ => return Err(rusqlite::Error::InvalidQuery),
    }
    tx.commit()
}
