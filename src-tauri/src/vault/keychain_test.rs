//! Explicit opt-in test against the same macOS vault slot as the desktop app.
use std::fs;
use std::ptr;

use core_foundation::base::TCFType;
use security_framework::os::macos::keychain::{SecKeychain, SecPreferencesDomain};
use security_framework::os::macos::keychain_item::SecKeychainItem;
use security_framework::os::macos::passwords::find_generic_password;
use security_framework_sys::base::errSecItemNotFound;
use security_framework_sys::keychain::SecKeychainAddGenericPassword;
use security_framework_sys::keychain_item::SecKeychainItemDelete;
use serde_json::json;

use super::*;
use crate::ipc::{Config, Ipc};

struct TestKey(Option<SecKeychainItem>);

impl TestKey {
    fn create() -> Self {
        assert!(matches!(OsKeyStore.load(), Ok(None)), "CacheG's keychain slot is occupied or inaccessible.");
        match find_generic_password(None, VAULT_SERVICE, VAULT_ACCOUNT) {
            Err(error) if error.code() == errSecItemNotFound => {}
            _ => panic!("CacheG's keychain slot is occupied or inaccessible."),
        }

        let keychain = SecKeychain::default_for_domain(SecPreferencesDomain::User).unwrap();
        let key = BASE64.encode(random::<KEY_BYTES>().unwrap());
        let mut item = ptr::null_mut();
        // Add only, so a concurrent creator cannot be overwritten. The returned
        // reference identifies exactly the item owned by this test.
        let status = unsafe {
            SecKeychainAddGenericPassword(
                keychain.as_concrete_TypeRef(),
                VAULT_SERVICE.len() as u32,
                VAULT_SERVICE.as_ptr().cast(),
                VAULT_ACCOUNT.len() as u32,
                VAULT_ACCOUNT.as_ptr().cast(),
                key.len() as u32,
                key.as_ptr().cast(),
                &mut item,
            )
        };
        assert_eq!(status, 0, "Could not create a fresh CacheG keychain item.");
        Self(Some(unsafe { SecKeychainItem::wrap_under_create_rule(item) }))
    }

    fn delete(&mut self) -> i32 {
        let Some(item) = self.0.as_ref() else { return 0 };
        let status = unsafe { SecKeychainItemDelete(item.as_concrete_TypeRef()) };
        if status == 0 || status == errSecItemNotFound {
            self.0 = None;
            0
        } else {
            status
        }
    }
}

impl Drop for TestKey {
    fn drop(&mut self) {
        let status = self.delete();
        if status != 0 {
            eprintln!("Could not remove the test's CacheG keychain item (OSStatus {status}).");
        }
    }
}

#[tokio::test]
#[ignore = "writes a temporary item to the real macOS Keychain"]
async fn macos_keychain_profile_password_round_trip() {
    let mut key = TestKey::create();
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("cacheg.db");
    let password = format!("cacheg-keychain-test-{}", uuid::Uuid::new_v4());
    let check_database_files = || {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let file = directory.path().join(format!("cacheg.db{suffix}"));
            match fs::read(file) {
                Ok(bytes) => assert!(!bytes.windows(password.len()).any(|part| part == password.as_bytes())),
                Err(error) if !suffix.is_empty() && error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => panic!("Could not read test SQLite file: {error}"),
            }
        }
    };

    let db = Arc::new(Database::open(&path).unwrap());
    let ipc = Ipc::new(Config {
        db: db.clone(),
        vault: SecretVault::new(db.clone(), Box::new(OsKeyStore)),
        emit: Arc::new(|_, _| ()),
        update_source: None,
        restart: Box::new(|| ()),
        version: "0.1.0".into(),
    });
    let result = ipc
        .call(
            "cacheg:conn:create-profile",
            json!({
                "name": "Keychain test", "host": "127.0.0.1", "port": 6379, "username": "",
                "groupId": null, "color": null, "tls": false, "readOnly": true, "serverType": "redis",
                "database": 0, "caFile": null, "tlsInsecure": false, "clusterName": "",
                "secret": { "action": "replace", "password": password },
            }),
        )
        .await;
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["value"]["hasSecret"], true);
    let profile_id = result["value"]["id"].as_str().unwrap();
    check_database_files();
    drop(ipc);
    drop(db);

    let reopened = Arc::new(Database::open(&path).unwrap());
    let vault = SecretVault::new(reopened, Box::new(OsKeyStore));
    let recovered = vault.get(&format!("profile:{profile_id}")).unwrap();
    assert!(recovered.as_deref() == Some(password.as_str()), "The reopened vault did not return the saved password.");
    check_database_files();
    assert_eq!(key.delete(), 0, "Could not remove the test's CacheG keychain item.");
}
