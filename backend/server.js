import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import { Server as SocketIOServer } from 'socket.io';

import { ROOT_DIR } from '../config/browser-config.js';
import db from '../database/database.js';
import profileManager from '../browser-engine/profile-manager.js';
import browserManager from '../browser-engine/browser-manager.js';
import resourceMonitor from '../browser-engine/resource-monitor.js';
import { ensureEnvAdminBootstrap } from './services/auth-service.js';
import { apiRateLimiter } from './middleware/rate-limiter.js';
import authRoutes from './routes/auth-routes.js';
import browserRoutes from './routes/browser-routes.js';
import systemRoutes from './routes/system-routes.js';
import { registerSocketHandlers } from './websocket/socket-handler.js';
import { setupVncWebSocketProxy } from './websocket/vnc-proxy.js';

dotenv.config({ path: path.join(ROOT_DIR, '.env') });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(__dirname, '../frontend');
const NOVNC_DIR = path.resolve(__dirname, '../node_modules/@novnc/novnc');

async function bootstrap() {
  profileManager.ensureBaseDirs();
  db.init();
  await ensureEnvAdminBootstrap();

  const app = express();
  app.set('trust proxy', 1);

  // Security headers compatible with embedded preview and standalone deployment
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });

  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: false, limit: '2mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'ghost-multibrowser-cloud' });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api', apiRateLimiter);
  app.use('/api/browsers', browserRoutes);
  app.use('/api', systemRoutes);

  app.use('/vendor/novnc', express.static(NOVNC_DIR));
  app.use(express.static(FRONTEND_DIR));

  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/socket.io/') || req.path.startsWith('/vnc-ws/')) {
      return next();
    }
    return res.sendFile(path.join(FRONTEND_DIR, 'index.html'));
  });

  // Central error handler (including multer upload size errors)
  app.use((err, _req, res, _next) => {
    const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
    const maxMb = Math.round((Number(process.env.MAX_UPLOAD_MB) || 250));
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? `Uploaded file exceeds the maximum allowed size (${maxMb} MB).`
        : err.message || 'Internal server error';
    res.status(status).json({ error: message });
  });

  const server = http.createServer(app);
  const io = new SocketIOServer(server, {
    destroyUpgrade: false,
    cors: {
      origin: (origin, cb) => cb(null, true),
      credentials: false
    },
    maxHttpBufferSize: 10 * 1024 * 1024
  });

  browserManager.attachIO(io);
  registerSocketHandlers(io);
  setupVncWebSocketProxy(server);
  resourceMonitor.start(browserManager, io, 2500);

  const PORT = Number(process.env.PORT) || 3000;
  const HOST = process.env.HOST || '0.0.0.0';

  server.listen(PORT, HOST, () => {
    console.log(`Ghost MultiBrowser Cloud running at http://${HOST}:${PORT}`);
  });

  const shutdown = async (signal) => {
    console.log(`Received ${signal}, shutting down browser sessions...`);
    resourceMonitor.stop();
    await browserManager.stopAllOnShutdown();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
