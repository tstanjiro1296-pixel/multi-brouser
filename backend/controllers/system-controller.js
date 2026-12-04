import fs from 'node:fs';
import path from 'node:path';
import db from '../../database/database.js';
import {
  PRESET_LOCALES,
  PRESET_RESOLUTIONS,
  PRESET_TIMEZONES,
  PROFILES_DIR
} from '../../config/browser-config.js';
import resourceMonitor from '../../browser-engine/resource-monitor.js';
import browserManager from '../../browser-engine/browser-manager.js';

export function getSystemOverview(req, res) {
  const browsers = browserManager.listBrowsersForUser(req.user);
  const running = browsers.filter((b) => b.status === 'running' || b.status === 'starting').length;
  const stopped = browsers.length - running;
  const totalStorageBytes = browsers.reduce((acc, b) => acc + (b.storage?.totalBytes || 0), 0);

  return res.json({
    summary: {
      totalBrowsers: browsers.length,
      runningBrowsers: running,
      stoppedBrowsers: stopped,
      totalStorageBytes
    },
    host: resourceMonitor.hostMetrics,
    settings: db.getSettings(),
    presets: {
      resolutions: PRESET_RESOLUTIONS,
      locales: PRESET_LOCALES,
      timezones: PRESET_TIMEZONES
    },
    auditLogs: db.listAuditLogs(40)
  });
}

export function getSettings(req, res) {
  return res.json({ settings: db.getSettings() });
}

export function updateSettings(req, res) {
  try {
    const patch = {};
    if (req.body.maxBrowsers !== undefined) {
      patch.maxBrowsers = Math.max(1, Math.min(50, Number(req.body.maxBrowsers) || 6));
    }
    if (req.body.maxRamPerBrowserMb !== undefined) {
      patch.maxRamPerBrowserMb = Math.max(256, Math.min(8192, Number(req.body.maxRamPerBrowserMb) || 1024));
    }
    if (req.body.maxCpuPerContainerPercent !== undefined) {
      patch.maxCpuPerContainerPercent = Math.max(10, Math.min(100, Number(req.body.maxCpuPerContainerPercent) || 80));
    }
    if (req.body.idleTimeoutMinutes !== undefined) {
      patch.idleTimeoutMinutes = Math.max(5, Math.min(1440, Number(req.body.idleTimeoutMinutes) || 60));
    }
    if (req.body.defaultHomeUrl !== undefined) {
      const parsed = new URL(String(req.body.defaultHomeUrl).trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Default Home URL must start with http:// or https://');
      }
      patch.defaultHomeUrl = parsed.toString();
    }
    if (req.body.screencastQuality !== undefined) {
      patch.screencastQuality = Math.max(30, Math.min(95, Number(req.body.screencastQuality) || 78));
    }

    const updated = db.updateSettings(patch);
    db.addAuditLog({
      userId: req.user.id,
      action: 'system.settings_update',
      details: 'Updated platform resource and runtime limits'
    });
    return res.json({ settings: updated });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
}

export function listDownloads(req, res) {
  const browserId = req.query.browserId ? String(req.query.browserId) : null;
  const downloads = db.listDownloadsForUser(req.user, browserId);
  return res.json({ downloads });
}

export function downloadSavedFile(req, res) {
  const record = db.getDownloadById(req.params.id);
  if (!record) return res.status(404).json({ error: 'Download record not found.' });
  if (req.user.role !== 'admin' && record.owner_id !== req.user.id) {
    return res.status(403).json({ error: 'Access denied.' });
  }

  const resolved = path.resolve(record.saved_path);
  const baseWithSep = PROFILES_DIR.endsWith(path.sep) ? PROFILES_DIR : PROFILES_DIR + path.sep;
  if (!resolved.startsWith(baseWithSep) || !fs.existsSync(resolved)) {
    return res.status(404).json({ error: 'File no longer exists on disk.' });
  }

  res.setHeader('Content-Disposition', `attachment; filename="${record.filename.replace(/"/g, '')}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.sendFile(resolved);
}

export function deleteSavedDownload(req, res) {
  const record = db.getDownloadById(req.params.id);
  if (!record) return res.status(404).json({ error: 'Download record not found.' });
  if (req.user.role !== 'admin' && record.owner_id !== req.user.id) {
    return res.status(403).json({ error: 'Access denied.' });
  }

  const resolved = path.resolve(record.saved_path);
  const baseWithSep = PROFILES_DIR.endsWith(path.sep) ? PROFILES_DIR : PROFILES_DIR + path.sep;
  if (resolved.startsWith(baseWithSep) && fs.existsSync(resolved)) {
    fs.rmSync(resolved, { force: true });
  }
  db.deleteDownloadRecord(record.id);
  return res.json({ deleted: true });
}
