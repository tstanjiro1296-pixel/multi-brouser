import { revokeSessionToken, verifySessionToken } from '../services/auth-service.js';

export function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  return header.slice(7).trim();
}

export function requireAuth(req, res, next) {
  const token = extractBearerToken(req);
  const verified = verifySessionToken(token);
  if (!verified) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  req.authToken = token;
  req.session = verified.session;
  req.user = verified.user;
  return next();
}

export function requireCsrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return next();
  }
  const csrfHeader = req.headers['x-csrf-token'];
  if (!req.session || !csrfHeader || csrfHeader !== req.session.csrfToken) {
    return res.status(403).json({ error: 'Invalid or missing CSRF token.' });
  }
  return next();
}

export function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Administrator privileges required.' });
  }
  return next();
}

export function attachOptionalAuth(req, _res, next) {
  const token = extractBearerToken(req);
  if (token) {
    const verified = verifySessionToken(token);
    if (verified) {
      req.authToken = token;
      req.session = verified.session;
      req.user = verified.user;
    } else {
      revokeSessionToken(token);
    }
  }
  return next();
}
