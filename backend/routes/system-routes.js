import { Router } from 'express';
import {
  deleteSavedDownload,
  downloadSavedFile,
  getSettings,
  getSystemOverview,
  listDownloads,
  updateSettings
} from '../controllers/system-controller.js';
import { requireAuth, requireCsrf } from '../middleware/auth-middleware.js';

const router = Router();

router.use(requireAuth, requireCsrf);

router.get('/system/overview', getSystemOverview);
router.get('/system/settings', getSettings);
router.patch('/system/settings', updateSettings);

router.get('/downloads', listDownloads);
router.get('/downloads/:id/file', downloadSavedFile);
router.delete('/downloads/:id', deleteSavedDownload);

export default router;
