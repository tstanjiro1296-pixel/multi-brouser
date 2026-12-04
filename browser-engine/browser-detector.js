import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';

function commandExists(cmd) {
  for (const dir of ['/usr/bin', '/bin', '/usr/local/bin']) {
    const candidate = `${dir}/${cmd}`;
    try {
      if (fs.existsSync(candidate)) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return true;
      }
    } catch {
      // Try next candidate
    }
  }
  try {
    const out = execFileSync('which', [cmd], { encoding: 'utf8', timeout: 2000 }).trim();
    return Boolean(out);
  } catch {
    return false;
  }
}

export function getDisplayCapabilities() {
  if (process.platform !== 'linux') {
    return {
      platform: process.platform,
      arch: process.arch,
      xvfb: false,
      x11vnc: false,
      openbox: false,
      desktopNovncSupported: false
    };
  }
  const xvfb = commandExists('Xvfb');
  const x11vnc = commandExists('x11vnc');
  const openbox = commandExists('openbox');
  return {
    platform: process.platform,
    arch: process.arch,
    xvfb,
    x11vnc,
    openbox,
    desktopNovncSupported: xvfb && x11vnc && openbox
  };
}

export function queryBrowserBinaryVersion(execPath) {
  if (!execPath || !fs.existsSync(execPath)) return null;
  if (process.platform !== 'win32') {
    try {
      const out = execFileSync(execPath, ['--version'], {
        encoding: 'utf8',
        timeout: 4000,
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
      if (out) return out;
    } catch {
      // Fallback for binaries where --version requires display or different flags
    }
  }
  return null;
}

export function validateExecutablePath(execPath) {
  const cleaned = String(execPath || '').trim();
  if (!cleaned) {
    throw new Error('Chromium executable path cannot be empty.');
  }
  const resolved = path.resolve(cleaned);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Executable not found at: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`Path is not a binary file: ${resolved}`);
  }
  if (process.platform !== 'win32') {
    try {
      fs.accessSync(resolved, fs.constants.X_OK);
    } catch {
      throw new Error(`File is not executable: ${resolved}`);
    }
  }
  const versionOutput = queryBrowserBinaryVersion(resolved);
  let version = 'Custom';
  if (versionOutput) {
    const match = /(\d+\.\d+\.\d+\.\d+|\d+\.\d+)/.exec(versionOutput);
    version = match ? match[1] : versionOutput;
  }
  return {
    executablePath: resolved,
    versionOutput: versionOutput || resolved,
    version
  };
}

export function getDefaultChromiumExecutable() {
  if (process.env.CHROMIUM_EXECUTABLE_PATH && fs.existsSync(process.env.CHROMIUM_EXECUTABLE_PATH)) {
    return process.env.CHROMIUM_EXECUTABLE_PATH;
  }
  try {
    const pwPath = chromium.executablePath();
    if (pwPath && fs.existsSync(pwPath)) return pwPath;
  } catch {
    // Ignore
  }
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(process.env.LOCALAPPDATA || '', 'Chromium', 'Application', 'chrome.exe'),
          path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
        ]
      : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/snap/bin/chromium'];

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return '';
}

export function detectInstalledBrowsers() {
  const found = [];
  const seenPaths = new Set();

  const addCandidate = (label, engine, candidatePath, source) => {
    if (!candidatePath) return;
    const resolved = path.resolve(candidatePath);
    if (seenPaths.has(resolved) || !fs.existsSync(resolved)) return;
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) return;
      seenPaths.add(resolved);
      const verStr = queryBrowserBinaryVersion(resolved);
      const verMatch = verStr ? /(\d+\.\d+\.\d+\.\d+|\d+\.\d+)/.exec(verStr) : null;
      found.push({
        name: label,
        engine,
        executablePath: resolved,
        version: verMatch ? verMatch[1] : 'Detected',
        rawVersion: verStr || `${engine} Binary`,
        source
      });
    } catch {
      // Skip inaccessible path
    }
  };

  if (process.env.CHROMIUM_EXECUTABLE_PATH) {
    addCandidate('Configured Chromium (ENV)', 'Chromium', process.env.CHROMIUM_EXECUTABLE_PATH, 'env');
  }

  try {
    const pwExe = chromium.executablePath();
    addCandidate('Playwright Managed Chromium', 'Chromium', pwExe, 'playwright');
  } catch {
    // Ignore if Playwright binary not downloaded
  }

  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const progFiles = process.env.PROGRAMFILES || 'C:\\Program Files';
    const progFiles86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';

    addCandidate('Google Chrome (Windows)', 'Chrome', path.join(progFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'), 'windows-system');
    addCandidate('Google Chrome x86 (Windows)', 'Chrome', path.join(progFiles86, 'Google', 'Chrome', 'Application', 'chrome.exe'), 'windows-system');
    addCandidate('Google Chrome User (Windows)', 'Chrome', path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'), 'windows-user');
    addCandidate('Chromium (Windows)', 'Chromium', path.join(localApp, 'Chromium', 'Application', 'chrome.exe'), 'windows-user');
    addCandidate('Microsoft Edge (Windows)', 'Edge', path.join(progFiles86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), 'windows-system');
  } else {
    addCandidate('System Chromium', 'Chromium', '/usr/bin/chromium', 'linux-system');
    addCandidate('Chromium Browser', 'Chromium', '/usr/bin/chromium-browser', 'linux-system');
    addCandidate('Google Chrome', 'Chrome', '/usr/bin/google-chrome', 'linux-system');
    addCandidate('Google Chrome Beta', 'Chrome', '/usr/bin/google-chrome-beta', 'linux-system');
    addCandidate('Snap Chromium', 'Chromium', '/snap/bin/chromium', 'linux-snap');
  }

  // Detect existing local user-data profile directories on host
  const home = os.homedir();
  const profileCandidates =
    process.platform === 'win32'
      ? [
          {
            name: 'Windows Google Chrome User Data',
            path: path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Google', 'Chrome', 'User Data')
          },
          {
            name: 'Windows Chromium User Data',
            path: path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Chromium', 'User Data')
          }
        ]
      : [
          { name: 'Linux Chromium Profile', path: path.join(home, '.config', 'chromium') },
          { name: 'Linux Google Chrome Profile', path: path.join(home, '.config', 'google-chrome') }
        ];

  const detectedProfiles = profileCandidates.filter((p) => {
    try {
      return fs.existsSync(p.path) && fs.statSync(p.path).isDirectory();
    } catch {
      return false;
    }
  });

  return {
    hostPlatform: process.platform,
    hostArch: process.arch,
    capabilities: getDisplayCapabilities(),
    browsers: found,
    detectedProfiles,
    windowsReferencePaths: [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      '%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe',
      '%LOCALAPPDATA%\\Chromium\\Application\\chrome.exe',
      '%LOCALAPPDATA%\\Google\\Chrome\\User Data'
    ]
  };
}
