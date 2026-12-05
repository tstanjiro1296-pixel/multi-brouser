import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import db from '../database/database.js';
import { SECURITY_CONFIG } from '../config/security-config.js';
import profileManager from './profile-manager.js';
import {
  getDefaultChromiumExecutable,
  queryBrowserBinaryVersion,
  validateExecutablePath
} from './browser-detector.js';
import { findChromiumPidsForProfile, validateProxyConfig } from './chromium-launcher.js';

const allocatedDisplays = new Set();
const allocatedPorts = new Set();
const allocatedCdpPorts = new Set();

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true));
    });
  });
}

async function allocateDisplayAndPort() {
  let displayNum = null;
  for (let d = 100; d <= 199; d++) {
    if (allocatedDisplays.has(d)) continue;
    if (fs.existsSync(`/tmp/.X${d}-lock`) || fs.existsSync(`/tmp/.X11-unix/X${d}`)) continue;
    displayNum = d;
    allocatedDisplays.add(d);
    break;
  }
  if (displayNum === null) {
    throw new Error('No free X11 virtual displays available.');
  }

  let vncPort = null;
  for (let p = 5901; p <= 5999; p++) {
    if (allocatedPorts.has(p)) continue;
    if (await isPortFree(p)) {
      vncPort = p;
      allocatedPorts.add(p);
      break;
    }
  }
  if (vncPort === null) {
    allocatedDisplays.delete(displayNum);
    throw new Error('No free localhost VNC ports available.');
  }

  let cdpPort = null;
  for (let p = 9222; p <= 9399; p++) {
    if (allocatedCdpPorts.has(p)) continue;
    if (await isPortFree(p)) {
      cdpPort = p;
      allocatedCdpPorts.add(p);
      break;
    }
  }
  if (cdpPort === null) {
    allocatedDisplays.delete(displayNum);
    allocatedPorts.delete(vncPort);
    throw new Error('No free localhost CDP debugging ports available.');
  }

  return { displayNum, displayStr: `:${displayNum}`, vncPort, cdpPort };
}

function waitForFile(filePath, timeoutMs = 5000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (fs.existsSync(filePath)) return resolve();
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`Timed out waiting for ${filePath}`));
      }
      setTimeout(check, 60);
    };
    check();
  });
}

function waitForTcpPort(port, host = '127.0.0.1', timeoutMs = 6000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.connect({ port, host });
      sock.once('connect', () => {
        sock.destroy();
        resolve();
      });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() - start > timeoutMs) {
          return reject(new Error(`Timed out waiting for VNC port ${port}`));
        }
        setTimeout(attempt, 100);
      });
    };
    attempt();
  });
}

function writeOpenboxConfig(browserId) {
  const cfgPath = `/tmp/ghost-openbox-${browserId}.xml`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <resistance><strength>10</strength><screen_edge_strength>20</screen_edge_strength></resistance>
  <focus><focusNew>yes</focusNew><followMouse>no</followMouse></focus>
  <placement><policy>Smart</policy></placement>
  <desktops><number>1</number></desktops>
  <applications>
    <application class="*">
      <decor>no</decor>
      <maximized>yes</maximized>
      <position force="yes"><x>0</x><y>0</y></position>
    </application>
  </applications>
</openbox_config>`;
  fs.writeFileSync(cfgPath, xml, 'utf8');
  return cfgPath;
}

function configureChromiumPreferences(paths) {
  const defaultDir = path.join(paths.profile, 'Default');
  fs.mkdirSync(defaultDir, { recursive: true });
  const prefsFile = path.join(defaultDir, 'Preferences');
  let prefs = {};
  if (fs.existsSync(prefsFile)) {
    try {
      prefs = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
    } catch {
      prefs = {};
    }
  }
  prefs.download = {
    ...(prefs.download || {}),
    default_directory: paths.downloads,
    prompt_for_download: false,
    directory_upgrade: true
  };
  prefs.savefile = {
    ...(prefs.savefile || {}),
    default_directory: paths.downloads
  };
  prefs.browser = {
    ...(prefs.browser || {}),
    show_home_button: true,
    has_seen_welcome_page: true,
    check_default_browser: false
  };
  prefs.bookmark_bar = {
    ...(prefs.bookmark_bar || {}),
    show_on_all_tabs: true
  };
  fs.writeFileSync(prefsFile, JSON.stringify(prefs), 'utf8');
}

function killProcessGracefully(proc, timeoutMs = 2000) {
  return new Promise((resolve) => {
    if (!proc || proc.killed || proc.exitCode !== null) return resolve();
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    proc.once('exit', finish);
    try {
      proc.kill('SIGTERM');
    } catch {
      return finish();
    }
    setTimeout(() => {
      if (!done) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore
        }
        finish();
      }
    }, timeoutMs);
  });
}

export class DesktopBrowserSession {
  constructor({ browser, paths, io, onClose }) {
    this.browser = browser;
    this.paths = paths;
    this.io = io;
    this.onClose = onClose;

    this.mode = 'desktop_novnc';
    this.displayNum = null;
    this.displayStr = '';
    this.vncPort = null;
    this.cdpPort = null;
    this.openboxCfgPath = null;

    this.xvfbProc = null;
    this.openboxProc = null;
    this.chromiumProc = null;
    this.vncProc = null;
    this.cdpBrowser = null;
    this.cdpContext = null;

    this.tabs = new Map();
    this.activeTabId = null;
    this.viewerSockets = new Set();
    this.pendingFileChooser = null;
    this.pendingFileChooserInfo = { active: false, multiple: false, pageUrl: '' };
    this.startedAt = Date.now();
    this.lastActivityAt = Date.now();
    this.closing = false;
    this.downloadWatcher = null;
    this.seenDownloads = new Set();
    this.xEnv = null;
  }

  #spawnX11Vnc() {
    const proc = spawn(
      'x11vnc',
      [
        '-display',
        this.displayStr,
        '-localhost',
        '-nopw',
        '-forever',
        '-shared',
        '-rfbport',
        String(this.vncPort),
        '-noxdamage',
        '-xkb',
        '-quiet'
      ],
      { env: this.xEnv || process.env, stdio: 'ignore' }
    );
    proc.once('exit', (code) => {
      if (!this.closing && this.chromiumProc && this.chromiumProc.exitCode === null) {
        console.warn(`[DesktopSession:${this.browser.id}] x11vnc exited (code ${code}), restarting on ${this.displayStr}:${this.vncPort}`);
        setTimeout(() => {
          if (!this.closing && this.chromiumProc && this.chromiumProc.exitCode === null) {
            this.vncProc = this.#spawnX11Vnc();
          }
        }, 300);
      }
    });
    return proc;
  }

  async start() {
    this.startedAt = Date.now();
    const execPath = this.browser.executable_path
      ? validateExecutablePath(this.browser.executable_path).executablePath
      : getDefaultChromiumExecutable();

    if (!execPath) {
      throw new Error('No Chromium executable binary found on server. Configure an executable path first.');
    }

    const width = Math.max(640, Math.min(3840, Number(this.browser.screen_width) || 1920));
    const height = Math.max(480, Math.min(2160, Number(this.browser.screen_height) || 1080));
    const scale = Math.max(0.5, Math.min(3, Number(this.browser.device_scale_factor) || 1));

    const alloc = await allocateDisplayAndPort();
    this.displayNum = alloc.displayNum;
    this.displayStr = alloc.displayStr;
    this.vncPort = alloc.vncPort;
    this.cdpPort = alloc.cdpPort;

    try {
      // 1. Start Xvfb virtual X11 display
      this.xvfbProc = spawn(
        'Xvfb',
        [this.displayStr, '-screen', '0', `${width}x${height}x24`, '-ac', '-nolisten', 'tcp'],
        { stdio: 'ignore' }
      );
      await waitForFile(`/tmp/.X11-unix/X${this.displayNum}`, 5000);

      const xEnv = {
        ...process.env,
        DISPLAY: this.displayStr,
        TZ: this.browser.timezone || 'UTC',
        LANG: `${(this.browser.locale || 'en-US').replace('-', '_')}.UTF-8`
      };
      this.xEnv = xEnv;

      // 2. Start Openbox window manager (maximizes real Chromium cleanly)
      this.openboxCfgPath = writeOpenboxConfig(this.browser.id);
      this.openboxProc = spawn('openbox', ['--config-file', this.openboxCfgPath], {
        env: xEnv,
        stdio: 'ignore'
      });
      await new Promise((r) => setTimeout(r, 200));

      // 3. Prepare Chromium preferences while keeping imported bookmarks/history/cookies
      configureChromiumPreferences(this.paths);
      const proxy = validateProxyConfig(this.browser);

      const chromeArgs = [
        `--user-data-dir=${this.paths.profile}`,
        `--disk-cache-dir=${this.paths.cache}`,
        `--remote-debugging-port=${this.cdpPort}`,
        '--remote-debugging-address=127.0.0.1',
        `--window-size=${width},${height}`,
        '--window-position=0,0',
        '--start-maximized',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-dev-shm-usage',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-blink-features=AutomationControlled',
        '--disable-features=Translate',
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-webgl',
        '--enable-unsafe-swiftshader',
        `--force-device-scale-factor=${scale}`,
        `--lang=${this.browser.language || 'en-US'}`
      ];

      if (process.env.CHROMIUM_NO_SANDBOX === 'true' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
        chromeArgs.push('--no-sandbox');
      }
      if (this.browser.user_agent && this.browser.user_agent.trim()) {
        chromeArgs.push(`--user-agent=${this.browser.user_agent.trim()}`);
      }
      if (!this.browser.javascript_enabled) {
        chromeArgs.push('--blink-settings=scriptEnabled=false');
      }
      if (proxy) {
        chromeArgs.push(`--proxy-server=${proxy.server}`);
      }

      const startUrl = this.browser.home_url || 'https://www.google.com';
      chromeArgs.push(startUrl);

      // 4. Launch REAL graphical Chromium process (no --headless!)
      this.chromiumProc = spawn(execPath, chromeArgs, {
        env: xEnv,
        stdio: 'ignore'
      });

      this.chromiumProc.once('exit', () => {
        if (!this.closing && this.onClose) {
          this.close().then(() => this.onClose(this.browser.id)).catch(() => {});
        }
      });

      // 5. Start x11vnc bound exclusively to localhost
      this.vncProc = this.#spawnX11Vnc();

      await waitForTcpPort(this.vncPort, '127.0.0.1', 6000);
      await this.#attachCdpBridge();
      this.#watchDownloadsFolder();

      const versionOutput = queryBrowserBinaryVersion(execPath);
      const verMatch = versionOutput ? /(\d+\.\d+\.\d+\.\d+|\d+\.\d+)/.exec(versionOutput) : null;

      return {
        mainPid: this.chromiumProc.pid || null,
        chromiumVersion: verMatch ? verMatch[1] : this.browser.chromium_version || '159',
        executablePath: execPath,
        xDisplay: this.displayStr,
        vncPort: this.vncPort
      };
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  #watchDownloadsFolder() {
    if (!fs.existsSync(this.paths.downloads)) return;
    for (const f of fs.readdirSync(this.paths.downloads)) {
      this.seenDownloads.add(f);
    }
    this.downloadWatcher = fs.watch(this.paths.downloads, (_eventType, filename) => {
      if (!filename) return;
      if (filename.endsWith('.crdownload') || filename.endsWith('.tmp') || filename.startsWith('.')) return;
      if (this.seenDownloads.has(filename)) return;

      const fullPath = path.resolve(this.paths.downloads, path.basename(filename));
      if (!fullPath.startsWith(this.paths.downloads + path.sep) || !fs.existsSync(fullPath)) return;

      setTimeout(() => {
        try {
          if (!fs.existsSync(fullPath) || this.seenDownloads.has(filename)) return;
          const stat = fs.statSync(fullPath);
          if (!stat.isFile() || stat.size === 0) return;

          const ext = path.extname(filename).toLowerCase();
          if (SECURITY_CONFIG.blockedDownloadExtensions.has(ext)) {
            fs.rmSync(fullPath, { force: true });
            return;
          }
          if (stat.size > SECURITY_CONFIG.maxDownloadBytes) {
            fs.rmSync(fullPath, { force: true });
            return;
          }

          this.seenDownloads.add(filename);
          const record = db.createDownloadRecord({
            id: crypto.randomUUID(),
            browserId: this.browser.id,
            ownerId: this.browser.owner_id,
            filename,
            savedPath: fullPath,
            sourceUrl: 'Chromium Desktop Download',
            sizeBytes: stat.size,
            status: 'completed'
          });
          this.io?.emit('browser:download', { browserId: this.browser.id, download: record });
        } catch {
          // Ignore transient file state
        }
      }, 600);
    });
  }

  getRoomName() {
    return `browser:${this.browser.id}`;
  }

  getPendingFileChooserState() {
    return {
      active: Boolean(this.pendingFileChooser),
      multiple: Boolean(this.pendingFileChooserInfo?.multiple),
      pageUrl: this.pendingFileChooserInfo?.pageUrl || ''
    };
  }

  clearPendingFileChooser() {
    this.pendingFileChooser = null;
    this.pendingFileChooserInfo = { active: false, multiple: false, pageUrl: '' };
  }

  async #attachCdpBridge() {
    const endpoint = `http://127.0.0.1:${this.cdpPort}`;
    const deadline = Date.now() + 5000;
    let ready = false;
    while (Date.now() < deadline && !this.closing) {
      try {
        const res = await fetch(`${endpoint}/json/version`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // Wait for Chromium CDP endpoint
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!ready || this.closing) return;

    try {
      this.cdpBrowser = await chromium.connectOverCDP(endpoint);
      this.cdpContext = this.cdpBrowser.contexts()[0] || null;
      if (!this.cdpContext) return;

      for (const page of this.cdpContext.pages()) {
        this.#attachCdpPage(page);
      }
      this.cdpContext.on('page', (page) => {
        this.#attachCdpPage(page);
      });
    } catch (err) {
      console.warn(`[DesktopSession:${this.browser.id}] CDP bridge warning:`, err.message);
    }
  }

  #attachCdpPage(page) {
    if (!page || this.tabs.has(page)) return;
    const tabId = `tab-${crypto.randomUUID().slice(0, 8)}`;
    this.tabs.set(page, { id: tabId, page });

    page.on('filechooser', (fileChooser) => {
      this.pendingFileChooser = fileChooser;
      this.pendingFileChooserInfo = {
        active: true,
        multiple: fileChooser.isMultiple(),
        pageUrl: page.url() || ''
      };
      this.io?.to(this.getRoomName()).emit('viewer:filechooser', {
        browserId: this.browser.id,
        multiple: fileChooser.isMultiple(),
        pageUrl: page.url() || ''
      });
    });

    page.on('response', (response) => {
      try {
        if (!response.request().isNavigationRequest() || response.frame() !== page.mainFrame()) return;
        const status = response.status();
        const headers = response.headers();
        const isCfChallenge =
          headers['cf-mitigated'] === 'challenge' ||
          ((status === 403 || status === 429 || status === 503) &&
            String(headers.server || '').toLowerCase().includes('cloudflare'));
        if (isCfChallenge) {
          this.io?.to(this.getRoomName()).emit('viewer:notice', {
            browserId: this.browser.id,
            message: `Destination website triggered a security verification check (HTTP ${status}). Interact directly inside the Chromium window to verify—access is controlled by the destination site and may restrict cloud hosting IPs.`
          });
        } else if (status === 403 || status === 429) {
          this.io?.to(this.getRoomName()).emit('viewer:notice', {
            browserId: this.browser.id,
            message: `Destination website returned HTTP ${status}. The target site may restrict automated traffic or cloud server IPs.`
          });
        }
      } catch {
        // Ignore transient response inspection errors
      }
    });

    page.on('close', () => {
      this.tabs.delete(page);
    });
  }

  async #getActiveCdpPage() {
    if (!this.cdpContext) {
      await this.#attachCdpBridge();
    }
    if (!this.cdpContext) return null;
    const pages = this.cdpContext.pages().filter((p) => !p.isClosed());
    if (pages.length === 0) return null;

    for (let i = pages.length - 1; i >= 0; i--) {
      try {
        const focused = await pages[i].evaluate(() => document.hasFocus());
        if (focused) return pages[i];
      } catch {
        // Ignore mid-navigation
      }
    }
    for (let i = pages.length - 1; i >= 0; i--) {
      try {
        const visible = await pages[i].evaluate(() => document.visibilityState === 'visible');
        if (visible) return pages[i];
      } catch {
        // Ignore
      }
    }
    return pages[pages.length - 1];
  }

  async satisfyFileChooser(filePaths) {
    if (!this.pendingFileChooser) {
      throw new Error('No file upload dialog is currently open in Chromium. Click an upload/file button on the website first or drag-and-drop files onto the viewer.');
    }
    const chooser = this.pendingFileChooser;
    const isMultiple = chooser.isMultiple();
    const filesToSet = isMultiple ? filePaths : [filePaths[0]];
    this.clearPendingFileChooser();

    await chooser.setFiles(filesToSet);
    this.touchActivity();
    this.io?.to(this.getRoomName()).emit('viewer:filechooser:resolved', {
      browserId: this.browser.id,
      count: filesToSet.length
    });
    return { appliedCount: filesToSet.length, multiple: isMultiple };
  }

  async injectDragDropFiles(filePaths, dropCoords = {}) {
    const page = await this.#getActiveCdpPage();
    if (!page || !this.cdpContext) {
      throw new Error('No active Chromium tab available to receive dropped files.');
    }

    const deskW = Number(dropCoords.desktopWidth) || Number(this.browser.screen_width) || 1920;
    const deskH = Number(dropCoords.desktopHeight) || Number(this.browser.screen_height) || 1080;
    const desktopX =
      dropCoords.ratioX !== undefined ? Math.round(Number(dropCoords.ratioX) * deskW) : Math.round(deskW / 2);
    const desktopY =
      dropCoords.ratioY !== undefined ? Math.round(Number(dropCoords.ratioY) * deskH) : Math.round(deskH / 2);

    const winRect = await page
      .evaluate(() => ({
        screenX: window.screenX || 0,
        screenY: window.screenY || 0,
        outerHeight: window.outerHeight || window.innerHeight || 1080,
        innerHeight: window.innerHeight || 960,
        innerWidth: window.innerWidth || 1920
      }))
      .catch(() => ({
        screenX: 0,
        screenY: 0,
        outerHeight: deskH,
        innerHeight: deskH,
        innerWidth: deskW
      }));

    const chromeTop = Math.max(0, winRect.outerHeight - winRect.innerHeight);
    const vx = Math.max(4, Math.min(winRect.innerWidth - 4, desktopX - winRect.screenX));
    const vy = Math.max(4, Math.min(winRect.innerHeight - 4, desktopY - winRect.screenY - chromeTop));

    const cdp = await this.cdpContext.newCDPSession(page);
    try {
      const dragData = { items: [], files: filePaths, dragOperationsMask: 1 };
      await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', x: vx, y: vy, data: dragData });
      await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x: vx, y: vy, data: dragData });
      await cdp.send('Input.dispatchDragEvent', { type: 'drop', x: vx, y: vy, data: dragData });
    } finally {
      await cdp.detach().catch(() => {});
    }

    this.touchActivity();
    return { appliedCount: filePaths.length, x: vx, y: vy };
  }

  touchActivity() {
    this.lastActivityAt = Date.now();
    db.updateBrowser(this.browser.id, {
      last_activity_at: new Date(this.lastActivityAt).toISOString()
    });
  }

  getPids() {
    const pids = new Set(findChromiumPidsForProfile(this.paths.profile));
    if (this.chromiumProc?.pid) pids.add(this.chromiumProc.pid);
    return Array.from(pids);
  }

  getTabsSummary() {
    const list = [];
    for (const entry of this.tabs.values()) {
      try {
        list.push({
          id: entry.id,
          title: 'Chromium Tab',
          url: entry.page.url() || 'about:blank'
        });
      } catch {
        // Ignore closed tab
      }
    }
    return list;
  }

  async getCookies() {
    if (!this.cdpContext) return [];
    try {
      return await this.cdpContext.cookies();
    } catch {
      return [];
    }
  }

  async clearCookies() {
    if (!this.cdpContext) return;
    try {
      await this.cdpContext.clearCookies();
    } catch {
      // Ignore
    }
  }

  async close() {
    if (this.closing) return;
    this.closing = true;
    this.clearPendingFileChooser();

    for (const ws of this.viewerSockets) {
      try {
        if (ws.readyState === ws.OPEN) {
          ws.close(1000, 'Browser session stopped');
        } else if (ws.readyState === ws.CONNECTING) {
          ws.terminate();
        }
      } catch {
        // Ignore
      }
    }
    this.viewerSockets.clear();

    try {
      this.downloadWatcher?.close();
    } catch {
      // Ignore
    }

    try {
      await this.cdpBrowser?.close();
    } catch {
      // Ignore
    }
    this.cdpBrowser = null;
    this.cdpContext = null;

    await killProcessGracefully(this.chromiumProc, 2500);
    await killProcessGracefully(this.vncProc, 1200);
    await killProcessGracefully(this.openboxProc, 1000);
    await killProcessGracefully(this.xvfbProc, 1200);

    try {
      profileManager.clearUploads(this.browser.id);
    } catch {
      // Ignore
    }

    if (this.openboxCfgPath && fs.existsSync(this.openboxCfgPath)) {
      fs.rmSync(this.openboxCfgPath, { force: true });
    }
    if (this.displayNum !== null) {
      allocatedDisplays.delete(this.displayNum);
    }
    if (this.vncPort !== null) {
      allocatedPorts.delete(this.vncPort);
    }
    if (this.cdpPort !== null) {
      allocatedCdpPorts.delete(this.cdpPort);
    }
  }
}
