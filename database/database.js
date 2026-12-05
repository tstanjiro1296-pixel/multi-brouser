import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { RESOURCE_DEFAULTS, ROOT_DIR } from '../config/browser-config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

class DatabaseManager {
  constructor() {
    this.driver = (process.env.DB_DRIVER || 'sqlite').toLowerCase();
    this.db = null;
  }

  init() {
    if (this.driver === 'mysql') {
      throw new Error(
        'DB_DRIVER=mysql selected: install mysql2 and implement MySQL pool adapter using database/mysql-schema.sql.'
      );
    }

    const dbPath = path.resolve(ROOT_DIR, process.env.SQLITE_PATH || './database/ghost.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');

    const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
    this.db.exec(schemaSql);

    this.#migrateColumns();
    this.#seedDefaults();
    this.resetAllRunningStates();
    return this;
  }

  #migrateColumns() {
    const existing = new Set(this.db.prepare('PRAGMA table_info(browsers)').all().map((c) => c.name));
    const additions = [
      ['executable_path', "TEXT NOT NULL DEFAULT ''"],
      ['source_type', "TEXT NOT NULL DEFAULT 'managed'"],
      ['imported_from_path', "TEXT NOT NULL DEFAULT ''"],
      ['import_status', "TEXT NOT NULL DEFAULT 'native'"],
      ['display_mode', "TEXT NOT NULL DEFAULT 'desktop_novnc'"],
      ['x_display', "TEXT NOT NULL DEFAULT ''"],
      ['vnc_port', 'INTEGER']
    ];
    for (const [col, def] of additions) {
      if (!existing.has(col)) {
        this.db.exec(`ALTER TABLE browsers ADD COLUMN ${col} ${def}`);
      }
    }
    this.db.prepare(`UPDATE browsers SET display_mode = 'desktop_novnc' WHERE display_mode != 'desktop_novnc'`).run();
  }

  #seedDefaults() {
    const now = new Date().toISOString();
    const upsert = this.db.prepare(`
      INSERT INTO system_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO NOTHING
    `);
    const tx = this.db.transaction(() => {
      for (const [key, val] of Object.entries(RESOURCE_DEFAULTS)) {
        upsert.run(key, String(val), now);
      }
    });
    tx();
  }

  resetAllRunningStates() {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE browsers SET status = 'stopped', pid = NULL, x_display = '', vnc_port = NULL, updated_at = ? WHERE status != 'stopped' OR pid IS NOT NULL`
      )
      .run(now);
  }

  // --- Users & Auth ---
  countUsers() {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM users').get();
    return row ? row.count : 0;
  }

  getUserById(id) {
    return this.db.prepare('SELECT id, username, email, role, created_at, last_login_at FROM users WHERE id = ?').get(id);
  }

  getUserByUsernameOrEmail(identifier) {
    return this.db
      .prepare('SELECT * FROM users WHERE lower(username) = lower(?) OR lower(email) = lower(?)')
      .get(identifier, identifier);
  }

  createUser({ id, username, email, passwordHash, role = 'operator' }) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO users (id, username, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(id, username, email, passwordHash, role, now);
    return this.getUserById(id);
  }

  updateUserLastLogin(userId) {
    this.db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(new Date().toISOString(), userId);
  }

  // --- Sessions ---
  createSession({ id, tokenHash, userId, csrfToken, expiresAt }) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO sessions (id, token_hash, user_id, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(id, tokenHash, userId, csrfToken, expiresAt, now);
  }

  getSessionByTokenHash(tokenHash) {
    return this.db
      .prepare(`
        SELECT s.*, u.username, u.email, u.role
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?
      `)
      .get(tokenHash);
  }

  deleteSessionByTokenHash(tokenHash) {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  deleteExpiredSessions() {
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(new Date().toISOString());
  }

  // --- Browsers ---
  listBrowsersForUser(user) {
    if (user.role === 'admin') {
      return this.db.prepare('SELECT * FROM browsers ORDER BY created_at ASC').all();
    }
    return this.db.prepare('SELECT * FROM browsers WHERE owner_id = ? ORDER BY created_at ASC').all(user.id);
  }

  listAllBrowsers() {
    return this.db.prepare('SELECT * FROM browsers ORDER BY created_at ASC').all();
  }

  getBrowserById(id) {
    return this.db.prepare('SELECT * FROM browsers WHERE id = ?').get(id);
  }

  countRunningBrowsers() {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS count FROM browsers WHERE status IN ('running', 'starting')`)
      .get();
    return row ? row.count : 0;
  }

  getNextBrowserId() {
    const rows = this.db.prepare(`SELECT id FROM browsers WHERE id LIKE 'browser-%'`).all();
    let maxNum = 0;
    for (const row of rows) {
      const m = /^browser-(\d+)$/.exec(row.id);
      if (m) {
        const n = Number(m[1]);
        if (n > maxNum) maxNum = n;
      }
    }
    const nextNum = String(maxNum + 1).padStart(3, '0');
    return `browser-${nextNum}`;
  }

  createBrowser(browser) {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO browsers (
          id, owner_id, name, status, engine, chromium_version,
          executable_path, source_type, imported_from_path, import_status,
          display_mode, x_display, vnc_port,
          resolution, screen_width, screen_height, device_scale_factor,
          language, locale, timezone, user_agent,
          javascript_enabled, cookies_enabled,
          proxy_mode, proxy_server, proxy_username, proxy_password,
          home_url, current_url, last_activity_at,
          max_ram_mb, max_cpu_percent, storage_dir, pid, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?, ?
        )
      `)
      .run(
        browser.id,
        browser.owner_id,
        browser.name,
        browser.status || 'stopped',
        browser.engine || 'Chromium',
        browser.chromium_version || '159',
        browser.executable_path || '',
        browser.source_type || 'managed',
        browser.imported_from_path || '',
        browser.import_status || 'native',
        browser.display_mode || 'desktop_novnc',
        browser.x_display || '',
        browser.vnc_port || null,
        browser.resolution || '1920x1080',
        browser.screen_width || 1920,
        browser.screen_height || 1080,
        browser.device_scale_factor || 1,
        browser.language || 'en-US',
        browser.locale || 'en-US',
        browser.timezone || 'UTC',
        browser.user_agent || '',
        browser.javascript_enabled ? 1 : 0,
        browser.cookies_enabled ? 1 : 0,
        browser.proxy_mode || 'direct',
        browser.proxy_server || '',
        browser.proxy_username || '',
        browser.proxy_password || '',
        browser.home_url || 'https://www.google.com',
        browser.current_url || 'about:blank',
        browser.last_activity_at || now,
        browser.max_ram_mb || 2048,
        browser.max_cpu_percent || 80,
        browser.storage_dir,
        browser.pid || null,
        now,
        now
      );
    return this.getBrowserById(browser.id);
  }

  updateBrowser(id, fields) {
    const allowed = new Set([
      'name',
      'status',
      'engine',
      'chromium_version',
      'executable_path',
      'source_type',
      'imported_from_path',
      'import_status',
      'display_mode',
      'x_display',
      'vnc_port',
      'resolution',
      'screen_width',
      'screen_height',
      'device_scale_factor',
      'language',
      'locale',
      'timezone',
      'user_agent',
      'javascript_enabled',
      'cookies_enabled',
      'proxy_mode',
      'proxy_server',
      'proxy_username',
      'proxy_password',
      'home_url',
      'current_url',
      'last_activity_at',
      'max_ram_mb',
      'max_cpu_percent',
      'pid'
    ]);

    const updates = [];
    const values = [];
    for (const [k, v] of Object.entries(fields)) {
      if (!allowed.has(k)) continue;
      updates.push(`${k} = ?`);
      if (k === 'javascript_enabled' || k === 'cookies_enabled') {
        values.push(v ? 1 : 0);
      } else {
        values.push(v);
      }
    }
    if (updates.length === 0) return this.getBrowserById(id);

    updates.push('updated_at = ?');
    values.push(new Date().toISOString());
    values.push(id);

    this.db.prepare(`UPDATE browsers SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    return this.getBrowserById(id);
  }

  deleteBrowser(id) {
    this.db.prepare('DELETE FROM browsers WHERE id = ?').run(id);
  }

  // --- Backups ---
  createBackupRecord({ id, browserId, ownerId, filename, filePath, sizeBytes }) {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO browser_backups (id, browser_id, owner_id, filename, file_path, size_bytes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(id, browserId, ownerId, filename, filePath, sizeBytes, now);
    return this.db.prepare('SELECT * FROM browser_backups WHERE id = ?').get(id);
  }

  listBackupsForBrowser(browserId) {
    return this.db
      .prepare('SELECT * FROM browser_backups WHERE browser_id = ? ORDER BY created_at DESC')
      .all(browserId);
  }

  getBackupById(id) {
    return this.db.prepare('SELECT * FROM browser_backups WHERE id = ?').get(id);
  }

  deleteBackupRecord(id) {
    this.db.prepare('DELETE FROM browser_backups WHERE id = ?').run(id);
  }

  // --- Downloads ---
  createDownloadRecord({ id, browserId, ownerId, filename, savedPath, sourceUrl, sizeBytes, status = 'completed' }) {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO browser_downloads (id, browser_id, owner_id, filename, saved_path, source_url, size_bytes, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(id, browserId, ownerId, filename, savedPath, sourceUrl || '', sizeBytes || 0, status, now);
    return this.db.prepare('SELECT * FROM browser_downloads WHERE id = ?').get(id);
  }

  listDownloadsForUser(user, browserId = null) {
    if (user.role === 'admin') {
      if (browserId) {
        return this.db
          .prepare(`
            SELECT d.*, b.name AS browser_name
            FROM browser_downloads d
            LEFT JOIN browsers b ON b.id = d.browser_id
            WHERE d.browser_id = ?
            ORDER BY d.created_at DESC
          `)
          .all(browserId);
      }
      return this.db
        .prepare(`
          SELECT d.*, b.name AS browser_name
          FROM browser_downloads d
          LEFT JOIN browsers b ON b.id = d.browser_id
          ORDER BY d.created_at DESC
        `)
        .all();
    }
    if (browserId) {
      return this.db
        .prepare(`
          SELECT d.*, b.name AS browser_name
          FROM browser_downloads d
          LEFT JOIN browsers b ON b.id = d.browser_id
          WHERE d.owner_id = ? AND d.browser_id = ?
          ORDER BY d.created_at DESC
        `)
        .all(user.id, browserId);
    }
    return this.db
      .prepare(`
        SELECT d.*, b.name AS browser_name
        FROM browser_downloads d
        LEFT JOIN browsers b ON b.id = d.browser_id
        WHERE d.owner_id = ?
        ORDER BY d.created_at DESC
      `)
      .all(user.id);
  }

  getDownloadById(id) {
    return this.db.prepare('SELECT * FROM browser_downloads WHERE id = ?').get(id);
  }

  deleteDownloadRecord(id) {
    this.db.prepare('DELETE FROM browser_downloads WHERE id = ?').run(id);
  }

  // --- System Settings ---
  getSettings() {
    const rows = this.db.prepare('SELECT key, value FROM system_settings').all();
    const result = { ...RESOURCE_DEFAULTS };
    for (const row of rows) {
      if (row.key === 'defaultHomeUrl') {
        result[row.key] = row.value;
      } else {
        const num = Number(row.value);
        result[row.key] = Number.isNaN(num) ? row.value : num;
      }
    }
    return result;
  }

  updateSettings(patch) {
    const allowed = new Set([
      'maxBrowsers',
      'maxRamPerBrowserMb',
      'maxCpuPerContainerPercent',
      'idleTimeoutMinutes',
      'defaultHomeUrl',
      'screencastQuality',
      'screencastMaxFps'
    ]);
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO system_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    const tx = this.db.transaction(() => {
      for (const [key, val] of Object.entries(patch)) {
        if (allowed.has(key) && val !== undefined) {
          stmt.run(key, String(val), now);
        }
      }
    });
    tx();
    return this.getSettings();
  }

  // --- Audit Logs ---
  addAuditLog({ userId = null, browserId = null, action, details = '' }) {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO audit_logs (id, user_id, browser_id, action, details, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(id, userId, browserId, action, details, now);
  }

  listAuditLogs(limit = 50) {
    return this.db
      .prepare(`
        SELECT a.*, u.username
        FROM audit_logs a
        LEFT JOIN users u ON u.id = a.user_id
        ORDER BY a.created_at DESC
        LIMIT ?
      `)
      .all(limit);
  }
}

export const db = new DatabaseManager();
export default db;
