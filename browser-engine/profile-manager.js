import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import AdmZip from 'adm-zip';
import { BACKUPS_DIR, DATA_DIR, PROFILES_DIR, UPLOADS_DIR } from '../config/browser-config.js';
import { SECURITY_CONFIG } from '../config/security-config.js';

const LOCK_FILES = new Set([
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
  'lockfile',
  '.org.chromium.Chromium'
]);

export class ProfileManager {
  ensureBaseDirs() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(PROFILES_DIR, { recursive: true });
    fs.mkdirSync(BACKUPS_DIR, { recursive: true });
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  }

  validateBrowserId(browserId) {
    if (typeof browserId !== 'string' || !SECURITY_CONFIG.browserIdRegex.test(browserId)) {
      throw new Error('Invalid browser ID format.');
    }
    return browserId;
  }

  resolveBrowserDir(browserId) {
    this.validateBrowserId(browserId);
    const resolved = path.resolve(PROFILES_DIR, browserId);
    const baseWithSep = PROFILES_DIR.endsWith(path.sep) ? PROFILES_DIR : PROFILES_DIR + path.sep;
    if (!resolved.startsWith(baseWithSep)) {
      throw new Error('Path traversal rejected for browser profile directory.');
    }
    return resolved;
  }

  getPaths(browserId) {
    const root = this.resolveBrowserDir(browserId);
    return {
      root,
      profile: path.join(root, 'profile'),
      downloads: path.join(root, 'downloads'),
      uploads: path.join(root, 'uploads'),
      cache: path.join(root, 'cache'),
      metadata: path.join(root, 'metadata.json')
    };
  }

  initProfile(browser) {
    this.ensureBaseDirs();
    const paths = this.getPaths(browser.id);
    fs.mkdirSync(paths.profile, { recursive: true });
    fs.mkdirSync(paths.downloads, { recursive: true });
    fs.mkdirSync(paths.uploads, { recursive: true });
    fs.mkdirSync(paths.cache, { recursive: true });
    this.writeMetadata(browser);
    return paths;
  }

  writeMetadata(browser) {
    const paths = this.getPaths(browser.id);
    fs.mkdirSync(paths.root, { recursive: true });
    const meta = {
      id: browser.id,
      name: browser.name,
      engine: browser.engine,
      chromiumVersion: browser.chromium_version,
      executablePath: browser.executable_path || '',
      sourceType: browser.source_type || 'managed',
      importedFromPath: browser.imported_from_path || '',
      importStatus: browser.import_status || 'native',
      displayMode: browser.display_mode || 'desktop_novnc',
      resolution: browser.resolution,
      locale: browser.locale,
      timezone: browser.timezone,
      proxyMode: browser.proxy_mode,
      updatedAt: new Date().toISOString()
    };
    fs.writeFileSync(paths.metadata, JSON.stringify(meta, null, 2), 'utf8');
  }

  cleanStaleLocks(browserId) {
    const paths = this.getPaths(browserId);
    if (!fs.existsSync(paths.profile)) return;
    for (const entry of LOCK_FILES) {
      const target = path.join(paths.profile, entry);
      if (fs.existsSync(target)) {
        try {
          fs.rmSync(target, { force: true, recursive: true });
        } catch {
          // Ignore if already removed
        }
      }
    }
  }

  /**
   * Copies an existing Chromium/Chrome user-data directory into an isolated
   * Ghost-managed profile directory. Never launches against the original folder.
   */
  importFromDirectory(sourceDir, targetBrowser) {
    const resolvedSource = path.resolve(String(sourceDir || '').trim());
    if (!resolvedSource || !fs.existsSync(resolvedSource)) {
      throw new Error(`Source user-data directory not found: ${resolvedSource}`);
    }
    const stat = fs.statSync(resolvedSource);
    if (!stat.isDirectory()) {
      throw new Error(`Source path is not a directory: ${resolvedSource}`);
    }

    const dst = this.initProfile(targetBrowser);
    if (resolvedSource === dst.profile || resolvedSource.startsWith(dst.root + path.sep)) {
      throw new Error('Cannot import a profile directory into itself.');
    }

    fs.rmSync(dst.profile, { recursive: true, force: true });
    fs.mkdirSync(dst.profile, { recursive: true });

    fs.cpSync(resolvedSource, dst.profile, {
      recursive: true,
      force: true,
      filter: (srcPath) => {
        const base = path.basename(srcPath);
        if (LOCK_FILES.has(base)) return false;
        if (base === 'Crashpad' || base === 'ShaderCache' || base === 'GrShaderCache') return false;
        return true;
      }
    });

    this.cleanStaleLocks(targetBrowser.id);
    this.writeMetadata(targetBrowser);
    return this.getStorageStats(targetBrowser.id);
  }

  duplicateProfile(sourceId, targetBrowser) {
    const src = this.getPaths(sourceId);
    const dst = this.initProfile(targetBrowser);
    for (const folder of ['profile', 'downloads', 'cache']) {
      if (fs.existsSync(src[folder])) {
        fs.cpSync(src[folder], dst[folder], {
          recursive: true,
          force: true,
          filter: (srcPath) => !LOCK_FILES.has(path.basename(srcPath))
        });
      }
    }
    this.cleanStaleLocks(targetBrowser.id);
    this.writeMetadata(targetBrowser);
    return dst;
  }

  deleteProfile(browserId) {
    const paths = this.getPaths(browserId);
    if (fs.existsSync(paths.root)) {
      fs.rmSync(paths.root, { recursive: true, force: true });
    }
  }

  getDirectorySizeBytes(dirPath) {
    if (!fs.existsSync(dirPath)) return 0;
    let total = 0;
    const stack = [dirPath];
    while (stack.length > 0) {
      const current = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        try {
          if (entry.isSymbolicLink()) continue;
          if (entry.isDirectory()) {
            stack.push(full);
          } else if (entry.isFile()) {
            total += fs.statSync(full).size;
          }
        } catch {
          // Skip transient lock/temp files
        }
      }
    }
    return total;
  }

  getStorageStats(browserId) {
    const paths = this.getPaths(browserId);
    const profileBytes = this.getDirectorySizeBytes(paths.profile);
    const cacheBytes = this.getDirectorySizeBytes(paths.cache);
    const downloadsBytes = this.getDirectorySizeBytes(paths.downloads);
    const totalBytes = profileBytes + cacheBytes + downloadsBytes;
    return {
      browserId,
      rootDir: paths.root,
      profileBytes,
      cacheBytes,
      downloadsBytes,
      totalBytes,
      downloadFiles: this.listDownloadFiles(browserId)
    };
  }

  getTotalProfilesStorageBytes() {
    this.ensureBaseDirs();
    return this.getDirectorySizeBytes(PROFILES_DIR);
  }

  listDownloadFiles(browserId) {
    const paths = this.getPaths(browserId);
    if (!fs.existsSync(paths.downloads)) return [];
    const results = [];
    for (const name of fs.readdirSync(paths.downloads)) {
      const full = path.join(paths.downloads, name);
      try {
        const stat = fs.statSync(full);
        if (stat.isFile()) {
          results.push({
            filename: name,
            sizeBytes: stat.size,
            modifiedAt: stat.mtime.toISOString()
          });
        }
      } catch {
        // Ignore unreadable file
      }
    }
    return results;
  }

  sanitizeUploadFilename(originalName) {
    const raw = String(originalName || '').replace(/[\0\r\n]/g, '').trim();
    const base = path.basename(raw.replace(/\\/g, '/'));
    const cleaned = base
      .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_')
      .replace(/\.{2,}/g, '.')
      .trim();
    if (!cleaned || cleaned === '.' || cleaned === '..') {
      return `upload-${Date.now()}`;
    }
    return cleaned.slice(0, 180);
  }

  extractFileExtension(filename) {
    const base = path.basename(String(filename || ''));
    const idx = base.lastIndexOf('.');
    if (idx <= 0 || idx === base.length - 1) return '';
    return base.slice(idx).toLowerCase();
  }

  validateAndStoreUpload(browserId, tempFilePath, originalName, mimeType = 'application/octet-stream') {
    const paths = this.getPaths(browserId);
    fs.mkdirSync(paths.uploads, { recursive: true });

    const safeName = this.sanitizeUploadFilename(originalName);
    const ext = this.extractFileExtension(safeName);
    const normalizedMime = String(mimeType || 'application/octet-stream').toLowerCase().split(';')[0].trim();

    const stat = fs.statSync(tempFilePath);
    if (!stat.isFile()) {
      throw new Error('Uploaded item is not a valid file.');
    }
    if (stat.size > SECURITY_CONFIG.maxUploadBytes) {
      throw new Error(
        `File "${safeName}" exceeds maximum upload limit (${Math.round(SECURITY_CONFIG.maxUploadBytes / (1024 * 1024))} MB).`
      );
    }

    const batchId = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    const batchDir = path.resolve(paths.uploads, batchId);
    if (!batchDir.startsWith(paths.uploads + path.sep)) {
      throw new Error('Invalid upload storage directory.');
    }
    fs.mkdirSync(batchDir, { recursive: true });

    const destPath = path.resolve(batchDir, safeName);
    if (!destPath.startsWith(batchDir + path.sep)) {
      throw new Error('Path traversal rejected for uploaded file.');
    }

    // Stream/copy binary bytes identically and enforce non-executable file mode (0644)
    fs.copyFileSync(tempFilePath, destPath);
    fs.chmodSync(destPath, 0o644);

    return {
      batchId,
      filename: safeName,
      originalName: path.basename(String(originalName || safeName).replace(/[\0\r\n]/g, '')),
      extension: ext,
      mimeType: normalizedMime,
      sizeBytes: stat.size,
      uploadedAt: new Date().toISOString(),
      diskPath: destPath
    };
  }

  listUploadedFiles(browserId) {
    const paths = this.getPaths(browserId);
    if (!fs.existsSync(paths.uploads)) return [];
    const items = [];
    for (const batchEntry of fs.readdirSync(paths.uploads, { withFileTypes: true })) {
      if (!batchEntry.isDirectory() || batchEntry.isSymbolicLink()) continue;
      const batchDir = path.resolve(paths.uploads, batchEntry.name);
      if (!batchDir.startsWith(paths.uploads + path.sep)) continue;
      for (const fileEntry of fs.readdirSync(batchDir, { withFileTypes: true })) {
        if (!fileEntry.isFile() || fileEntry.isSymbolicLink()) continue;
        const full = path.resolve(batchDir, fileEntry.name);
        try {
          const st = fs.statSync(full);
          items.push({
            batchId: batchEntry.name,
            filename: fileEntry.name,
            extension: this.extractFileExtension(fileEntry.name),
            sizeBytes: st.size,
            uploadedAt: st.mtime.toISOString()
          });
        } catch {
          // Ignore transient
        }
      }
    }
    return items.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  }

  resolveUploadedFilePath(browserId, batchId, filename) {
    const paths = this.getPaths(browserId);
    if (!batchId || !filename || !/^[a-zA-Z0-9_-]+$/.test(batchId)) {
      throw new Error('Invalid upload identifier.');
    }
    const cleanFile = path.basename(String(filename));
    const batchDir = path.resolve(paths.uploads, batchId);
    const resolved = path.resolve(batchDir, cleanFile);
    if (!batchDir.startsWith(paths.uploads + path.sep) || !resolved.startsWith(batchDir + path.sep)) {
      throw new Error('Path traversal rejected.');
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`Uploaded file "${cleanFile}" no longer exists.`);
    }
    return resolved;
  }

  deleteUploadedFile(browserId, batchId, filename) {
    const target = this.resolveUploadedFilePath(browserId, batchId, filename);
    fs.rmSync(target, { force: true });
    const batchDir = path.dirname(target);
    try {
      if (fs.readdirSync(batchDir).length === 0) {
        fs.rmSync(batchDir, { recursive: true, force: true });
      }
    } catch {
      // Ignore
    }
  }

  clearUploads(browserId) {
    const paths = this.getPaths(browserId);
    if (fs.existsSync(paths.uploads)) {
      fs.rmSync(paths.uploads, { recursive: true, force: true });
    }
    fs.mkdirSync(paths.uploads, { recursive: true });
  }

  cleanupStaleUploads(browserId, maxAgeMs = SECURITY_CONFIG.uploadRetentionMs) {
    const paths = this.getPaths(browserId);
    if (!fs.existsSync(paths.uploads)) return;
    const cutoff = Date.now() - maxAgeMs;
    for (const batchEntry of fs.readdirSync(paths.uploads, { withFileTypes: true })) {
      if (!batchEntry.isDirectory() || batchEntry.isSymbolicLink()) continue;
      const batchDir = path.resolve(paths.uploads, batchEntry.name);
      if (!batchDir.startsWith(paths.uploads + path.sep)) continue;
      try {
        const st = fs.statSync(batchDir);
        if (st.mtimeMs < cutoff) {
          fs.rmSync(batchDir, { recursive: true, force: true });
        }
      } catch {
        // Ignore
      }
    }
  }

  clearCache(browserId) {
    const paths = this.getPaths(browserId);
    if (fs.existsSync(paths.cache)) {
      fs.rmSync(paths.cache, { recursive: true, force: true });
    }
    fs.mkdirSync(paths.cache, { recursive: true });

    const defaultProfile = path.join(paths.profile, 'Default');
    for (const dirName of ['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'Service Worker']) {
      const target = path.join(defaultProfile, dirName);
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
    return this.getStorageStats(browserId);
  }

  clearHistory(browserId) {
    const paths = this.getPaths(browserId);
    const defaultProfile = path.join(paths.profile, 'Default');
    for (const fileName of ['History', 'History-journal', 'Visited Links', 'Top Sites', 'Top Sites-journal']) {
      const target = path.join(defaultProfile, fileName);
      if (fs.existsSync(target)) {
        fs.rmSync(target, { force: true });
      }
    }
    return this.getStorageStats(browserId);
  }

  clearCookiesOnDisk(browserId) {
    const paths = this.getPaths(browserId);
    const defaultProfile = path.join(paths.profile, 'Default');
    for (const fileName of ['Cookies', 'Cookies-journal', 'Network/Cookies', 'Network/Cookies-journal']) {
      const target = path.join(defaultProfile, fileName);
      if (fs.existsSync(target)) {
        fs.rmSync(target, { force: true });
      }
    }
    return this.getStorageStats(browserId);
  }

  createBackupZip(browserId) {
    this.ensureBaseDirs();
    const paths = this.getPaths(browserId);
    if (!fs.existsSync(paths.root)) {
      throw new Error('Browser profile directory does not exist.');
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `${browserId}-backup-${stamp}.zip`;
    const targetPath = path.resolve(BACKUPS_DIR, filename);
    if (!targetPath.startsWith(BACKUPS_DIR + path.sep)) {
      throw new Error('Invalid backup target path.');
    }

    const zip = new AdmZip();
    const addFilteredDir = (diskDir, zipPrefix) => {
      if (!fs.existsSync(diskDir)) return;
      for (const entry of fs.readdirSync(diskDir, { withFileTypes: true })) {
        if (LOCK_FILES.has(entry.name)) continue;
        const full = path.join(diskDir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          addFilteredDir(full, `${zipPrefix}/${entry.name}`);
        } else if (entry.isFile()) {
          zip.addLocalFile(full, zipPrefix);
        }
      }
    };

    addFilteredDir(paths.profile, 'profile');
    addFilteredDir(paths.downloads, 'downloads');
    if (fs.existsSync(paths.metadata)) {
      zip.addLocalFile(paths.metadata, '');
    }

    zip.writeZip(targetPath);
    const stat = fs.statSync(targetPath);
    return {
      filename,
      filePath: targetPath,
      sizeBytes: stat.size
    };
  }

  restoreFromZip(browser, zipFilePath) {
    const resolvedZip = path.resolve(zipFilePath);
    if (!fs.existsSync(resolvedZip)) {
      throw new Error('Backup archive file not found.');
    }
    const paths = this.initProfile(browser);
    const zip = new AdmZip(resolvedZip);
    const entries = zip.getEntries();

    // Validate all entry paths against zip-slip before extracting anything
    for (const entry of entries) {
      const cleanName = entry.entryName.replace(/\\/g, '/');
      if (cleanName.startsWith('/') || cleanName.includes('..')) {
        throw new Error(`Unsafe archive path rejected: ${entry.entryName}`);
      }
      const target = path.resolve(paths.root, cleanName);
      if (target !== paths.root && !target.startsWith(paths.root + path.sep)) {
        throw new Error(`Archive traversal rejected: ${entry.entryName}`);
      }
    }

    // Clear existing profile & downloads before restore
    fs.rmSync(paths.profile, { recursive: true, force: true });
    fs.rmSync(paths.downloads, { recursive: true, force: true });
    fs.mkdirSync(paths.profile, { recursive: true });
    fs.mkdirSync(paths.downloads, { recursive: true });

    for (const entry of entries) {
      if (entry.isDirectory) continue;
      const cleanName = entry.entryName.replace(/\\/g, '/');
      if (LOCK_FILES.has(path.posix.basename(cleanName))) continue;
      const target = path.resolve(paths.root, cleanName);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, entry.getData());
    }

    this.cleanStaleLocks(browser.id);
    this.writeMetadata(browser);
    return this.getStorageStats(browser.id);
  }
}

export const profileManager = new ProfileManager();
export default profileManager;
