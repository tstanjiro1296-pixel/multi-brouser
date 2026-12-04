import crypto from 'node:crypto';
import db from '../../database/database.js';
import { getSessionSecret, SECURITY_CONFIG } from '../../config/security-config.js';

function scryptAsync(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password,
      salt,
      SECURITY_CONFIG.scryptKeyLen,
      { N: SECURITY_CONFIG.scryptCost, r: 8, p: 1 },
      (err, derivedKey) => {
        if (err) reject(err);
        else resolve(derivedKey);
      }
    );
  });
}

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt);
  return `scrypt:${salt}:${derived.toString('hex')}`;
}

export async function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexKey] = parts;
  const derived = await scryptAsync(password, salt);
  const expected = Buffer.from(hexKey, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function hashToken(rawToken) {
  return crypto.createHmac('sha256', getSessionSecret()).update(rawToken).digest('hex');
}

export function createSessionForUser(user) {
  db.deleteExpiredSessions();
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(rawToken);
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const expiresAt = new Date(Date.now() + SECURITY_CONFIG.sessionTtlMs).toISOString();

  db.createSession({
    id: crypto.randomUUID(),
    tokenHash,
    userId: user.id,
    csrfToken,
    expiresAt
  });

  db.updateUserLastLogin(user.id);

  return {
    token: rawToken,
    csrfToken,
    expiresAt,
    user: {
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role
    }
  };
}

export function verifySessionToken(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const tokenHash = hashToken(rawToken);
  const row = db.getSessionByTokenHash(tokenHash);
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.deleteSessionByTokenHash(tokenHash);
    return null;
  }
  return {
    session: {
      id: row.id,
      csrfToken: row.csrf_token,
      expiresAt: row.expires_at
    },
    user: {
      id: row.user_id,
      username: row.username,
      email: row.email,
      role: row.role
    }
  };
}

export function revokeSessionToken(rawToken) {
  if (!rawToken) return;
  db.deleteSessionByTokenHash(hashToken(rawToken));
}

export async function ensureEnvAdminBootstrap() {
  const envUser = process.env.ADMIN_USERNAME?.trim();
  const envPass = process.env.ADMIN_PASSWORD;
  if (!envUser || !envPass || db.countUsers() > 0) return;

  const passwordHash = await hashPassword(envPass);
  db.createUser({
    id: crypto.randomUUID(),
    username: envUser,
    email: `${envUser}@localhost`,
    passwordHash,
    role: 'admin'
  });
}
