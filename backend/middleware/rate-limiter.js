import rateLimit from 'express-rate-limit';
import { SECURITY_CONFIG } from '../../config/security-config.js';

export const authRateLimiter = rateLimit({
  windowMs: SECURITY_CONFIG.rateLimit.authWindowMs,
  max: SECURITY_CONFIG.rateLimit.authMaxRequests,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Please try again later.' }
});

export const apiRateLimiter = rateLimit({
  windowMs: SECURITY_CONFIG.rateLimit.apiWindowMs,
  max: SECURITY_CONFIG.rateLimit.apiMaxRequests,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Rate limit exceeded. Slow down API requests.' }
});
