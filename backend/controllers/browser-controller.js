import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import db from '../../database/database.js';
import { BACKUPS_DIR } from '../../config/browser-config.js';
import browserManager from '../../browser-engine/browser-manager.js';
import profileManager from '../../browser-engine/profile-manager.js';
import { detectInstalledBrowsers, validateExecutablePath } from '../../browser-engine/browser-detector.js';
import { issueVncTicket } from '../websocket/vnc-proxy.js';

export function detectBrowsers(req, res) {
  try {
    const report = detectInstalledBrowsers();
    return res.json(report);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

export function listBrowsers(req, res) {
  try {
    const browsers = browserManager.listBrowsersForUser(req.user);
    return res.json({ browsers });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}

export function getBrowser(req, res) {
  try {
    const browser = browserManager.getBrowserForUser(req.params.id, req.user);
    if (!browser) return res.status(404).json({ error: 'Browser instance not found.' });
    const session = browserManager.getSession(req.params.id);
    return res.json({
      browser,
      tabs: session ? session.getTabsSummary() : []
    });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}

export function createBrowser(req, res) {
  try {
    const browser = browserManager.createBrowser(req.user, req.body);
    return res.status(201).json({ browser });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}

export async function importBrowser(req, res) {
  let uploadedTempPath = req.file?.path || null;
  try {
    const name = String(req.body.name || '').trim();
    if (!name) {
      return res.status(400).json({ error: 'Browser name is required.' });
    }

    const executablePath = req.body.executable_path ? String(req.body.executable_path).trim() : '';
    if (executablePath) {
      validateExecutablePath(executablePath);
    }

    const importProfileDir = req.body.import_profile_dir ? String(req.body.import_profile_dir).trim() : '';
    const hasArchive = Boolean(uploadedTempPath);
    const sourceType = importProfileDir || hasArchive ? 'imported_profile' : 'imported_binary';

    const browser = browserManager.createBrowser(req.user, {
      ...req.body,
      name,
      executable_path: executablePath,
      source_type: sourceType,
      imported_from_path: importProfileDir || (req.file ? req.file.originalname : executablePath),
      import_status: 'imported'
    });

    if (uploadedTempPath) {
      profileManager.restoreFromZip(browser, uploadedTempPath);
      db.addAuditLog({
        userId: req.user.id,
        browserId: browser.id,
        action: 'browser.import_archive',
        details: `Imported profile archive ${req.file.originalname} into ${browser.id}`
      });
    }

    const refreshed = browserManager.getBrowserForUser(browser.id, req.user);
    return res.status(201).json({ browser: refreshed });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  } finally {
    if (uploadedTempPath && fs.existsSync(uploadedTempPath)) {
      fs.rmSync(uploadedTempPath, { force: true });
    }
  }
}

export async function importProfileIntoExistingBrowser(req, res) {
  let uploadedTempPath = req.file?.path || null;
  try {
    const browser = browserManager.getBrowserForUser(req.params.id, req.user);
    if (!browser) return res.status(404).json({ error: 'Browser instance not found.' });

    if (browserManager.getSession(browser.id)) {
      await browserManager.stopBrowser(browser.id, req.user);
    }

    const sourceDir = req.body?.import_profile_dir ? String(req.body.import_profile_dir).trim() : '';
    let storage;
    let importedFrom = '';

    if (uploadedTempPath) {
      storage = profileManager.restoreFromZip(browser, uploadedTempPath);
      importedFrom = req.file.originalname;
    } else if (sourceDir) {
      storage = profileManager.importFromDirectory(sourceDir, browser);
      importedFrom = sourceDir;
    } else {
      return res.status(400).json({ error: 'Provide an import_profile_dir path or upload a .zip profile archive.' });
    }

    db.updateBrowser(browser.id, {
      source_type: 'imported_profile',
      imported_from_path: importedFrom,
      import_status: 'imported'
    });
    db.addAuditLog({
      userId: req.user.id,
      browserId: browser.id,
      action: 'profile.import',
      details: `Copied imported profile from ${importedFrom} into ${browser.id}`
    });

    return res.json({
      browser: browserManager.getBrowserForUser(browser.id, req.user),
      storage
    });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  } finally {
    if (uploadedTempPath && fs.existsSync(uploadedTempPath)) {
      fs.rmSync(uploadedTempPath, { force: true });
    }
  }
}

export function createVncTicket(req, res) {
  try {
    const browser = browserManager.getBrowserForUser(req.params.id, req.user);
    if (!browser) return res.status(404).json({ error: 'Browser instance not found.' });
    const session = browserManager.getSession(browser.id);
    if (!session || session.mode !== 'desktop_novnc' || !session.vncPort) {
      return res.status(400).json({ error: 'Browser is not running in noVNC desktop mode.' });
    }
    const ticket = issueVncTicket(browser.id, req.user.id);
    return res.json({
      wsPath: `/vnc-ws/${browser.id}?ticket=${encodeURIComponent(ticket)}`,
      xDisplay: session.displayStr,
      executablePath: browser.executable_path,
      resolution: browser.resolution
    });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}

export async function startBrowser(req, res) {
  try {
    const browser = await browserManager.startBrowser(req.params.id, req.user);
    return res.json({ browser });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}

export async function stopBrowser(req, res) {
  try {
    const browser = await browserManager.stopBrowser(req.params.id, req.user);
    return res.json({ browser });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}

export async function restartBrowser(req, res) {
  try {
    const browser = await browserManager.restartBrowser(req.params.id, req.user);
    return res.json({ browser });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}

export async function duplicateBrowser(req, res) {
  try {
    const browser = await browserManager.duplicateBrowser(req.params.id, req.user, req.body?.name);
    return res.status(201).json({ browser });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}

export async function updateBrowser(req, res) {
  try {
    const browser = await browserManager.updateBrowser(req.params.id, req.user, req.body);
    return res.json({ browser });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}

export async function deleteBrowser(req, res) {
  try {
    const result = await browserManager.deleteBrowser(req.params.id, req.user);
    return res.json(result);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}

export async function getBrowserStorage(req, res) {
  try {
    const browser = browserManager.getBrowserForUser(req.params.id, req.user);
    if (!browser) return res.status(404).json({ error: 'Browser instance not found.' });
    const storage = profileManager.getStorageStats(browser.id);
    const backups = db.listBackupsForBrowser(browser.id);
    const session = browserManager.getSession(browser.id);
    const cookies = session ? await session.getCookies() : [];
    return res.json({
      storage,
      backups,
      cookiesCount: cookies.length,
      cookies: cookies.slice(0, 150)
    });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}

export async function clearBrowserStorage(req, res) {
  try {
    const browser = browserManager.getBrowserForUser(req.params.id, req.user);
    if (!browser) return res.status(404).json({ error: 'Browser instance not found.' });
    const target = String(req.body?.target || '').toLowerCase();
    const session = browserManager.getSession(browser.id);

    let storage;
    if (target === 'cache') {
      storage = profileManager.clearCache(browser.id);
    } else if (target === 'history') {
      storage = profileManager.clearHistory(browser.id);
    } else if (target === 'cookies') {
      if (session) await session.clearCookies();
      storage = profileManager.clearCookiesOnDisk(browser.id);
    } else {
      return res.status(400).json({ error: 'Target must be one of: cache, cookies, history.' });
    }

    db.addAuditLog({
      userId: req.user.id,
      browserId: browser.id,
      action: `storage.clear_${target}`,
      details: `Cleared ${target} for ${browser.name}`
    });

    return res.json({ storage });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}

export function backupBrowserProfile(req, res) {
  try {
    const browser = browserManager.getBrowserForUser(req.params.id, req.user);
    if (!browser) return res.status(404).json({ error: 'Browser instance not found.' });

    const zipInfo = profileManager.createBackupZip(browser.id);
    const record = db.createBackupRecord({
      id: crypto.randomUUID(),
      browserId: browser.id,
      ownerId: req.user.id,
      filename: zipInfo.filename,
      filePath: zipInfo.filePath,
      sizeBytes: zipInfo.sizeBytes
    });

    db.addAuditLog({
      userId: req.user.id,
      browserId: browser.id,
      action: 'profile.backup',
      details: `Created backup ${zipInfo.filename}`
    });

    return res.status(201).json({ backup: record });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}

export function exportBrowserProfile(req, res) {
  try {
    const browser = browserManager.getBrowserForUser(req.params.id, req.user);
    if (!browser) return res.status(404).json({ error: 'Browser instance not found.' });

    const zipInfo = profileManager.createBackupZip(browser.id);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${zipInfo.filename}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.sendFile(zipInfo.filePath, () => {
      fs.rmSync(zipInfo.filePath, { force: true });
    });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}

export async function restoreBrowserProfile(req, res) {
  let uploadedTempPath = req.file?.path || null;
  try {
    const browser = browserManager.getBrowserForUser(req.params.id, req.user);
    if (!browser) return res.status(404).json({ error: 'Browser instance not found.' });

    if (browserManager.getSession(browser.id)) {
      await browserManager.stopBrowser(browser.id, req.user);
    }

    let zipPath = uploadedTempPath;
    if (!zipPath && req.body?.backupId) {
      const backup = db.getBackupById(String(req.body.backupId));
      if (!backup || backup.browser_id !== browser.id) {
        return res.status(404).json({ error: 'Backup record not found for this browser.' });
      }
      const resolved = path.resolve(backup.file_path);
      if (!resolved.startsWith(BACKUPS_DIR + path.sep)) {
        return res.status(403).json({ error: 'Invalid backup archive path.' });
      }
      zipPath = resolved;
    }

    if (!zipPath) {
      return res.status(400).json({ error: 'Provide a backupId or upload a .zip profile archive.' });
    }

    const storage = profileManager.restoreFromZip(browser, zipPath);
    db.addAuditLog({
      userId: req.user.id,
      browserId: browser.id,
      action: 'profile.restore',
      details: `Restored profile for ${browser.name}`
    });

    return res.json({ storage });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  } finally {
    if (uploadedTempPath && fs.existsSync(uploadedTempPath)) {
      fs.rmSync(uploadedTempPath, { force: true });
    }
  }
}

export async function uploadFileToBrowser(req, res) {
  const tempFiles = Array.isArray(req.files) ? req.files : [];
  try {
    const browser = browserManager.getBrowserForUser(req.params.id, req.user);
    if (!browser) return res.status(404).json({ error: 'Browser instance not found.' });

    const session = browserManager.getSession(browser.id);
    if (!session) {
      return res.status(400).json({ error: 'Browser instance must be running to upload files.' });
    }
    if (tempFiles.length === 0) {
      return res.status(400).json({ error: 'No files uploaded.' });
    }

    profileManager.cleanupStaleUploads(browser.id);

    const stored = [];
    for (const file of tempFiles) {
      const record = profileManager.validateAndStoreUpload(
        browser.id,
        file.path,
        file.originalname,
        file.mimetype
      );
      stored.push(record);
    }

    const diskPaths = stored.map((s) => s.diskPath);
    const mode = String(req.body?.mode || 'auto').toLowerCase();
    const dropCoords = {
      ratioX: req.body?.ratioX !== undefined ? Number(req.body.ratioX) : undefined,
      ratioY: req.body?.ratioY !== undefined ? Number(req.body.ratioY) : undefined,
      desktopWidth: browser.screen_width,
      desktopHeight: browser.screen_height
    };

    let appliedMethod = 'staged';
    if (mode === 'filechooser' || (mode === 'auto' && session.pendingFileChooser)) {
      await session.satisfyFileChooser(diskPaths);
      appliedMethod = 'filechooser';
    } else if (mode === 'drop') {
      if (session.pendingFileChooser) {
        await session.satisfyFileChooser(diskPaths);
        appliedMethod = 'filechooser';
      } else {
        await session.injectDragDropFiles(diskPaths, dropCoords);
        appliedMethod = 'dragdrop';
      }
    }

    const publicFiles = stored.map(({ batchId, filename, originalName, extension, mimeType, sizeBytes, uploadedAt }) => ({
      batchId,
      filename,
      originalName,
      extension,
      mimeType,
      sizeBytes,
      uploadedAt
    }));
    const recentFiles = profileManager.listUploadedFiles(browser.id);
    const pendingFileChooser = session.getPendingFileChooserState?.() || { active: false, multiple: false };

    session.io?.to(session.getRoomName()).emit('viewer:uploads', {
      browserId: browser.id,
      recentFiles
    });

    db.addAuditLog({
      userId: req.user.id,
      browserId: browser.id,
      action: 'browser.upload',
      details: `Uploaded ${publicFiles.length} file(s) to ${browser.name} (${appliedMethod})`
    });

    return res.json({
      ok: true,
      count: publicFiles.length,
      appliedMethod,
      files: publicFiles,
      recentFiles,
      pendingFileChooser
    });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  } finally {
    for (const file of tempFiles) {
      if (file?.path && fs.existsSync(file.path)) {
        fs.rmSync(file.path, { force: true });
      }
    }
  }
}

export function listBrowserUploads(req, res) {
  try {
    const browser = browserManager.getBrowserForUser(req.params.id, req.user);
    if (!browser) return res.status(404).json({ error: 'Browser instance not found.' });
    const session = browserManager.getSession(browser.id);
    profileManager.cleanupStaleUploads(browser.id);
    return res.json({
      recentFiles: profileManager.listUploadedFiles(browser.id),
      pendingFileChooser: session?.getPendingFileChooserState?.() || { active: false, multiple: false }
    });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}

export async function applyBrowserUpload(req, res) {
  try {
    const browser = browserManager.getBrowserForUser(req.params.id, req.user);
    if (!browser) return res.status(404).json({ error: 'Browser instance not found.' });
    const session = browserManager.getSession(browser.id);
    if (!session) {
      return res.status(400).json({ error: 'Browser instance must be running.' });
    }

    const requested = Array.isArray(req.body?.files) ? req.body.files : [];
    if (requested.length === 0) {
      return res.status(400).json({ error: 'Select at least one uploaded file.' });
    }

    const diskPaths = requested.map((item) =>
      profileManager.resolveUploadedFilePath(browser.id, String(item.batchId || ''), String(item.filename || ''))
    );

    const mode = String(req.body?.mode || 'auto').toLowerCase();
    let appliedMethod = 'filechooser';
    if (mode === 'drop' && !session.pendingFileChooser) {
      await session.injectDragDropFiles(diskPaths, {
        ratioX: req.body?.ratioX !== undefined ? Number(req.body.ratioX) : 0.5,
        ratioY: req.body?.ratioY !== undefined ? Number(req.body.ratioY) : 0.5,
        desktopWidth: browser.screen_width,
        desktopHeight: browser.screen_height
      });
      appliedMethod = 'dragdrop';
    } else {
      await session.satisfyFileChooser(diskPaths);
      appliedMethod = 'filechooser';
    }

    return res.json({
      ok: true,
      count: diskPaths.length,
      appliedMethod,
      pendingFileChooser: session.getPendingFileChooserState?.() || { active: false, multiple: false }
    });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}

export function deleteBrowserUploads(req, res) {
  try {
    const browser = browserManager.getBrowserForUser(req.params.id, req.user);
    if (!browser) return res.status(404).json({ error: 'Browser instance not found.' });
    const batchId = req.query?.batchId ? String(req.query.batchId) : req.body?.batchId ? String(req.body.batchId) : '';
    const filename = req.query?.filename ? String(req.query.filename) : req.body?.filename ? String(req.body.filename) : '';

    if (batchId && filename) {
      profileManager.deleteUploadedFile(browser.id, batchId, filename);
    } else {
      profileManager.clearUploads(browser.id);
    }

    const recentFiles = profileManager.listUploadedFiles(browser.id);
    const session = browserManager.getSession(browser.id);
    session?.io?.to(session.getRoomName()).emit('viewer:uploads', {
      browserId: browser.id,
      recentFiles
    });

    return res.json({ ok: true, recentFiles });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
}
