CREATE TABLE connection_groups (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  collapsed INTEGER NOT NULL CHECK (collapsed IN (0, 1)),
  sort_order INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE connection_profiles (
  id TEXT PRIMARY KEY NOT NULL,
  group_id TEXT REFERENCES connection_groups(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  color TEXT,
  server_type TEXT NOT NULL CHECK (server_type IN ('redis', 'valkey', 'memcached', 'hazelcast')),
  host TEXT NOT NULL,
  port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
  username TEXT NOT NULL,
  tls INTEGER NOT NULL CHECK (tls IN (0, 1)),
  ca_file TEXT,
  tls_insecure INTEGER NOT NULL CHECK (tls_insecure IN (0, 1)),
  database_number INTEGER NOT NULL CHECK (database_number >= 0),
  cluster_name TEXT NOT NULL,
  read_only INTEGER NOT NULL CHECK (read_only IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE secrets (
  key TEXT PRIMARY KEY NOT NULL,
  blob BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE settings (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
CREATE TABLE workspace_state (id TEXT PRIMARY KEY NOT NULL, state TEXT NOT NULL);

CREATE TABLE saved_folders (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  connection_id TEXT REFERENCES connection_profiles(id) ON DELETE SET NULL,
  parent_id TEXT REFERENCES saved_folders(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_saved_folder_parent ON saved_folders(connection_id, parent_id);

CREATE TABLE saved_items (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  folder_id TEXT REFERENCES saved_folders(id) ON DELETE CASCADE,
  connection_id TEXT REFERENCES connection_profiles(id) ON DELETE SET NULL,
  tags_json TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_saved_item_folder ON saved_items(connection_id, folder_id);

CREATE TABLE operation_audit (
  id TEXT PRIMARY KEY NOT NULL,
  started_at INTEGER NOT NULL,
  completed_at INTEGER,
  duration_ms REAL,
  connection_id TEXT,
  connection_name TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('connection','saved','settings')),
  action TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('user','background','system')),
  operation_class TEXT NOT NULL CHECK (operation_class IN ('write','connection')),
  status TEXT NOT NULL CHECK (status IN ('running','success','error','cancelled','interrupted')),
  summary TEXT NOT NULL,
  detail_json TEXT,
  error_category TEXT,
  error_message TEXT
);
CREATE INDEX idx_audit_started ON operation_audit(started_at DESC);
CREATE INDEX idx_audit_connection ON operation_audit(connection_id, started_at DESC);
CREATE INDEX idx_audit_category ON operation_audit(category, action, started_at DESC);
CREATE INDEX idx_audit_status ON operation_audit(status, started_at DESC);
