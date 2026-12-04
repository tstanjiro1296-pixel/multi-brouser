import crypto from 'node:crypto';
import db from '../../database/database.js';
import { SECURITY_CONFIG } from '../../config/security-config.js';
import browserManager from '../../browser-engine/browser-manager.js';
import {
  createSessionForUser,
  hashPassword,
  revokeSessionToken,
  verifyPassword
} from '../services/auth-service.js';

function seedStarterBrowsersForUser(user) {
  if (db.listBrowsersForUser(user).length > 0) return;

  const starters = [
    {
      name: 'Work Browser',
      resolution: '1920x1080',
      locale: 'en-US',
      language: 'en-US',
      timezone: 'Asia/Kolkata',
      home_url: 'https://example.com'
    },
    {
      name: 'Personal Browser',
      resolution: '1366x768',
      locale: 'en-GB',
      language: 'en-GB',
      timezone: 'Europe/London',
      home_url: 'https://wikipedia.org'
    },
    {
      name: 'Testing Browser',
      resolution: '1280x720',
      locale: 'en-IN',
      language: 'en-IN',
      timezone: 'Asia/Kolkata',
      home_url: 'https://httpbin.org/headers'
    }
  ];

  for (const cfg of starters) {
    try {
      browserManager.createBrowser(user, cfg);
    } catch {
      // Non-fatal if already initialized
    }
  }
}

export function getAuthStatus(req, res) {
  const needsSetup = db.countUsers() === 0;
  return res.json({
    needsSetup,
    authenticated: Boolean(req.user),
    user: req.user || null,
    csrfToken: req.session?.csrfToken || null
  });
}

export async function setupInitialAdmin(req, res) {
  try {
    if (db.countUsers() > 0) {
      return res.status(409).json({ error: 'Initial administrator account already exists.' });
    }

    const username = String(req.body.username || '').trim();
    const email = String(req.body.email || '').trim();
    const password = String(req.body.password || '');

    if (!SECURITY_CONFIG.usernameRegex.test(username)) {
      return res.status(400).json({ error: 'Username must be 3–48 alphanumeric/dot/underscore characters.' });
    }
    if (!email || !email.includes('@')) {
      return res.status(400).json({ error: 'Valid email address is required.' });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    }

    const passwordHash = await hashPassword(password);
    const user = db.createUser({
      id: crypto.randomUUID(),
      username,
      email,
      passwordHash,
      role: 'admin'
    });

    seedStarterBrowsersForUser(user);
    db.addAuditLog({ userId: user.id, action: 'auth.setup', details: `Initial admin created: ${username}` });

    const session = createSessionForUser(user);
    return res.status(201).json(session);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
}

export async function registerUser(req, res) {
  try {
    if (db.countUsers() === 0) {
      return setupInitialAdmin(req, res);
    }

    const username = String(req.body.username || '').trim();
    const email = String(req.body.email || '').trim();
    const password = String(req.body.password || '');

    if (!SECURITY_CONFIG.usernameRegex.test(username)) {
      return res.status(400).json({ error: 'Username must be 3–48 valid characters.' });
    }
    if (!email || !email.includes('@')) {
      return res.status(400).json({ error: 'Valid email address is required.' });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    }

    if (db.getUserByUsernameOrEmail(username) || db.getUserByUsernameOrEmail(email)) {
      return res.status(409).json({ error: 'Username or email is already registered.' });
    }

    const passwordHash = await hashPassword(password);
    const user = db.createUser({
      id: crypto.randomUUID(),
      username,
      email,
      passwordHash,
      role: 'operator'
    });

    db.addAuditLog({ userId: user.id, action: 'auth.register', details: `Registered operator: ${username}` });
    const session = createSessionForUser(user);
    return res.status(201).json(session);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
}

export async function login(req, res) {
  try {
    const identifier = String(req.body.identifier || req.body.username || '').trim();
    const password = String(req.body.password || '');

    if (!identifier || !password) {
      return res.status(400).json({ error: 'Username/email and password are required.' });
    }

    const user = db.getUserByUsernameOrEmail(identifier);
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    seedStarterBrowsersForUser(user);
    db.addAuditLog({ userId: user.id, action: 'auth.login', details: `User signed in: ${user.username}` });
    const session = createSessionForUser(user);
    return res.json(session);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

export function logout(req, res) {
  if (req.authToken) {
    revokeSessionToken(req.authToken);
    db.addAuditLog({ userId: req.user?.id, action: 'auth.logout', details: 'Session ended' });
  }
  return res.json({ ok: true });
}
