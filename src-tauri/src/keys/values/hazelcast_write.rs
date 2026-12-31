use std::time::Duration;

use super::{
    SINGLE_LIMIT, Selection,
    write::{self, Action, Expiry, Input, Kind},
};
use crate::{
    error::{AppError, Category, Result},
    hazelcast::{self, Client, Data, LimitedEntry},
    keys::Scope,
    storage::ConnectionFields,
};

pub(super) async fn write(
    fields: &ConnectionFields,
    address: &str,
    selection: Selection,
    previous: Option<LimitedEntry>,
    input: &Input,
) -> Result<()> {
    let Scope::Hazelcast { map } = selection.scope else {
        return Err(write::invalid());
    };
    let key = Data::from_bytes(selection.key).map_err(|_| write::invalid())?;
    let kind = match input.kind {
        Kind::String => "String",
        Kind::Boolean => "Boolean",
        Kind::Byte => "Byte",
        Kind::Short => "Short",
        Kind::Integer => "Integer",
        Kind::Long => "Long",
        Kind::Float => "Float",
        Kind::Double => "Double",
        Kind::Json => "JSON",
        Kind::BigInteger => "BigInteger",
        Kind::BigDecimal => "BigDecimal",
        _ => return Err(write::invalid()),
    };
    let replacement = if matches!(input.action, Action::Create | Action::Save) {
        let value = input.value()?;
        let text = value.scalar()?;
        if kind == "JSON" {
            serde_json::from_str::<&serde_json::value::RawValue>(text)
                .map_err(|_| AppError::validation("Enter valid JSON."))?;
        }
        let data = hazelcast::encode_scalar(kind, text)
            .map_err(|_| AppError::validation("Enter a valid value within the range of this Hazelcast type."))?;
        if data.as_bytes().len() > SINGLE_LIMIT {
            return Err(write::too_large());
        }
        Some(data)
    } else {
        None
    };
    let ttl = if matches!(input.action, Action::Create | Action::Ttl) {
        match write::expiry(Some(input.ttl.as_deref().unwrap_or("persist")), false)? {
            Expiry::Remove => Duration::ZERO,
            Expiry::After(ms) => Duration::from_millis(ms),
        }
    } else {
        Duration::ZERO
    };
    let mut client = Client::connect(address, &fields.cluster_name).await.map_err(super::hazelcast_error)?;
    client.disable_read_retries();
    client.disable_write_retries();
    if input.action == Action::Create {
        return changed(client.put_if_absent(&map, &key, replacement.as_ref().ok_or_else(write::invalid)?, ttl).await);
    }
    let previous = previous.ok_or_else(write::conflict)?;
    let old = previous.value.as_ref().ok_or_else(write::invalid)?;
    if previous.kind != kind || old.value_text().is_none() {
        return Err(write::invalid());
    }
    // The bounded entry-view decoder drops its transport on oversized data.
    // Verify on a second connection so the locker can still release its lease
    // when another client has replaced the value with a larger one.
    let mut verifier = Client::connect(address, &fields.cluster_name).await.map_err(super::hazelcast_error)?;
    verifier.disable_read_retries();
    if !client.try_edit_lock(&map, &key).await.map_err(error)? {
        return Err(AppError::new(
            Category::ListingBusy,
            "Another Hazelcast operation holds this entry lock. Reload before writing.",
        ));
    }
    let result = async {
        let current = verifier
            .entry_view_with_limit(&map, &key, old.as_bytes().len())
            .await
            .map_err(error)?
            .ok_or_else(write::conflict)?;
        if current.observed != previous.observed || current.value.as_ref() != Some(old) {
            return Err(write::conflict());
        }
        match input.action {
            Action::Save => {
                if previous.expiry.is_some_and(|at| at <= crate::util::now_ms() as u64) {
                    return Err(write::conflict());
                }
                changed(
                    client.replace_if_same(&map, &key, old, replacement.as_ref().ok_or_else(write::invalid)?).await,
                )?;
                let remaining = if let Some(at) = previous.expiry {
                    // ReplaceIfSame resets expiry to the map default. Restore the
                    // remaining duration while the entry stays locked.
                    Some(at.saturating_sub(crate::util::now_ms() as u64).max(1))
                } else {
                    // A deliberately persistent entry can be in a map with a
                    // default TTL. Verify what replacement applied in that map.
                    match verifier.entry_view_with_limit(&map, &key, SINGLE_LIMIT).await {
                        Ok(Some(entry)) => entry.expiry.map(|_| 0),
                        _ => return Err(expiry_uncertain()),
                    }
                };
                if let Some(remaining) = remaining
                    && !matches!(client.set_ttl(&map, &key, Duration::from_millis(remaining)).await, Ok(true))
                {
                    return Err(expiry_uncertain());
                }
                Ok(())
            }
            Action::Delete => changed(client.remove_if_same(&map, &key, old).await),
            Action::Ttl => changed(client.set_ttl(&map, &key, ttl).await),
            _ => Err(write::invalid()),
        }
    }
    .await;
    // Keep the mutation result. A bounded lock lease also covers an unconfirmed unlock.
    let _ = client.unlock_edit(&map, &key).await;
    result
}

fn expiry_uncertain() -> AppError {
    AppError::new(
        Category::UnknownWriteOutcome,
        "Hazelcast saved the value, but did not confirm expiry restoration. Reload the entry.",
    )
}

fn changed(result: hazelcast::Result<bool>) -> Result<()> {
    if result.map_err(error)? { Ok(()) } else { Err(write::conflict()) }
}

fn error(error: hazelcast::Error) -> AppError {
    use hazelcast::Error;
    match error {
        Error::UnknownWriteOutcome => write::unknown(),
        Error::Limit(_) => write::too_large(),
        Error::Server(causes) if causes.iter().any(|cause| cause.class.ends_with("OutOfMemoryError")) => write::full(),
        Error::Server(causes) if causes.iter().any(|cause| cause.class.ends_with("SecurityException")) => {
            AppError::new(Category::PermissionDenied, "Hazelcast denied permission for this write.")
        }
        other => super::hazelcast_error(other),
    }
}
