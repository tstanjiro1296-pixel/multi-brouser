import crypto from 'node:crypto';

const EPHEMERAL_SESSION_SECRET = crypto.randomBytes(32).toString('hex');

export function getSessionSecret() {
  return process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16
    ? process.env.SESSION_SECRET.trim()
    : EPHEMERAL_SESSION_SECRET;
}

export const SECURITY_CONFIG = {
  sessionTtlMs: 24 * 60 * 60 * 1000, // 24 hours
  scryptKeyLen: 64,
  scryptCost: 16384,
  maxUploadBytes: (Number(process.env.MAX_UPLOAD_MB) || 250) * 1024 * 1024,
  maxUploadFilesPerRequest: 20,
  uploadRetentionMs: 60 * 60 * 1000, // 1 hour max retention for session uploads
  blockedDownloadExtensions: new Set([
    '.exe', '.bat', '.cmd', '.msi', '.scr', '.pif', '.vbs', '.vbe', '.ps1', '.com', '.dll', '.sh'
  ]),
  allowedProxyProtocols: new Set(['http:', 'https:', 'socks4:', 'socks5:']),
  rateLimit: {
    authWindowMs: 15 * 60 * 1000,
    authMaxRequests: 40,
    apiWindowMs: 60 * 1000,
    apiMaxRequests: 300
  },
  browserIdRegex: /^browser-[a-z0-9-]{3,40}$/,
  usernameRegex: /^[a-zA-Z0-9._@-]{3,48}$/
};
