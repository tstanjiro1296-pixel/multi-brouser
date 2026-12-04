import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

export const DATA_DIR = path.resolve(ROOT_DIR, process.env.DATA_DIR || './storage');
export const PROFILES_DIR = path.join(DATA_DIR, 'profiles');
export const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
export const DOWNLOADS_DIR = path.join(DATA_DIR, 'downloads');
export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');

export const DEFAULT_BROWSER_CONFIG = {
  engine: 'Chromium',
  resolution: '1920x1080',
  screenWidth: 1920,
  screenHeight: 1080,
  deviceScaleFactor: 1,
  language: 'en-US',
  locale: 'en-US',
  timezone: 'UTC',
  userAgent: '',
  javascriptEnabled: true,
  cookiesEnabled: true,
  proxyMode: 'direct',
  proxyServer: '',
  proxyUsername: '',
  proxyPassword: '',
  homeUrl: 'https://www.google.com',
  displayMode: 'desktop_novnc',
  sourceType: 'managed',
  importStatus: 'native',
  maxRamMb: Number(process.env.DEFAULT_MAX_RAM_MB) || 2048,
  maxCpuPercent: Number(process.env.DEFAULT_MAX_CPU_PERCENT) || 80
};

export const RESOURCE_DEFAULTS = {
  maxBrowsers: Number(process.env.DEFAULT_MAX_BROWSERS) || 6,
  maxRamPerBrowserMb: Number(process.env.DEFAULT_MAX_RAM_MB) || 2048,
  maxCpuPerContainerPercent: Number(process.env.DEFAULT_MAX_CPU_PERCENT) || 80,
  idleTimeoutMinutes: Number(process.env.DEFAULT_IDLE_TIMEOUT_MIN) || 60,
  defaultHomeUrl: 'https://www.google.com',
  screencastQuality: 78,
  screencastMaxFps: 15
};

export const PRESET_RESOLUTIONS = [
  '1920x1080',
  '1600x900',
  '1440x900',
  '1366x768',
  '1280x720',
  '1024x768'
];

export const PRESET_LOCALES = [
  'en-US',
  'en-GB',
  'en-IN',
  'de-DE',
  'fr-FR',
  'ja-JP',
  'es-ES',
  'pt-BR',
  'zh-CN'
];

export const PRESET_TIMEZONES = [
  'UTC',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Asia/Kolkata',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Australia/Sydney'
];
