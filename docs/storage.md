# Local storage

Rust opens `cacheg.db` in the OS configuration directory's `CacheG` folder.
SQLite uses WAL, foreign keys and a five-second busy timeout. The initial
migration sets a CacheG application ID and schema version 1. Append a migration
for future releases. The development v1 schema was changed in place to include
server types. CacheG refuses to open databases created with the earlier
development schema and leaves their contents intact. To start with the new
schema, close CacheG, back up any data you want to keep, and delete the old
`CacheG/cacheg.db` and any `cacheg.db-wal` and `cacheg.db-shm` sidecars.

| Tables | Use |
| --- | --- |
| `connection_profiles`, `connection_groups` | Public profile fields and grouping |
| `secrets` | Encrypted vault records |
| `workspace_state`, `settings` | Tabs, splits, sidebar, window and preferences |
| `saved_folders`, `saved_items` | Nested folders and local notes |
| `operation_audit` | Profile, note and settings changes, and connection results |

A profile stores its server type, endpoint, applicable protocol options and
read-only preference. Its public fields and password change commit in one
transaction. Saving a Memcached or Hazelcast profile removes any previous secret. Deleting a profile
removes its encrypted password and unassigns its saved folders and notes.
Deleting a group ungroups its profiles. Activity retention defaults to 90 days
and 50,000 entries.
