import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import db from '../database/database.js';
import { SECURITY_CONFIG } from '../config/security-config.js';
import { findChromiumPidsForProfile } from './chromium-launcher.js';
import profileManager from './profile-manager.js';

const SPECIAL_KEYS = {
  Backspace: { keyCode: 8, code: 'Backspace' },
  Tab: { keyCode: 9, code: 'Tab' },
  Enter: { keyCode: 13, code: 'Enter', text: '\r' },
  Shift: { keyCode: 16, code: 'ShiftLeft' },
  Control: { keyCode: 17, code: 'ControlLeft' },
  Alt: { keyCode: 18, code: 'AltLeft' },
  Escape: { keyCode: 27, code: 'Escape' },
  ' ': { keyCode: 32, code: 'Space', text: ' ' },
  PageUp: { keyCode: 33, code: 'PageUp' },
  PageDown: { keyCode: 34, code: 'PageDown' },
  End: { keyCode: 35, code: 'End' },
  Home: { keyCode: 36, code: 'Home' },
  ArrowLeft: { keyCode: 37, code: 'ArrowLeft' },
  ArrowUp: { keyCode: 38, code: 'ArrowUp' },
  ArrowRight: { keyCode: 39, code: 'ArrowRight' },
  ArrowDown: { keyCode: 40, code: 'ArrowDown' },
  Delete: { keyCode: 46, code: 'Delete' }
};

export function sanitizeNavigationUrl(rawUrl) {
  const input = String(rawUrl || '').trim();
  if (!input) throw new Error('URL cannot be empty.');
  if (input === 'about:blank') return input;

  let candidate = input;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    if (candidate.includes('.') && !candidate.includes(' ')) {
      candidate = `https://${candidate}`;
    } else {
      candidate = `https://duckduckgo.com/?q=${encodeURIComponent(candidate)}`;
    }
  }

  const parsed = new URL(candidate);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are permitted.');
  }
  return parsed.toString();
}

export class BrowserSession {
  constructor({ browser, context, paths, io, onClose }) {
    this.browser = browser;
    this.context = context;
    this.paths = paths;
    this.io = io;
    this.onClose = onClose;

    this.tabs = new Map(); // tabId -> { id, page, cdp, title, url }
    this.activeTabId = null;
    this.screencastRunning = false;
    this.viewerSockets = new Set();
    this.pendingFileChooser = null;
    this.startedAt = new Date().toISOString();
    this.lastActivityAt = Date.now();
    this.closing = false;

    this.context.on('page', (page) => {
      this.#attachPage(page).catch((err) => {
        console.error(`[${this.browser.id}] Failed attaching new page:`, err.message);
      });
    });

    this.context.on('close', () => {
      if (!this.closing && this.onClose) {
        this.onClose(this.browser.id);
      }
    });
  }

  async init() {
    const existingPages = this.context.pages();
    const initialPage = existingPages.length > 0 ? existingPages[0] : await this.context.newPage();
    await this.#attachPage(initialPage);

    const homeUrl = this.browser.home_url || 'https://example.com';
    const currentUrl = initialPage.url();
    if (!currentUrl || currentUrl === 'about:blank') {
      try {
        await initialPage.goto(sanitizeNavigationUrl(homeUrl), { waitUntil: 'domcontentloaded', timeout: 20000 });
      } catch {
        // Leave page ready even if target site is slow/unreachable
      }
    }
    await this.#syncTabMetadata(this.activeTabId);
    this.emitTabs();
  }

  getRoomName() {
    return `browser:${this.browser.id}`;
  }

  touchActivity() {
    this.lastActivityAt = Date.now();
    const iso = new Date(this.lastActivityAt).toISOString();
    const active = this.getActiveTab();
    db.updateBrowser(this.browser.id, {
      last_activity_at: iso,
      current_url: active?.url || this.browser.current_url
    });
  }

  getActiveTab() {
    return this.tabs.get(this.activeTabId) || null;
  }

  getPids() {
    return findChromiumPidsForProfile(this.paths.profile);
  }

  async #attachPage(page) {
    for (const tab of this.tabs.values()) {
      if (tab.page === page) return tab;
    }

    const tabId = `tab-${crypto.randomUUID().slice(0, 8)}`;
    const cdp = await this.context.newCDPSession(page);
    const tab = {
      id: tabId,
      page,
      cdp,
      title: 'New Tab',
      url: page.url() || 'about:blank',
      zoom: 1
    };

    this.tabs.set(tabId, tab);
    if (!this.activeTabId) {
      this.activeTabId = tabId;
    }

    cdp.on('Page.screencastFrame', async ({ data, metadata, sessionId }) => {
      try {
        await cdp.send('Page.screencastFrameAck', { sessionId });
      } catch {
        return;
      }
      if (this.activeTabId === tabId && this.viewerSockets.size > 0) {
        this.io.to(this.getRoomName()).emit('viewer:frame', {
          browserId: this.browser.id,
          tabId,
          data,
          metadata
        });
      }
    });

    page.on('framenavigated', async (frame) => {
      if (frame === page.mainFrame()) {
        await this.#syncTabMetadata(tabId);
        this.emitTabs();
      }
    });

    page.on('load', async () => {
      await this.#syncTabMetadata(tabId);
      this.emitTabs();
    });

    page.on('filechooser', (fileChooser) => {
      this.pendingFileChooser = fileChooser;
      this.io.to(this.getRoomName()).emit('viewer:filechooser', {
        browserId: this.browser.id,
        multiple: fileChooser.isMultiple(),
        pageUrl: page.url() || ''
      });
    });

    page.on('download', async (download) => {
      await this.#handleDownload(download);
    });

    page.on('close', async () => {
      this.tabs.delete(tabId);
      if (this.activeTabId === tabId) {
        const next = this.tabs.keys().next().value || null;
        this.activeTabId = next;
        if (this.activeTabId && this.viewerSockets.size > 0) {
          await this.restartScreencast();
        }
      }
      this.emitTabs();
    });

    // Automatically focus newly opened target=_blank tabs
    await this.switchTab(tabId);
    return tab;
  }

  async #handleDownload(download) {
    const rawName = path.basename(download.suggestedFilename() || `download-${Date.now()}`);
    const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const ext = path.extname(safeName).toLowerCase();

    if (SECURITY_CONFIG.blockedDownloadExtensions.has(ext)) {
      await download.cancel().catch(() => {});
      this.io.to(this.getRoomName()).emit('viewer:notice', {
        browserId: this.browser.id,
        level: 'warning',
        message: `Blocked potentially unsafe download file type (${ext}): ${safeName}`
      });
      return;
    }

    const uniqueName = `${Date.now()}-${safeName}`;
    const savePath = path.resolve(this.paths.downloads, uniqueName);
    if (!savePath.startsWith(this.paths.downloads + path.sep)) {
      await download.cancel().catch(() => {});
      return;
    }

    try {
      await download.saveAs(savePath);
      const stat = fs.statSync(savePath);
      if (stat.size > SECURITY_CONFIG.maxDownloadBytes) {
        fs.rmSync(savePath, { force: true });
        this.io.to(this.getRoomName()).emit('viewer:notice', {
          browserId: this.browser.id,
          level: 'warning',
          message: `Download exceeded size limit (${safeName})`
        });
        return;
      }

      const record = db.createDownloadRecord({
        id: crypto.randomUUID(),
        browserId: this.browser.id,
        ownerId: this.browser.owner_id,
        filename: safeName,
        savedPath: savePath,
        sourceUrl: download.url(),
        sizeBytes: stat.size,
        status: 'completed'
      });

      this.io.emit('browser:download', { browserId: this.browser.id, download: record });
      this.io.to(this.getRoomName()).emit('viewer:notice', {
        browserId: this.browser.id,
        level: 'info',
        message: `Downloaded ${safeName} (${Math.round(stat.size / 1024)} KB)`
      });
    } catch (err) {
      console.error(`[${this.browser.id}] Download failed:`, err.message);
    }
  }

  async #syncTabMetadata(tabId) {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    try {
      tab.url = tab.page.url() || 'about:blank';
      tab.title = (await tab.page.title()) || tab.url || 'New Tab';
      if (this.activeTabId === tabId) {
        db.updateBrowser(this.browser.id, {
          current_url: tab.url,
          last_activity_at: new Date().toISOString()
        });
      }
    } catch {
      // Tab may be mid-navigation or closed
    }
  }

  getTabsSummary() {
    const list = [];
    for (const tab of this.tabs.values()) {
      list.push({
        id: tab.id,
        title: tab.title,
        url: tab.url,
        active: tab.id === this.activeTabId,
        zoom: tab.zoom
      });
    }
    return list;
  }

  emitTabs() {
    this.io.to(this.getRoomName()).emit('viewer:tabs', {
      browserId: this.browser.id,
      activeTabId: this.activeTabId,
      tabs: this.getTabsSummary()
    });
    const active = this.getActiveTab();
    this.io.emit('browser:updated', {
      id: this.browser.id,
      current_url: active?.url || this.browser.current_url,
      tabsCount: this.tabs.size
    });
  }

  async addViewerSocket(socketId) {
    this.viewerSockets.add(socketId);
    this.touchActivity();
    await this.ensureScreencast();
  }

  async removeViewerSocket(socketId) {
    this.viewerSockets.delete(socketId);
    if (this.viewerSockets.size === 0) {
      await this.stopScreencast();
    }
  }

  async ensureScreencast() {
    const tab = this.getActiveTab();
    if (!tab || this.screencastRunning) return;
    const settings = db.getSettings();
    try {
      await tab.cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: Number(settings.screencastQuality) || 78,
        maxWidth: Math.min(1920, Number(this.browser.screen_width) || 1920),
        maxHeight: Math.min(1080, Number(this.browser.screen_height) || 1080),
        everyNthFrame: 1
      });
      this.screencastRunning = true;
    } catch (err) {
      console.error(`[${this.browser.id}] startScreencast error:`, err.message);
    }
  }

  async stopScreencast() {
    if (!this.screencastRunning) return;
    const tab = this.getActiveTab();
    this.screencastRunning = false;
    if (!tab) return;
    try {
      await tab.cdp.send('Page.stopScreencast');
    } catch {
      // Ignore if tab closed
    }
  }

  async restartScreencast() {
    await this.stopScreencast();
    if (this.viewerSockets.size > 0) {
      await this.ensureScreencast();
    }
  }

  async createTab(url) {
    this.touchActivity();
    const page = await this.context.newPage();
    const targetUrl = url ? sanitizeNavigationUrl(url) : sanitizeNavigationUrl(this.browser.home_url || 'https://example.com');
    page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    return this.getTabsSummary();
  }

  async switchTab(tabId) {
    if (!this.tabs.has(tabId)) return;
    await this.stopScreencast();
    this.activeTabId = tabId;
    const tab = this.getActiveTab();
    try {
      await tab.page.bringToFront();
    } catch {
      // Ignore focus error
    }
    await this.#syncTabMetadata(tabId);
    this.emitTabs();
    if (this.viewerSockets.size > 0) {
      await this.ensureScreencast();
    }
  }

  async closeTab(tabId) {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    if (this.tabs.size === 1) {
      await this.navigate(this.browser.home_url || 'https://example.com');
      return;
    }
    await tab.page.close();
  }

  async navigate(rawUrl) {
    this.touchActivity();
    const tab = this.getActiveTab();
    if (!tab) throw new Error('No active tab available.');
    const url = sanitizeNavigationUrl(rawUrl);
    await tab.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await this.#syncTabMetadata(tab.id);
    this.emitTabs();
  }

  async goBack() {
    this.touchActivity();
    const tab = this.getActiveTab();
    if (!tab) return;
    await tab.page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
    await this.#syncTabMetadata(tab.id);
    this.emitTabs();
  }

  async goForward() {
    this.touchActivity();
    const tab = this.getActiveTab();
    if (!tab) return;
    await tab.page.goForward({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
    await this.#syncTabMetadata(tab.id);
    this.emitTabs();
  }

  async reload() {
    this.touchActivity();
    const tab = this.getActiveTab();
    if (!tab) return;
    await tab.page.reload({ waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
    await this.#syncTabMetadata(tab.id);
    this.emitTabs();
  }

  async goHome() {
    await this.navigate(this.browser.home_url || 'https://example.com');
  }

  async setZoom(zoomLevel) {
    const tab = this.getActiveTab();
    if (!tab) return;
    const clamped = Math.max(0.5, Math.min(2.0, Number(zoomLevel) || 1));
    tab.zoom = clamped;
    await tab.page.evaluate((z) => {
      document.documentElement.style.zoom = String(z);
    }, clamped).catch(() => {});
    this.emitTabs();
  }

  async dispatchMouse(payload) {
    this.touchActivity();
    const tab = this.getActiveTab();
    if (!tab) return;
    const type = payload.type;
    const x = Number(payload.x) || 0;
    const y = Number(payload.y) || 0;
    const button = payload.button || 'none';
    const buttons = Number(payload.buttons) || 0;
    const clickCount = Number(payload.clickCount) || 1;

    await tab.cdp
      .send('Input.dispatchMouseEvent', {
        type,
        x,
        y,
        button,
        buttons,
        clickCount,
        deltaX: Number(payload.deltaX) || 0,
        deltaY: Number(payload.deltaY) || 0
      })
      .catch(() => {});
  }

  async dispatchKey(payload) {
    this.touchActivity();
    const tab = this.getActiveTab();
    if (!tab) return;
    const { type, key, code, modifiers = 0 } = payload;

    const special = SPECIAL_KEYS[key];
    if (special) {
      await tab.cdp
        .send('Input.dispatchKeyEvent', {
          type,
          key,
          code: code || special.code,
          windowsVirtualKeyCode: special.keyCode,
          nativeVirtualKeyCode: special.keyCode,
          modifiers,
          text: type === 'keyDown' && special.text ? special.text : undefined
        })
        .catch(() => {});
      return;
    }

    if (type === 'keyDown' && key && key.length === 1 && !(modifiers & 2) && !(modifiers & 4)) {
      await tab.cdp
        .send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key,
          code: code || '',
          modifiers,
          text: key
        })
        .catch(() => {});
      await tab.cdp
        .send('Input.dispatchKeyEvent', {
          type: 'char',
          text: key,
          modifiers
        })
        .catch(() => {});
    } else {
      await tab.cdp
        .send('Input.dispatchKeyEvent', {
          type,
          key,
          code: code || '',
          modifiers
        })
        .catch(() => {});
    }
  }

  async insertText(text) {
    this.touchActivity();
    const tab = this.getActiveTab();
    if (!tab || typeof text !== 'string') return;
    await tab.cdp.send('Input.insertText', { text }).catch(() => {});
  }

  getPendingFileChooserState() {
    return {
      active: Boolean(this.pendingFileChooser),
      multiple: this.pendingFileChooser ? Boolean(this.pendingFileChooser.isMultiple()) : false,
      pageUrl: ''
    };
  }

  clearPendingFileChooser() {
    this.pendingFileChooser = null;
  }

  async satisfyFileChooser(filePaths) {
    if (!this.pendingFileChooser) {
      throw new Error('No file upload dialog is currently open in the browser. Click an upload/file button on the website first or drag-and-drop files onto the viewer.');
    }
    const chooser = this.pendingFileChooser;
    const isMultiple = chooser.isMultiple();
    const filesToSet = isMultiple ? filePaths : [filePaths[0]];
    this.pendingFileChooser = null;
    await chooser.setFiles(filesToSet);
    this.touchActivity();
    this.io.to(this.getRoomName()).emit('viewer:filechooser:resolved', {
      browserId: this.browser.id,
      count: filesToSet.length
    });
    return { appliedCount: filesToSet.length, multiple: isMultiple };
  }

  async injectDragDropFiles(filePaths, dropCoords = {}) {
    const tab = this.getActiveTab();
    if (!tab) throw new Error('No active browser tab available.');
    const width = Number(this.browser.screen_width) || 1920;
    const height = Number(this.browser.screen_height) || 1080;
    const vx =
      dropCoords.ratioX !== undefined
        ? Math.max(4, Math.min(width - 4, Math.round(Number(dropCoords.ratioX) * width)))
        : Math.round(width / 2);
    const vy =
      dropCoords.ratioY !== undefined
        ? Math.max(4, Math.min(height - 4, Math.round(Number(dropCoords.ratioY) * height)))
        : Math.round(height / 2);

    const dragData = { items: [], files: filePaths, dragOperationsMask: 1 };
    await tab.cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', x: vx, y: vy, data: dragData });
    await tab.cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x: vx, y: vy, data: dragData });
    await tab.cdp.send('Input.dispatchDragEvent', { type: 'drop', x: vx, y: vy, data: dragData });
    this.touchActivity();
    return { appliedCount: filePaths.length, x: vx, y: vy };
  }

  async getCookies() {
    if (!this.browser.cookies_enabled) return [];
    return this.context.cookies();
  }

  async clearCookies() {
    await this.context.clearCookies();
  }

  async close() {
    this.closing = true;
    this.pendingFileChooser = null;
    await this.stopScreencast();
    try {
      await this.context.close();
    } catch {
      // Context may already be closed
    }
    try {
      profileManager.clearUploads(this.browser.id);
    } catch {
      // Ignore
    }
  }
}
