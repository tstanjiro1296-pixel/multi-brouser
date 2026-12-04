import fs from 'node:fs';
import { chromium } from 'playwright';
import { SECURITY_CONFIG } from '../config/security-config.js';

export function validateProxyConfig(browser) {
  if (browser.proxy_mode !== 'custom' || !browser.proxy_server) {
    return undefined;
  }
  let parsed;
  try {
    parsed = new URL(browser.proxy_server.trim());
  } catch {
    throw new Error('Invalid proxy server URL. Example: http://proxy.host:8080');
  }
  if (!SECURITY_CONFIG.allowedProxyProtocols.has(parsed.protocol)) {
    throw new Error('Unsupported proxy protocol. Allowed: http, https, socks4, socks5.');
  }
  const proxy = { server: browser.proxy_server.trim() };
  if (browser.proxy_username) proxy.username = browser.proxy_username;
  if (browser.proxy_password) proxy.password = browser.proxy_password;
  return proxy;
}

/**
 * Finds all Linux OS process IDs belonging to a specific Chromium --user-data-dir.
 * Ensures per-instance CPU and RAM telemetry measures the true Chromium process tree.
 */
export function findChromiumPidsForProfile(profileDir) {
  const pids = new Set();
  if (process.platform !== 'linux' || !fs.existsSync('/proc')) {
    return [];
  }

  const marker = `--user-data-dir=${profileDir}`;
  const entries = fs.readdirSync('/proc', { withFileTypes: true });
  const procTable = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
      const statRaw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = statRaw.lastIndexOf(')');
      const afterComm = statRaw.slice(rparen + 2).split(' ');
      const ppid = Number(afterComm[1]);
      procTable.push({ pid, ppid, cmdline });
      if (cmdline.includes(marker)) {
        pids.add(pid);
      }
    } catch {
      // Process may have exited concurrently
    }
  }

  // Expand to direct and indirect child processes (renderer, gpu, network, utility)
  let added = true;
  while (added) {
    added = false;
    for (const proc of procTable) {
      if (!pids.has(proc.pid) && pids.has(proc.ppid)) {
        pids.add(proc.pid);
        added = true;
      }
    }
  }

  return Array.from(pids);
}

export async function launchIsolatedChromium(browser, paths) {
  const headless = process.env.CHROMIUM_HEADLESS !== 'false';
  const width = Math.max(640, Math.min(3840, Number(browser.screen_width) || 1920));
  const height = Math.max(480, Math.min(2160, Number(browser.screen_height) || 1080));
  const scale = Math.max(0.5, Math.min(3, Number(browser.device_scale_factor) || 1));

  const args = [
    `--disk-cache-dir=${paths.cache}`,
    '--disable-dev-shm-usage',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--no-first-run',
    '--no-default-browser-check',
    `--lang=${browser.language || 'en-US'}`
  ];

  // Docker runs as non-root `ghost` user; enable --no-sandbox when running as root
  // or in managed cloud containers (e.g., Render) where user namespaces are restricted.
  if (process.env.CHROMIUM_NO_SANDBOX === 'true' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
    args.push('--no-sandbox', '--disable-setuid-sandbox');
  }

  const proxy = validateProxyConfig(browser);

  const launchOptions = {
    headless,
    executablePath:
      (browser.executable_path && fs.existsSync(browser.executable_path) ? browser.executable_path : null) ||
      process.env.CHROMIUM_EXECUTABLE_PATH ||
      undefined,
    viewport: { width, height },
    deviceScaleFactor: scale,
    locale: browser.locale || 'en-US',
    timezoneId: browser.timezone || 'UTC',
    javaScriptEnabled: Boolean(browser.javascript_enabled),
    acceptDownloads: true,
    downloadsPath: paths.downloads,
    ignoreHTTPSErrors: false,
    args
  };

  if (browser.user_agent && browser.user_agent.trim()) {
    launchOptions.userAgent = browser.user_agent.trim();
  }
  if (browser.language && browser.language.trim()) {
    launchOptions.extraHTTPHeaders = {
      'Accept-Language': `${browser.language.trim()},en;q=0.8`
    };
  }
  if (proxy) {
    launchOptions.proxy = proxy;
  }

  const context = await chromium.launchPersistentContext(paths.profile, launchOptions);

  // Enforce cookie-disabled mode if configured for this browser profile
  if (!browser.cookies_enabled) {
    await context.clearCookies();
    await context.route('**/*', async (route) => {
      const headers = { ...route.request().headers() };
      delete headers.cookie;
      await route.continue({ headers });
    });
  }

  const pids = findChromiumPidsForProfile(paths.profile);
  const mainPid = pids[0] || null;
  const chromiumVersion = context.browser()?.version() || browser.chromium_version || '159';

  return {
    context,
    mainPid,
    chromiumVersion
  };
}
