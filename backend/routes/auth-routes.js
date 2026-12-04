import { Router } from 'express';
import {
  getAuthStatus,
  login,
  logout,
  registerUser,
  setupInitialAdmin
} from '../controllers/auth-controller.js';
import { attachOptionalAuth, requireAuth, requireCsrf } from '../middleware/auth-middleware.js';
import { authRateLimiter } from '../middleware/rate-limiter.js';

const router = Router();

router.get('/status', attachOptionalAuth, getAuthStatus);
router.post('/setup', authRateLimiter, setupInitialAdmin);
router.post('/register', authRateLimiter, registerUser);
router.post('/login', authRateLimiter, login);
router.post('/logout', requireAuth, requireCsrf, logout);

export default router;
