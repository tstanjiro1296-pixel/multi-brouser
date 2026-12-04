-- Ghost MultiBrowser Cloud - MySQL 8+ Upgrade Schema
CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(64) PRIMARY KEY,
  username VARCHAR(64) NOT NULL UNIQUE,
  email VARCHAR(191) NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role ENUM('admin', 'operator') NOT NULL DEFAULT 'operator',
  created_at DATETIME(3) NOT NULL,
  last_login_at DATETIME(3) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sessions (
  id VARCHAR(64) PRIMARY KEY,
  token_hash CHAR(64) NOT NULL UNIQUE,
  user_id VARCHAR(64) NOT NULL,
  csrf_token VARCHAR(128) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS browsers (
  id VARCHAR(64) PRIMARY KEY,
  owner_id VARCHAR(64) NOT NULL,
  name VARCHAR(128) NOT NULL,
  status ENUM('stopped', 'starting', 'running', 'stopping', 'error') NOT NULL DEFAULT 'stopped',
  engine VARCHAR(32) NOT NULL DEFAULT 'Chromium',
  chromium_version VARCHAR(64) NOT NULL DEFAULT '159',
  executable_path VARCHAR(512) NOT NULL DEFAULT '',
  source_type VARCHAR(32) NOT NULL DEFAULT 'managed',
  imported_from_path VARCHAR(512) NOT NULL DEFAULT '',
  import_status VARCHAR(32) NOT NULL DEFAULT 'native',
  display_mode VARCHAR(32) NOT NULL DEFAULT 'desktop_novnc',
  x_display VARCHAR(32) NOT NULL DEFAULT '',
  vnc_port INT NULL,
  resolution VARCHAR(32) NOT NULL DEFAULT '1920x1080',
  screen_width INT NOT NULL DEFAULT 1920,
  screen_height INT NOT NULL DEFAULT 1080,
  device_scale_factor DECIMAL(4,2) NOT NULL DEFAULT 1.00,
  language VARCHAR(32) NOT NULL DEFAULT 'en-US',
  locale VARCHAR(32) NOT NULL DEFAULT 'en-US',
  timezone VARCHAR(64) NOT NULL DEFAULT 'UTC',
  user_agent TEXT NOT NULL,
  javascript_enabled TINYINT(1) NOT NULL DEFAULT 1,
  cookies_enabled TINYINT(1) NOT NULL DEFAULT 1,
  proxy_mode ENUM('direct', 'custom') NOT NULL DEFAULT 'direct',
  proxy_server VARCHAR(512) NOT NULL DEFAULT '',
  proxy_username VARCHAR(256) NOT NULL DEFAULT '',
  proxy_password VARCHAR(256) NOT NULL DEFAULT '',
  home_url VARCHAR(1024) NOT NULL DEFAULT 'https://www.google.com',
  current_url TEXT NOT NULL,
  last_activity_at DATETIME(3) NULL,
  max_ram_mb INT NOT NULL DEFAULT 1024,
  max_cpu_percent INT NOT NULL DEFAULT 80,
  storage_dir VARCHAR(512) NOT NULL,
  pid INT NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  CONSTRAINT fk_browsers_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS browser_backups (
  id VARCHAR(64) PRIMARY KEY,
  browser_id VARCHAR(64) NOT NULL,
  owner_id VARCHAR(64) NOT NULL,
  filename VARCHAR(255) NOT NULL,
  file_path VARCHAR(512) NOT NULL,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL,
  CONSTRAINT fk_backups_browser FOREIGN KEY (browser_id) REFERENCES browsers(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS browser_downloads (
  id VARCHAR(64) PRIMARY KEY,
  browser_id VARCHAR(64) NOT NULL,
  owner_id VARCHAR(64) NOT NULL,
  filename VARCHAR(255) NOT NULL,
  saved_path VARCHAR(512) NOT NULL,
  source_url TEXT NOT NULL,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'completed',
  created_at DATETIME(3) NOT NULL,
  CONSTRAINT fk_downloads_browser FOREIGN KEY (browser_id) REFERENCES browsers(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS system_settings (
  `key` VARCHAR(64) PRIMARY KEY,
  `value` TEXT NOT NULL,
  updated_at DATETIME(3) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS audit_logs (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NULL,
  browser_id VARCHAR(64) NULL,
  action VARCHAR(128) NOT NULL,
  details TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
