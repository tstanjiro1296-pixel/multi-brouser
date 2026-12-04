-- Ghost MultiBrowser Cloud - SQLite Schema
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'operator' CHECK (role IN ('admin', 'operator')),
  created_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  csrf_token TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);

CREATE TABLE IF NOT EXISTS browsers (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'stopped' CHECK (status IN ('stopped', 'starting', 'running', 'stopping', 'error')),
  engine TEXT NOT NULL DEFAULT 'Chromium',
  chromium_version TEXT NOT NULL DEFAULT '159',
  executable_path TEXT NOT NULL DEFAULT '',
  source_type TEXT NOT NULL DEFAULT 'managed',
  imported_from_path TEXT NOT NULL DEFAULT '',
  import_status TEXT NOT NULL DEFAULT 'native',
  display_mode TEXT NOT NULL DEFAULT 'desktop_novnc',
  x_display TEXT NOT NULL DEFAULT '',
  vnc_port INTEGER,
  resolution TEXT NOT NULL DEFAULT '1920x1080',
  screen_width INTEGER NOT NULL DEFAULT 1920,
  screen_height INTEGER NOT NULL DEFAULT 1080,
  device_scale_factor REAL NOT NULL DEFAULT 1,
  language TEXT NOT NULL DEFAULT 'en-US',
  locale TEXT NOT NULL DEFAULT 'en-US',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  user_agent TEXT NOT NULL DEFAULT '',
  javascript_enabled INTEGER NOT NULL DEFAULT 1,
  cookies_enabled INTEGER NOT NULL DEFAULT 1,
  proxy_mode TEXT NOT NULL DEFAULT 'direct' CHECK (proxy_mode IN ('direct', 'custom')),
  proxy_server TEXT NOT NULL DEFAULT '',
  proxy_username TEXT NOT NULL DEFAULT '',
  proxy_password TEXT NOT NULL DEFAULT '',
  home_url TEXT NOT NULL DEFAULT 'https://www.google.com',
  current_url TEXT NOT NULL DEFAULT 'about:blank',
  last_activity_at TEXT,
  max_ram_mb INTEGER NOT NULL DEFAULT 2048,
  max_cpu_percent INTEGER NOT NULL DEFAULT 80,
  storage_dir TEXT NOT NULL,
  pid INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_browsers_owner_id ON browsers(owner_id);
CREATE INDEX IF NOT EXISTS idx_browsers_status ON browsers(status);

CREATE TABLE IF NOT EXISTS browser_backups (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  file_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  FOREIGN KEY (browser_id) REFERENCES browsers(id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS browser_downloads (
  id TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  saved_path TEXT NOT NULL,
  source_url TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'completed',
  created_at TEXT NOT NULL,
  FOREIGN KEY (browser_id) REFERENCES browsers(id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_downloads_owner_id ON browser_downloads(owner_id);
CREATE INDEX IF NOT EXISTS idx_downloads_browser_id ON browser_downloads(browser_id);

CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  browser_id TEXT,
  action TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC);
