# Local storage

Rust opens `cacheg.db` in the OS configuration directory's `CacheG` folder.
SQLite uses WAL, foreign keys and a five-second busy timeout. The initial
migration sets a CacheG application ID and schema version 1. Append a migration
for future releases.

| Tables | Use |
| --- | --- |
| `connection_profiles`, `connection_groups` | Public profile fields and grouping |
| `secrets` | Encrypted vault records |
| `workspace_state`, `settings` | Tabs, splits, sidebar, window and preferences |
| `saved_folders`, `saved_items` | Nested folders and local notes |
| `operation_audit` | Profile, note and settings changes |

A profile and its password change commit in one transaction. Deleting a profile
removes its encrypted password and unassigns its saved folders and notes.
Deleting a group ungroups its profiles. Activity retention defaults to 90 days
and 50,000 entries.
