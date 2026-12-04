import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import { UPLOADS_DIR } from '../../config/browser-config.js';
import { SECURITY_CONFIG } from '../../config/security-config.js';
import {
  applyBrowserUpload,
  backupBrowserProfile,
  clearBrowserStorage,
  createBrowser,
  createVncTicket,
  deleteBrowser,
  deleteBrowserUploads,
  detectBrowsers,
  duplicateBrowser,
  exportBrowserProfile,
  getBrowser,
  getBrowserStorage,
  importBrowser,
  importProfileIntoExistingBrowser,
  listBrowserUploads,
  listBrowsers,
  restartBrowser,
  restoreBrowserProfile,
  startBrowser,
  stopBrowser,
  updateBrowser,
  uploadFileToBrowser
} from '../controllers/browser-controller.js';
import { requireAuth, requireCsrf } from '../middleware/auth-middleware.js';

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const clean = path.basename(file.originalname || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 150);
    cb(null, `${crypto.randomUUID()}-${clean}`);
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: SECURITY_CONFIG.maxUploadBytes,
    files: SECURITY_CONFIG.maxUploadFilesPerRequest || 20
  }
});

const router = Router();

router.use(requireAuth, requireCsrf);

router.get('/detect', detectBrowsers);
router.post('/import', upload.single('archive'), importBrowser);

router.get('/', listBrowsers);
router.post('/', createBrowser);
router.get('/:id', getBrowser);
router.patch('/:id', updateBrowser);
router.delete('/:id', deleteBrowser);

router.post('/:id/start', startBrowser);
router.post('/:id/stop', stopBrowser);
router.post('/:id/restart', restartBrowser);
router.post('/:id/duplicate', duplicateBrowser);
router.post('/:id/vnc-ticket', createVncTicket);
router.post('/:id/import-profile', upload.single('archive'), importProfileIntoExistingBrowser);

router.get('/:id/storage', getBrowserStorage);
router.post('/:id/storage/clear', clearBrowserStorage);
router.post('/:id/backup', backupBrowserProfile);
router.get('/:id/export', exportBrowserProfile);
router.post('/:id/restore', upload.single('archive'), restoreBrowserProfile);
router.post('/:id/upload', upload.array('files', SECURITY_CONFIG.maxUploadFilesPerRequest || 20), uploadFileToBrowser);
router.get('/:id/uploads', listBrowserUploads);
router.post('/:id/uploads/apply', applyBrowserUpload);
router.delete('/:id/uploads', deleteBrowserUploads);

export default router;
