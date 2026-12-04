import fs from 'node:fs';
import db from '../database/database.js';
import { DEFAULT_BROWSER_CONFIG } from '../config/browser-config.js';
import profileManager from './profile-manager.js';
import { launchIsolatedChromium, validateProxyConfig } from './chromium-launcher.js';
import { BrowserSession } from './session-manager.js';
import { DesktopBrowserSession } from './desktop-launcher.js';
import {
  getDefaultChromiumExecutable,
  getDisplayCapabilities,
  queryBrowserBinaryVersion,
  validateExecutablePath
} from './browser-detector.js';
import resourceMonitor from './resource-monitor.js';

export class BrowserManager {
  constructor() {
    this.sessions = new Map(); // browserId -> BrowserSession | DesktopBrowserSession
    this.io = null;
    this.startingLocks = new Set();
  }

  attachIO(io) {
    this.io = io;
  }

  getActiveSessions() {
    return this.sessions;
  }

  getSession(browserId) {
    return this.sessions.get(browserId) || null;
  }

  enrichBrowser(row) {
    if (!row) return null;
    const session = this.sessions.get(row.id);
    const metrics = resourceMonitor.getInstanceMetric(row.id);
    const storage = profileManager.getStorageStats(row.id);

    return {
      ...row,
      javascript_enabled: Boolean(row.javascript_enabled),
      cookies_enabled: Boolean(row.cookies_enabled),
      proxy_password: row.proxy_password ? '••••••••' : '',
      has_proxy_password: Boolean(row.proxy_password),
      metrics: {
        cpuPercent: session ? metrics.cpuPercent : 0,
        ramMb: session ? metrics.ramMb : 0,
        pids: session ? metrics.pids : [],
        tabsCount: session ? session.tabs.size : 0,
        viewerCount: session ? session.viewerSockets.size : 0
      },
      storage
    };
  }

  listBrowsersForUser(user) {
    return db.listBrowsersForUser(user).map((b) => this.enrichBrowser(b));
  }

  getBrowserForUser(browserId, user) {
    profileManager.validateBrowserId(browserId);
    const browser = db.getBrowserById(browserId);
    if (!browser) return null;
    if (user && user.role !== 'admin' && browser.owner_id !== user.id) {
      const err = new Error('Access denied to this browser instance.');
      err.status = 403;
      throw err;
    }
    return this.enrichBrowser(browser);
  }

  #parseResolution(resolutionStr, widthInput, heightInput) {
    let width = Number(widthInput);
    let height = Number(heightInput);
    if ((!width || !height) && typeof resolutionStr === 'string' && /^\d+x\d+$/.test(resolutionStr.trim())) {
      const [w, h] = resolutionStr.trim().split('x').map(Number);
      width = w;
      height = h;
    }
    width = Math.max(640, Math.min(3840, width || 1920));
    height = Math.max(480, Math.min(2160, height || 1080));
    return {
      resolution: `${width}x${height}`,
      screen_width: width,
      screen_height: height
    };
  }

  createBrowser(user, payload = {}) {
    const name = String(payload.name || '').trim();
    if (!name || name.length > 80) {
      throw new Error('Browser name is required (1–80 characters).');
    }

    const id = db.getNextBrowserId();
    const paths = profileManager.getPaths(id);
    const res = this.#parseResolution(payload.resolution, payload.screen_width, payload.screen_height);
    const settings = db.getSettings();
    const caps = getDisplayCapabilities();

    let executablePath = String(payload.executable_path || '').trim();
    let chromiumVersion = String(payload.chromium_version || '159');
    if (executablePath) {
      const validated = validateExecutablePath(executablePath);
      executablePath = validated.executablePath;
      chromiumVersion = validated.version;
    } else {
      executablePath = getDefaultChromiumExecutable();
      if (executablePath) {
        const verStr = queryBrowserBinaryVersion(executablePath);
        const m = verStr ? /(\d+\.\d+\.\d+\.\d+|\d+\.\d+)/.exec(verStr) : null;
        if (m) chromiumVersion = m[1];
      }
    }

    const requestedDisplayMode =
      payload.display_mode === 'cdp_stream'
        ? 'cdp_stream'
        : caps.desktopNovncSupported
        ? 'desktop_novnc'
        : 'cdp_stream';

    const browserInput = {
      id,
      owner_id: user.id,
      name,
      status: 'stopped',
      engine: String(payload.engine || DEFAULT_BROWSER_CONFIG.engine).slice(0, 32),
      chromium_version: chromiumVersion,
      executable_path: executablePath,
      source_type: String(payload.source_type || 'managed'),
      imported_from_path: String(payload.imported_from_path || '').slice(0, 512),
      import_status: String(payload.import_status || 'native'),
      display_mode: requestedDisplayMode,
      ...res,
      device_scale_factor: Math.max(0.5, Math.min(3, Number(payload.device_scale_factor) || 1)),
      language: String(payload.language || DEFAULT_BROWSER_CONFIG.language).slice(0, 32),
      locale: String(payload.locale || DEFAULT_BROWSER_CONFIG.locale).slice(0, 32),
      timezone: String(payload.timezone || DEFAULT_BROWSER_CONFIG.timezone).slice(0, 64),
      user_agent: String(payload.user_agent || '').slice(0, 512),
      javascript_enabled: payload.javascript_enabled !== undefined ? Boolean(payload.javascript_enabled) : true,
      cookies_enabled: payload.cookies_enabled !== undefined ? Boolean(payload.cookies_enabled) : true,
      proxy_mode: payload.proxy_mode === 'custom' ? 'custom' : 'direct',
      proxy_server: String(payload.proxy_server || '').trim().slice(0, 512),
      proxy_username: String(payload.proxy_username || '').slice(0, 128),
      proxy_password: String(payload.proxy_password || '').slice(0, 128),
      home_url: String(payload.home_url || settings.defaultHomeUrl || DEFAULT_BROWSER_CONFIG.homeUrl).trim().slice(0, 512),
      current_url: 'about:blank',
      max_ram_mb: Math.max(256, Math.min(8192, Number(payload.max_ram_mb) || settings.maxRamPerBrowserMb)),
      max_cpu_percent: Math.max(10, Math.min(100, Number(payload.max_cpu_percent) || settings.maxCpuPerContainerPercent)),
      storage_dir: paths.root
    };

    if (browserInput.proxy_mode === 'custom') {
      validateProxyConfig(browserInput);
    }

    const created = db.createBrowser(browserInput);
    profileManager.initProfile(created);

    if (payload.import_profile_dir && String(payload.import_profile_dir).trim()) {
      profileManager.importFromDirectory(String(payload.import_profile_dir).trim(), created);
    }

    db.addAuditLog({
      userId: user.id,
      browserId: id,
      action: payload.source_type && payload.source_type !== 'managed' ? 'browser.import' : 'browser.create',
      details: `${payload.source_type && payload.source_type !== 'managed' ? 'Imported' : 'Created'} ${name} (${id})`
    });

    const enriched = this.enrichBrowser(created);
    this.io?.emit('browser:created', enriched);
    return enriched;
  }

  async startBrowser(browserId, user = null) {
    profileManager.validateBrowserId(browserId);
    const browser = db.getBrowserById(browserId);
    if (!browser) throw new Error('Browser instance not found.');
    if (user && user.role !== 'admin' && browser.owner_id !== user.id) {
      const err = new Error('Access denied.');
      err.status = 403;
      throw err;
    }

    if (this.sessions.has(browserId)) {
      return this.enrichBrowser(browser);
    }
    if (this.startingLocks.has(browserId)) {
      throw new Error('Browser instance is already starting.');
    }

    const settings = db.getSettings();
    const activeCount = this.sessions.size;
    if (activeCount >= Number(settings.maxBrowsers)) {
      throw new Error(
        `Maximum concurrent browser limit reached (${activeCount}/${settings.maxBrowsers}). Stop another instance or increase the limit in Settings.`
      );
    }

    this.startingLocks.add(browserId);
    try {
      db.updateBrowser(browserId, { status: 'starting' });
      this.io?.emit('browser:status', { id: browserId, status: 'starting' });

      const paths = profileManager.initProfile(browser);
      profileManager.cleanStaleLocks(browserId);

      const caps = getDisplayCapabilities();
      const useDesktopNoVnc = browser.display_mode !== 'cdp_stream' && caps.desktopNovncSupported;

      if (useDesktopNoVnc) {
        const desktopSession = new DesktopBrowserSession({
          browser,
          paths,
          io: this.io,
          onClose: (closedId) => {
            this.sessions.delete(closedId);
            db.updateBrowser(closedId, { status: 'stopped', pid: null, x_display: '', vnc_port: null });
            this.io?.emit('browser:status', { id: closedId, status: 'stopped', pid: null });
          }
        });

        const info = await desktopSession.start();
        const updated = db.updateBrowser(browserId, {
          status: 'running',
          pid: info.mainPid,
          chromium_version: info.chromiumVersion,
          executable_path: info.executablePath,
          display_mode: 'desktop_novnc',
          x_display: info.xDisplay,
          vnc_port: info.vncPort,
          current_url: browser.home_url || 'https://www.google.com',
          last_activity_at: new Date().toISOString()
        });
        desktopSession.browser = updated;
        this.sessions.set(browserId, desktopSession);

        db.addAuditLog({
          userId: user?.id || browser.owner_id,
          browserId,
          action: 'browser.start_desktop',
          details: `Started real graphical Chromium on ${info.xDisplay} (VNC ${info.vncPort}, PID ${info.mainPid})`
        });

        const enriched = this.enrichBrowser(updated);
        this.io?.emit('browser:status', enriched);
        return enriched;
      }

      // Fallback CDP stream mode (when Xvfb/x11vnc is unavailable, e.g. native Windows host)
      const { context, mainPid, chromiumVersion } = await launchIsolatedChromium(browser, paths);

      const updated = db.updateBrowser(browserId, {
        status: 'running',
        pid: mainPid,
        chromium_version: chromiumVersion,
        display_mode: 'cdp_stream',
        x_display: '',
        vnc_port: null,
        last_activity_at: new Date().toISOString()
      });

      const session = new BrowserSession({
        browser: updated,
        context,
        paths,
        io: this.io,
        onClose: (closedId) => {
          this.sessions.delete(closedId);
          db.updateBrowser(closedId, { status: 'stopped', pid: null });
          this.io?.emit('browser:status', { id: closedId, status: 'stopped', pid: null });
        }
      });

      this.sessions.set(browserId, session);
      await session.init();

      db.addAuditLog({
        userId: user?.id || browser.owner_id,
        browserId,
        action: 'browser.start',
        details: `Started ${browser.name} (PID ${mainPid || 'unknown'})`
      });

      const enriched = this.enrichBrowser(db.getBrowserById(browserId));
      this.io?.emit('browser:status', enriched);
      return enriched;
    } catch (err) {
      db.updateBrowser(browserId, { status: 'error', pid: null, x_display: '', vnc_port: null });
      this.io?.emit('browser:status', { id: browserId, status: 'error', error: err.message });
      throw err;
    } finally {
      this.startingLocks.delete(browserId);
    }
  }

  async stopBrowser(browserId, user = null, systemTriggered = false) {
    profileManager.validateBrowserId(browserId);
    const browser = db.getBrowserById(browserId);
    if (!browser) throw new Error('Browser instance not found.');
    if (!systemTriggered && user && user.role !== 'admin' && browser.owner_id !== user.id) {
      const err = new Error('Access denied.');
      err.status = 403;
      throw err;
    }

    const session = this.sessions.get(browserId);
    if (session) {
      db.updateBrowser(browserId, { status: 'stopping' });
      this.io?.emit('browser:status', { id: browserId, status: 'stopping' });
      await session.close();
      this.sessions.delete(browserId);
    }

    const updated = db.updateBrowser(browserId, { status: 'stopped', pid: null, x_display: '', vnc_port: null });
    profileManager.cleanStaleLocks(browserId);

    if (!systemTriggered) {
      db.addAuditLog({
        userId: user?.id || browser.owner_id,
        browserId,
        action: 'browser.stop',
        details: `Stopped ${browser.name}`
      });
    }

    const enriched = this.enrichBrowser(updated);
    this.io?.emit('browser:status', enriched);
    return enriched;
  }

  async restartBrowser(browserId, user = null) {
    await this.stopBrowser(browserId, user);
    return this.startBrowser(browserId, user);
  }

  async updateBrowser(browserId, user, patch = {}) {
    profileManager.validateBrowserId(browserId);
    const existing = db.getBrowserById(browserId);
    if (!existing) throw new Error('Browser instance not found.');
    if (user.role !== 'admin' && existing.owner_id !== user.id) {
      const err = new Error('Access denied.');
      err.status = 403;
      throw err;
    }

    const updates = {};
    if (patch.name !== undefined) {
      const name = String(patch.name).trim();
      if (!name || name.length > 80) throw new Error('Name must be 1–80 characters.');
      updates.name = name;
    }
    if (patch.executable_path !== undefined) {
      const raw = String(patch.executable_path).trim();
      if (raw) {
        const validated = validateExecutablePath(raw);
        updates.executable_path = validated.executablePath;
        updates.chromium_version = validated.version;
      } else {
        updates.executable_path = '';
      }
    }
    if (patch.display_mode === 'desktop_novnc' || patch.display_mode === 'cdp_stream') {
      updates.display_mode = patch.display_mode;
    }
    if (patch.resolution !== undefined || patch.screen_width !== undefined || patch.screen_height !== undefined) {
      Object.assign(updates, this.#parseResolution(patch.resolution, patch.screen_width, patch.screen_height));
    }
    if (patch.device_scale_factor !== undefined) {
      updates.device_scale_factor = Math.max(0.5, Math.min(3, Number(patch.device_scale_factor) || 1));
    }
    if (patch.language !== undefined) updates.language = String(patch.language).slice(0, 32);
    if (patch.locale !== undefined) updates.locale = String(patch.locale).slice(0, 32);
    if (patch.timezone !== undefined) updates.timezone = String(patch.timezone).slice(0, 64);
    if (patch.user_agent !== undefined) updates.user_agent = String(patch.user_agent).slice(0, 512);
    if (patch.javascript_enabled !== undefined) updates.javascript_enabled = Boolean(patch.javascript_enabled);
    if (patch.cookies_enabled !== undefined) updates.cookies_enabled = Boolean(patch.cookies_enabled);
    if (patch.proxy_mode !== undefined) updates.proxy_mode = patch.proxy_mode === 'custom' ? 'custom' : 'direct';
    if (patch.proxy_server !== undefined) updates.proxy_server = String(patch.proxy_server).trim().slice(0, 512);
    if (patch.proxy_username !== undefined) updates.proxy_username = String(patch.proxy_username).slice(0, 128);
    if (patch.proxy_password !== undefined && patch.proxy_password !== '••••••••') {
      updates.proxy_password = String(patch.proxy_password).slice(0, 128);
    }
    if (patch.home_url !== undefined) updates.home_url = String(patch.home_url).trim().slice(0, 512);
    if (patch.max_ram_mb !== undefined) updates.max_ram_mb = Math.max(256, Math.min(8192, Number(patch.max_ram_mb) || 1024));
    if (patch.max_cpu_percent !== undefined) {
      updates.max_cpu_percent = Math.max(10, Math.min(100, Number(patch.max_cpu_percent) || 80));
    }

    const merged = { ...existing, ...updates };
    if (merged.proxy_mode === 'custom') {
      validateProxyConfig(merged);
    }

    const updated = db.updateBrowser(browserId, updates);
    profileManager.writeMetadata(updated);

    const activeSession = this.sessions.get(browserId);
    if (activeSession) {
      activeSession.browser = updated;
    }

    db.addAuditLog({
      userId: user.id,
      browserId,
      action: 'browser.update',
      details: `Updated settings for ${updated.name}`
    });

    const enriched = this.enrichBrowser(updated);
    this.io?.emit('browser:updated', enriched);
    return enriched;
  }

  async duplicateBrowser(browserId, user, newName = null) {
    profileManager.validateBrowserId(browserId);
    const source = db.getBrowserById(browserId);
    if (!source) throw new Error('Source browser instance not found.');
    if (user.role !== 'admin' && source.owner_id !== user.id) {
      const err = new Error('Access denied.');
      err.status = 403;
      throw err;
    }

    const id = db.getNextBrowserId();
    const paths = profileManager.getPaths(id);
    const cloned = db.createBrowser({
      ...source,
      id,
      owner_id: user.id,
      name: (newName && String(newName).trim()) || `${source.name} (Copy)`,
      status: 'stopped',
      pid: null,
      x_display: '',
      vnc_port: null,
      storage_dir: paths.root
    });

    profileManager.duplicateProfile(source.id, cloned);
    db.addAuditLog({
      userId: user.id,
      browserId: id,
      action: 'browser.duplicate',
      details: `Duplicated ${source.id} -> ${id}`
    });

    const enriched = this.enrichBrowser(cloned);
    this.io?.emit('browser:created', enriched);
    return enriched;
  }

  async deleteBrowser(browserId, user) {
    profileManager.validateBrowserId(browserId);
    const existing = db.getBrowserById(browserId);
    if (!existing) throw new Error('Browser instance not found.');
    if (user.role !== 'admin' && existing.owner_id !== user.id) {
      const err = new Error('Access denied.');
      err.status = 403;
      throw err;
    }

    await this.stopBrowser(browserId, user);
    profileManager.deleteProfile(browserId);
    db.deleteBrowser(browserId);
    db.addAuditLog({
      userId: user.id,
      browserId,
      action: 'browser.delete',
      details: `Deleted ${existing.name} (${browserId})`
    });

    this.io?.emit('browser:deleted', { id: browserId });
    return { deleted: true, id: browserId };
  }

  async stopAllOnShutdown() {
    const ids = Array.from(this.sessions.keys());
    for (const id of ids) {
      await this.stopBrowser(id, null, true).catch(() => {});
    }
  }
}

export const browserManager = new BrowserManager();
export default browserManager;
