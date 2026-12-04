import RFB from '/vendor/novnc/core/rfb.js';
import { apiRequest, apiUploadWithProgress, escapeHtml, formatBytes } from './api.js';

export class BrowserViewer {
  constructor({ onToast, onBrowserStopped }) {
    this.onToast = onToast;
    this.onBrowserStopped = onBrowserStopped;
    this.socket = null;
    this.currentBrowser = null;
    this.activeMode = 'desktop_novnc';

    // noVNC RFB state
    this.rfb = null;
    this.fitToScreen = true;

    // Upload & file chooser state
    this.recentUploads = [];
    this.uploadStatuses = new Map();
    this.pendingFileChooser = { active: false, multiple: false, pageUrl: '' };
    this.cancelActiveUpload = null;
    this.dragDepth = 0;

    // CDP fallback state
    this.tabs = [];
    this.activeTabId = null;
    this.zoom = 1;
    this.lastMoveSent = 0;

    this.overlay = document.getElementById('browser-viewer-overlay');
    this.desktopBar = document.getElementById('viewer-desktop-bar');
    this.cdpChrome = document.getElementById('viewer-cdp-chrome');
    this.novncStage = document.getElementById('viewer-novnc-stage');
    this.novncScreen = document.getElementById('novnc-screen');
    this.novncWaiting = document.getElementById('novnc-waiting-overlay');
    this.desktopNameEl = document.getElementById('desktop-instance-name');
    this.desktopStatusEl = document.getElementById('desktop-conn-status');
    this.desktopFitBtn = document.getElementById('desktop-fit-btn');

    this.canvasStage = document.getElementById('viewer-canvas-stage');
    this.canvas = document.getElementById('viewer-canvas');
    this.ctx = this.canvas.getContext('2d');
    this.waitingOverlay = document.getElementById('viewer-waiting-overlay');
    this.tabsListEl = document.getElementById('viewer-tabs-list');
    this.nameEl = document.getElementById('viewer-instance-name');
    this.statusEl = document.getElementById('viewer-conn-status');
    this.urlForm = document.getElementById('viewer-url-form');
    this.urlInput = document.getElementById('viewer-url-input');
    this.zoomLabel = document.getElementById('viewer-zoom-label');
    this.noticeBar = document.getElementById('viewer-notice-bar');
    this.fileInput = document.getElementById('viewer-file-input');

    // File transfer UI elements
    this.stageContainer = document.getElementById('viewer-stage-container');
    this.dropOverlay = document.getElementById('viewer-drop-overlay');
    this.fcBanner = document.getElementById('viewer-filechooser-banner');
    this.fcBannerText = document.getElementById('fc-banner-text');
    this.uploadDrawer = document.getElementById('viewer-upload-drawer');
    this.drawerBrowserLabel = document.getElementById('drawer-browser-label');
    this.progressCard = document.getElementById('upload-progress-card');
    this.progressLabel = document.getElementById('upload-progress-label');
    this.progressPct = document.getElementById('upload-progress-pct');
    this.progressBar = document.getElementById('upload-progress-bar');
    this.progressBytes = document.getElementById('upload-progress-bytes');
    this.uploadStatusAlert = document.getElementById('upload-status-alert');
    this.recentUploadsList = document.getElementById('recent-uploads-list');
    this.desktopFilesCount = document.getElementById('desktop-files-count');
    this.viewerFilesCount = document.getElementById('viewer-files-count');

    this.#bindControls();
  }

  attachSocket(socket) {
    this.socket = socket;

    this.socket.on('connect', () => {
      if (this.currentBrowser && this.activeMode === 'desktop_novnc') {
        this.socket.emit('viewer:observe', { browserId: this.currentBrowser.id }, (ack) => {
          if (ack?.ok && ack.pendingFileChooser) {
            this.pendingFileChooser = ack.pendingFileChooser;
            this.#renderFileChooserBanner();
          }
        });
      }
    });

    this.socket.on('viewer:frame', ({ browserId, data, metadata }) => {
      if (!this.currentBrowser || this.currentBrowser.id !== browserId || this.activeMode !== 'cdp_stream') return;
      const img = new Image();
      img.onload = () => {
        if (this.canvas.width !== img.naturalWidth || this.canvas.height !== img.naturalHeight) {
          this.canvas.width = img.naturalWidth || metadata?.deviceWidth || 1280;
          this.canvas.height = img.naturalHeight || metadata?.deviceHeight || 720;
        }
        this.ctx.drawImage(img, 0, 0);
        this.waitingOverlay.classList.add('hidden');
        this.statusEl.textContent = `Connected · ${this.canvas.width}×${this.canvas.height}`;
      };
      img.src = `data:image/jpeg;base64,${data}`;
    });

    this.socket.on('viewer:tabs', ({ browserId, tabs, activeTabId }) => {
      if (!this.currentBrowser || this.currentBrowser.id !== browserId || this.activeMode !== 'cdp_stream') return;
      this.tabs = tabs || [];
      this.activeTabId = activeTabId;
      this.#renderTabs();
    });

    this.socket.on('viewer:filechooser', ({ browserId, multiple, pageUrl }) => {
      if (!this.currentBrowser || this.currentBrowser.id !== browserId) return;
      this.pendingFileChooser = { active: true, multiple: Boolean(multiple), pageUrl: pageUrl || '' };
      this.fileInput.multiple = Boolean(multiple);
      this.#renderFileChooserBanner();
      this.showNotice(
        `Remote website requested ${multiple ? 'file(s)' : 'a file'} for upload. Select file(s) to complete the upload.`
      );
      try {
        this.fileInput.click();
      } catch {
        // Fallback banner remains visible if popup/gesture policy blocks automatic picker
      }
    });

    this.socket.on('viewer:filechooser:resolved', ({ browserId }) => {
      if (!this.currentBrowser || this.currentBrowser.id !== browserId) return;
      this.pendingFileChooser = { active: false, multiple: false, pageUrl: '' };
      this.#renderFileChooserBanner();
    });

    this.socket.on('viewer:uploads', ({ browserId, recentFiles }) => {
      if (!this.currentBrowser || this.currentBrowser.id !== browserId) return;
      this.recentUploads = recentFiles || [];
      this.#renderRecentUploads();
    });

    this.socket.on('viewer:notice', ({ browserId, message }) => {
      if (!this.currentBrowser || this.currentBrowser.id !== browserId) return;
      this.showNotice(message);
    });
  }

  async open(browser) {
    this.currentBrowser = browser;
    this.activeMode = browser.display_mode === 'cdp_stream' ? 'cdp_stream' : 'desktop_novnc';
    this.recentUploads = [];
    this.uploadStatuses.clear();
    this.pendingFileChooser = { active: false, multiple: false, pageUrl: '' };
    this.dragDepth = 0;

    this.overlay.classList.remove('hidden');
    this.noticeBar.classList.add('hidden');
    this.dropOverlay.classList.add('hidden');
    this.progressCard.classList.add('hidden');
    this.uploadStatusAlert.classList.add('hidden');
    this.drawerBrowserLabel.textContent = `${browser.name} (${browser.id})`;
    this.#renderFileChooserBanner();
    this.#renderRecentUploads();

    if (this.activeMode === 'desktop_novnc') {
      await this.#openNoVncDesktop(browser);
    } else {
      this.#openCdpFallback(browser);
    }

    this.#refreshUploadsState(browser.id);
  }

  async #refreshUploadsState(browserId) {
    try {
      const data = await apiRequest(`/api/browsers/${browserId}/uploads`);
      if (!this.currentBrowser || this.currentBrowser.id !== browserId) return;
      this.recentUploads = data.recentFiles || [];
      if (data.pendingFileChooser) {
        this.pendingFileChooser = data.pendingFileChooser;
        this.#renderFileChooserBanner();
      }
      this.#renderRecentUploads();
    } catch {
      // Ignore transient state fetch error
    }
  }

  async #openNoVncDesktop(browser) {
    this.cdpChrome.classList.add('hidden');
    this.canvasStage.classList.add('hidden');
    this.desktopBar.classList.remove('hidden');
    this.novncStage.classList.remove('hidden');
    this.novncWaiting.classList.remove('hidden');

    this.desktopNameEl.textContent = `${browser.name} (${browser.id})`;
    this.desktopStatusEl.textContent = 'Authenticating noVNC stream...';

    if (this.socket && this.socket.connected) {
      this.socket.emit('viewer:observe', { browserId: browser.id }, (ack) => {
        if (ack?.ok && ack.pendingFileChooser) {
          this.pendingFileChooser = ack.pendingFileChooser;
          this.#renderFileChooserBanner();
        }
      });
    }

    try {
      const ticketRes = await apiRequest(`/api/browsers/${browser.id}/vnc-ticket`, { method: 'POST' });
      if (!this.currentBrowser || this.currentBrowser.id !== browser.id) return;

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${proto}//${window.location.host}${ticketRes.wsPath}`;

      if (this.rfb) {
        try {
          this.rfb.disconnect();
        } catch {
          // Ignore
        }
        this.rfb = null;
      }
      this.novncScreen.innerHTML = '';

      const rfb = new RFB(this.novncScreen, wsUrl, {
        wsProtocols: ['binary']
      });
      rfb.scaleViewport = this.fitToScreen;
      rfb.resizeSession = false;
      rfb.clipViewport = false;
      rfb.showDotCursor = true;
      rfb.qualityLevel = 7;
      rfb.compressionLevel = 2;

      rfb.addEventListener('connect', () => {
        this.novncWaiting.classList.add('hidden');
        this.desktopStatusEl.textContent = `noVNC Connected · Display ${ticketRes.xDisplay || ':100'} · ${
          ticketRes.resolution || browser.resolution
        }`;
        rfb.focus();
      });

      rfb.addEventListener('disconnect', (e) => {
        if (this.currentBrowser && this.currentBrowser.id === browser.id) {
          if (e.detail?.clean) {
            this.desktopStatusEl.textContent = 'Disconnected from X11 desktop';
          } else {
            this.desktopStatusEl.textContent = 'Connection interrupted';
            this.showNotice('VNC desktop stream disconnected unexpectedly. Verify the browser is still running and reopen.');
            this.onBrowserStopped?.(browser.id);
          }
        }
      });

      rfb.addEventListener('clipboard', (e) => {
        if (e.detail?.text && navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(e.detail.text).catch(() => {});
        }
      });

      this.rfb = rfb;
    } catch (err) {
      this.onToast(err.message, 'error');
      this.close();
    }
  }

  #openCdpFallback(browser) {
    if (!this.socket || !this.socket.connected) {
      this.onToast('WebSocket connection is not active yet.', 'error');
      this.close();
      return;
    }

    this.desktopBar.classList.add('hidden');
    this.novncStage.classList.add('hidden');
    this.cdpChrome.classList.remove('hidden');
    this.canvasStage.classList.remove('hidden');

    this.tabs = [];
    this.zoom = 1;
    this.zoomLabel.textContent = '100%';
    this.nameEl.textContent = `${browser.name} (${browser.id})`;
    this.statusEl.textContent = 'Connecting...';
    this.waitingOverlay.classList.remove('hidden');

    this.canvas.width = browser.screen_width || 1280;
    this.canvas.height = browser.screen_height || 720;
    this.ctx.fillStyle = '#0f172a';
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);

    this.socket.emit('viewer:join', { browserId: browser.id }, (ack) => {
      if (!ack?.ok) {
        this.onToast(ack?.error || 'Failed to join browser stream.', 'error');
        this.close();
        return;
      }
      this.tabs = ack.tabs || [];
      this.activeTabId = ack.activeTabId;
      if (ack.pendingFileChooser) {
        this.pendingFileChooser = ack.pendingFileChooser;
        this.#renderFileChooserBanner();
      }
      this.#renderTabs();
      this.canvas.focus();
    });
  }

  close() {
    this.cancelActiveUpload?.();
    this.cancelActiveUpload = null;

    if (this.rfb) {
      try {
        this.rfb.disconnect();
      } catch {
        // Ignore
      }
      this.rfb = null;
    }
    this.novncScreen.innerHTML = '';

    if (this.currentBrowser && this.socket) {
      if (this.activeMode === 'cdp_stream') {
        this.socket.emit('viewer:leave', { browserId: this.currentBrowser.id });
      } else {
        this.socket.emit('viewer:unobserve', { browserId: this.currentBrowser.id });
      }
    }
    this.currentBrowser = null;
    this.recentUploads = [];
    this.pendingFileChooser = { active: false, multiple: false, pageUrl: '' };
    this.overlay.classList.add('hidden');
    this.noticeBar.classList.add('hidden');
    this.fcBanner.classList.add('hidden');
    this.uploadDrawer.classList.add('hidden');
    this.dropOverlay.classList.add('hidden');
    this.progressCard.classList.add('hidden');
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
  }

  showNotice(msg) {
    this.noticeBar.textContent = msg;
    this.noticeBar.classList.remove('hidden');
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.noticeBar.classList.add('hidden');
    }, 6000);
  }

  #renderFileChooserBanner() {
    if (!this.pendingFileChooser?.active) {
      this.fcBanner.classList.add('hidden');
      return;
    }
    const modeLabel = this.pendingFileChooser.multiple ? 'multiple files' : 'a file';
    this.fcBannerText.textContent = `Remote website is waiting for ${modeLabel} to upload.`;
    this.fcBanner.classList.remove('hidden');
  }

  #getFileExtensionLabel(filename, extension) {
    const ext = typeof extension === 'string' && extension ? extension : '';
    if (ext) return ext;
    const base = String(filename || '');
    const idx = base.lastIndexOf('.');
    if (idx > 0 && idx < base.length - 1) {
      return base.slice(idx).toLowerCase();
    }
    return 'no ext';
  }

  #renderRecentUploads() {
    const count = this.recentUploads.length;
    for (const badge of [this.desktopFilesCount, this.viewerFilesCount]) {
      if (!badge) continue;
      badge.textContent = String(count);
      badge.classList.toggle('hidden', count === 0);
    }

    if (!this.recentUploadsList) return;
    if (count === 0) {
      this.recentUploadsList.innerHTML =
        '<div class="muted-text" style="font-size:12px;">No temporary files uploaded to this browser session yet.</div>';
      return;
    }

    this.recentUploadsList.innerHTML = this.recentUploads
      .map((item) => {
        const key = `${item.batchId}:${item.filename}`;
        const extLabel = this.#getFileExtensionLabel(item.filename, item.extension);
        const statusLabel = this.uploadStatuses.get(key) || 'Ready';
        const isApplied = statusLabel !== 'Ready';
        return `
      <div class="recent-upload-item">
        <div class="recent-upload-meta">
          <span class="recent-upload-name" title="${escapeHtml(item.filename)}">${escapeHtml(item.filename)}</span>
          <span class="recent-upload-size tabular">${escapeHtml(formatBytes(item.sizeBytes))}</span>
        </div>
        <div class="recent-upload-badges">
          <span class="upload-ext-badge" title="File extension">${escapeHtml(extLabel)}</span>
          <span class="upload-status-badge ${isApplied ? 'applied' : ''}">${escapeHtml(statusLabel)}</span>
        </div>
        <div class="recent-upload-actions">
          <button
            type="button"
            class="btn btn-primary btn-xs"
            data-upload-action="picker"
            data-batch-id="${escapeHtml(item.batchId)}"
            data-filename="${escapeHtml(item.filename)}"
          >Send to Picker</button>
          <button
            type="button"
            class="btn btn-secondary btn-xs"
            data-upload-action="drop"
            data-batch-id="${escapeHtml(item.batchId)}"
            data-filename="${escapeHtml(item.filename)}"
          >Drop on Page</button>
          <button
            type="button"
            class="btn btn-ghost btn-xs"
            data-upload-action="delete"
            data-batch-id="${escapeHtml(item.batchId)}"
            data-filename="${escapeHtml(item.filename)}"
          >Remove</button>
        </div>
      </div>`;
      })
      .join('');
  }

  #setUploadStatus(type, message) {
    if (!message) {
      this.uploadStatusAlert.classList.add('hidden');
      this.uploadStatusAlert.textContent = '';
      return;
    }
    this.uploadStatusAlert.className = `inline-alert ${type}`;
    this.uploadStatusAlert.textContent = message;
    this.uploadStatusAlert.classList.remove('hidden');
  }

  async #uploadSelectedFiles(fileList, { mode = 'auto', ratioX, ratioY } = {}) {
    if (!this.currentBrowser || !fileList?.length) return;
    const browserId = this.currentBrowser.id;
    const files = Array.from(fileList);

    const formData = new FormData();
    formData.append('mode', mode);
    if (ratioX !== undefined) formData.append('ratioX', String(ratioX));
    if (ratioY !== undefined) formData.append('ratioY', String(ratioY));
    for (const file of files) {
      formData.append('files', file);
    }

    const totalSize = files.reduce((acc, f) => acc + (f.size || 0), 0);
    const firstExt = files.length === 1 ? this.#getFileExtensionLabel(files[0].name, '') : 'multi';
    this.progressLabel.textContent =
      files.length === 1 ? `Uploading ${files[0].name} (${firstExt})` : `Uploading ${files.length} files`;
    this.progressPct.textContent = '0%';
    this.progressBar.style.width = '0%';
    this.progressBytes.textContent = `0 KB / ${formatBytes(totalSize)}`;
    this.progressCard.classList.remove('hidden');
    this.#setUploadStatus('info', `Transferring ${files.length} file(s) to browser instance...`);

    try {
      const res = await apiUploadWithProgress(`/api/browsers/${browserId}/upload`, formData, {
        onRegisterCancel: (cancelFn) => {
          this.cancelActiveUpload = cancelFn;
        },
        onProgress: ({ loaded, total, percent }) => {
          this.progressPct.textContent = `${percent}%`;
          this.progressBar.style.width = `${percent}%`;
          this.progressBytes.textContent = `${formatBytes(loaded)} / ${formatBytes(total || totalSize)}`;
        }
      });

      if (!this.currentBrowser || this.currentBrowser.id !== browserId) return;
      const statusTag =
        res.appliedMethod === 'filechooser'
          ? 'Sent to picker'
          : res.appliedMethod === 'dragdrop'
            ? 'Dropped on page'
            : 'Ready';
      for (const f of res.files || []) {
        this.uploadStatuses.set(`${f.batchId}:${f.filename}`, statusTag);
      }
      this.recentUploads = res.recentFiles || [];
      if (res.pendingFileChooser) {
        this.pendingFileChooser = res.pendingFileChooser;
        this.#renderFileChooserBanner();
      }
      this.#renderRecentUploads();

      let msg = `Uploaded ${res.count} file(s) securely to browser storage.`;
      if (res.appliedMethod === 'filechooser') {
        msg = `Selected ${res.count} file(s) in the active website file picker.`;
        this.pendingFileChooser = { active: false, multiple: false, pageUrl: '' };
        this.#renderFileChooserBanner();
      } else if (res.appliedMethod === 'dragdrop') {
        msg = `Dropped ${res.count} file(s) directly onto the remote page.`;
      }

      this.#setUploadStatus('success', msg);
      this.showNotice(msg);
      this.onToast(msg, 'success');
    } catch (err) {
      if (err.aborted) {
        this.#setUploadStatus('info', 'Upload cancelled.');
        this.showNotice('File upload cancelled.');
      } else {
        this.#setUploadStatus('error', err.message);
        this.onToast(err.message, 'error');
      }
    } finally {
      this.cancelActiveUpload = null;
      this.progressCard.classList.add('hidden');
    }
  }

  #renderTabs() {
    this.tabsListEl.innerHTML = this.tabs
      .map(
        (t) => `
      <div class="viewer-tab ${t.active ? 'active' : ''}" data-tab-id="${escapeHtml(t.id)}" title="${escapeHtml(t.url)}">
        <span class="viewer-tab-title">${escapeHtml(t.title || t.url || 'New Tab')}</span>
        <button type="button" class="viewer-tab-close" data-close-tab="${escapeHtml(t.id)}" aria-label="Close Tab">×</button>
      </div>`
      )
      .join('');

    const active = this.tabs.find((t) => t.id === this.activeTabId);
    if (active && document.activeElement !== this.urlInput) {
      this.urlInput.value = active.url || '';
    }
    if (active) {
      this.zoom = active.zoom || 1;
      this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
    }
  }

  #mapCoords(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const scaleX = this.canvas.width / (rect.width || 1);
    const scaleY = this.canvas.height / (rect.height || 1);
    return {
      x: Math.max(0, Math.round((clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.round((clientY - rect.top) * scaleY))
    };
  }

  #getButtonName(btnCode) {
    if (btnCode === 2) return 'right';
    if (btnCode === 1) return 'middle';
    return 'left';
  }

  #getModifiers(e) {
    let mod = 0;
    if (e.altKey) mod |= 1;
    if (e.ctrlKey) mod |= 2;
    if (e.metaKey) mod |= 4;
    if (e.shiftKey) mod |= 8;
    return mod;
  }

  #bindControls() {
    const stopActiveBrowser = async () => {
      if (!this.currentBrowser) return;
      const id = this.currentBrowser.id;
      try {
        await apiRequest(`/api/browsers/${id}/stop`, { method: 'POST' });
        this.close();
        this.onBrowserStopped?.(id);
      } catch (err) {
        this.onToast(err.message, 'error');
      }
    };

    const toggleFullscreen = () => {
      if (!document.fullscreenElement) {
        this.overlay.requestFullscreen?.().catch(() => {});
      } else {
        document.exitFullscreen?.().catch(() => {});
      }
    };

    const toggleDrawer = (forceOpen = null) => {
      if (forceOpen === true) {
        this.uploadDrawer.classList.remove('hidden');
      } else if (forceOpen === false) {
        this.uploadDrawer.classList.add('hidden');
      } else {
        this.uploadDrawer.classList.toggle('hidden');
      }
      if (!this.uploadDrawer.classList.contains('hidden') && this.currentBrowser) {
        this.#refreshUploadsState(this.currentBrowser.id);
      }
    };

    const openLocalFilePicker = () => {
      if (!this.currentBrowser) return;
      this.fileInput.multiple = this.pendingFileChooser?.active ? Boolean(this.pendingFileChooser.multiple) : true;
      this.fileInput.click();
    };

    // Desktop noVNC bar controls
    document.getElementById('desktop-close-btn').addEventListener('click', () => this.close());
    document.getElementById('desktop-stop-btn').addEventListener('click', stopActiveBrowser);
    document.getElementById('desktop-fullscreen-btn').addEventListener('click', toggleFullscreen);
    document.getElementById('desktop-upload-btn').addEventListener('click', openLocalFilePicker);
    document.getElementById('desktop-files-drawer-btn').addEventListener('click', () => toggleDrawer());

    this.desktopFitBtn.addEventListener('click', () => {
      this.fitToScreen = !this.fitToScreen;
      this.desktopFitBtn.textContent = `Fit: ${this.fitToScreen ? 'On' : 'Off'}`;
      if (this.rfb) {
        this.rfb.scaleViewport = this.fitToScreen;
      }
    });

    document.getElementById('desktop-clipboard-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = document.getElementById('desktop-clipboard-input');
      const text = input.value;
      if (!text || !this.rfb) return;
      this.rfb.clipboardPasteFrom(text);
      input.value = '';
      this.showNotice('Sent text to remote Chromium clipboard (press Ctrl+V inside browser).');
      this.rfb.focus();
    });

    // CDP Fallback controls
    document.getElementById('viewer-close-btn').addEventListener('click', () => this.close());
    document.getElementById('viewer-stop-browser-btn').addEventListener('click', stopActiveBrowser);
    document.getElementById('viewer-fullscreen-btn').addEventListener('click', toggleFullscreen);
    document.getElementById('viewer-upload-btn').addEventListener('click', openLocalFilePicker);
    document.getElementById('viewer-files-drawer-btn').addEventListener('click', () => toggleDrawer());

    // File Transfer Drawer & File Chooser Banner controls
    document.getElementById('drawer-close-btn').addEventListener('click', () => toggleDrawer(false));
    document.getElementById('drawer-upload-select-btn').addEventListener('click', openLocalFilePicker);
    document.getElementById('upload-cancel-btn').addEventListener('click', () => {
      this.cancelActiveUpload?.();
    });

    document.getElementById('fc-select-files-btn').addEventListener('click', openLocalFilePicker);
    document.getElementById('fc-open-recent-btn').addEventListener('click', () => toggleDrawer(true));
    document.getElementById('fc-cancel-btn').addEventListener('click', () => {
      if (this.currentBrowser && this.socket) {
        this.socket.emit('viewer:filechooser:cancel', { browserId: this.currentBrowser.id });
      }
      this.pendingFileChooser = { active: false, multiple: false, pageUrl: '' };
      this.#renderFileChooserBanner();
    });

    document.getElementById('drawer-clear-uploads-btn').addEventListener('click', async () => {
      if (!this.currentBrowser) return;
      try {
        const res = await apiRequest(`/api/browsers/${this.currentBrowser.id}/uploads`, { method: 'DELETE' });
        this.recentUploads = res.recentFiles || [];
        this.#renderRecentUploads();
        this.#setUploadStatus('info', 'Cleared temporary uploaded files for this session.');
      } catch (err) {
        this.onToast(err.message, 'error');
      }
    });

    this.recentUploadsList.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-upload-action]');
      if (!btn || !this.currentBrowser) return;
      const action = btn.getAttribute('data-upload-action');
      const batchId = btn.getAttribute('data-batch-id');
      const filename = btn.getAttribute('data-filename');
      const browserId = this.currentBrowser.id;

      try {
        if (action === 'delete') {
          const res = await apiRequest(
            `/api/browsers/${browserId}/uploads?batchId=${encodeURIComponent(batchId)}&filename=${encodeURIComponent(filename)}`,
            { method: 'DELETE' }
          );
          this.recentUploads = res.recentFiles || [];
          this.#renderRecentUploads();
          return;
        }

        const applyMode = action === 'drop' ? 'drop' : 'filechooser';
        const res = await apiRequest(`/api/browsers/${browserId}/uploads/apply`, {
          method: 'POST',
          body: JSON.stringify({
            files: [{ batchId, filename }],
            mode: applyMode,
            ratioX: 0.5,
            ratioY: 0.5
          })
        });
        if (res.pendingFileChooser) {
          this.pendingFileChooser = res.pendingFileChooser;
          this.#renderFileChooserBanner();
        }
        const statusTag = res.appliedMethod === 'dragdrop' ? 'Dropped on page' : 'Sent to picker';
        this.uploadStatuses.set(`${batchId}:${filename}`, statusTag);
        this.#renderRecentUploads();
        const msg =
          res.appliedMethod === 'dragdrop'
            ? `Dropped "${filename}" onto the active page.`
            : `Sent "${filename}" to the active website file picker.`;
        this.#setUploadStatus('success', msg);
        this.showNotice(msg);
      } catch (err) {
        this.#setUploadStatus('error', err.message);
        this.onToast(err.message, 'error');
      }
    });

    // Drag-and-drop file upload directly onto the remote browser stage
    const isFileDrag = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');

    this.stageContainer.addEventListener('dragenter', (e) => {
      if (!this.currentBrowser || !isFileDrag(e)) return;
      e.preventDefault();
      this.dragDepth += 1;
      this.dropOverlay.classList.remove('hidden');
    });

    this.stageContainer.addEventListener('dragover', (e) => {
      if (!this.currentBrowser || !isFileDrag(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });

    this.stageContainer.addEventListener('dragleave', (e) => {
      if (!this.currentBrowser || !isFileDrag(e)) return;
      this.dragDepth = Math.max(0, this.dragDepth - 1);
      if (this.dragDepth === 0) {
        this.dropOverlay.classList.add('hidden');
      }
    });

    this.stageContainer.addEventListener('drop', async (e) => {
      if (!this.currentBrowser || !isFileDrag(e)) return;
      e.preventDefault();
      this.dragDepth = 0;
      this.dropOverlay.classList.add('hidden');

      const files = e.dataTransfer?.files;
      if (!files || files.length === 0) return;

      const targetCanvas =
        this.activeMode === 'desktop_novnc'
          ? this.novncScreen.querySelector('canvas') || this.stageContainer
          : this.canvas;
      const rect = targetCanvas.getBoundingClientRect();
      const ratioX = rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0.5;
      const ratioY = rect.height > 0 ? Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) : 0.5;

      this.uploadDrawer.classList.remove('hidden');
      await this.#uploadSelectedFiles(files, { mode: 'drop', ratioX, ratioY });
    });

    document.getElementById('viewer-back-btn').addEventListener('click', () => {
      if (this.currentBrowser) this.socket.emit('viewer:back', { browserId: this.currentBrowser.id });
    });

    document.getElementById('viewer-forward-btn').addEventListener('click', () => {
      if (this.currentBrowser) this.socket.emit('viewer:forward', { browserId: this.currentBrowser.id });
    });

    document.getElementById('viewer-reload-btn').addEventListener('click', () => {
      if (this.currentBrowser) this.socket.emit('viewer:reload', { browserId: this.currentBrowser.id });
    });

    document.getElementById('viewer-home-btn').addEventListener('click', () => {
      if (this.currentBrowser) this.socket.emit('viewer:home', { browserId: this.currentBrowser.id });
    });

    document.getElementById('viewer-new-tab-btn').addEventListener('click', () => {
      if (!this.currentBrowser) return;
      this.socket.emit('viewer:tab:create', { browserId: this.currentBrowser.id }, (ack) => {
        if (!ack?.ok && ack?.error) this.onToast(ack.error, 'error');
      });
    });

    this.tabsListEl.addEventListener('click', (e) => {
      if (!this.currentBrowser) return;
      const closeBtn = e.target.closest('[data-close-tab]');
      if (closeBtn) {
        e.stopPropagation();
        this.socket.emit('viewer:tab:close', {
          browserId: this.currentBrowser.id,
          tabId: closeBtn.getAttribute('data-close-tab')
        });
        return;
      }
      const tabEl = e.target.closest('[data-tab-id]');
      if (tabEl) {
        this.socket.emit('viewer:tab:switch', {
          browserId: this.currentBrowser.id,
          tabId: tabEl.getAttribute('data-tab-id')
        });
      }
    });

    this.urlForm.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!this.currentBrowser) return;
      const url = this.urlInput.value.trim();
      if (!url) return;
      this.socket.emit('viewer:navigate', { browserId: this.currentBrowser.id, url }, (ack) => {
        if (!ack?.ok) this.onToast(ack?.error || 'Navigation failed', 'error');
        this.canvas.focus();
      });
    });

    document.getElementById('viewer-zoom-out-btn').addEventListener('click', () => {
      if (!this.currentBrowser) return;
      this.zoom = Math.max(0.5, Number((this.zoom - 0.1).toFixed(1)));
      this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
      this.socket.emit('viewer:zoom', { browserId: this.currentBrowser.id, zoom: this.zoom });
    });

    document.getElementById('viewer-zoom-in-btn').addEventListener('click', () => {
      if (!this.currentBrowser) return;
      this.zoom = Math.min(2.0, Number((this.zoom + 0.1).toFixed(1)));
      this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
      this.socket.emit('viewer:zoom', { browserId: this.currentBrowser.id, zoom: this.zoom });
    });

    this.fileInput.addEventListener('change', async () => {
      if (!this.currentBrowser || !this.fileInput.files?.length) return;
      const selected = Array.from(this.fileInput.files);
      this.fileInput.value = '';
      this.uploadDrawer.classList.remove('hidden');
      await this.#uploadSelectedFiles(selected, { mode: 'auto' });
    });

    // CDP Canvas Mouse & Keyboard Events
    this.canvas.addEventListener('mousemove', (e) => {
      if (!this.currentBrowser || this.activeMode !== 'cdp_stream') return;
      const now = performance.now();
      if (now - this.lastMoveSent < 32) return;
      this.lastMoveSent = now;
      const { x, y } = this.#mapCoords(e.clientX, e.clientY);
      this.socket.emit('viewer:mouse', {
        browserId: this.currentBrowser.id,
        event: { type: 'mouseMoved', x, y, buttons: e.buttons }
      });
    });

    this.canvas.addEventListener('mousedown', (e) => {
      if (!this.currentBrowser || this.activeMode !== 'cdp_stream') return;
      e.preventDefault();
      this.canvas.focus();
      const { x, y } = this.#mapCoords(e.clientX, e.clientY);
      this.socket.emit('viewer:mouse', {
        browserId: this.currentBrowser.id,
        event: {
          type: 'mousePressed',
          x,
          y,
          button: this.#getButtonName(e.button),
          buttons: e.buttons,
          clickCount: e.detail || 1
        }
      });
    });

    this.canvas.addEventListener('mouseup', (e) => {
      if (!this.currentBrowser || this.activeMode !== 'cdp_stream') return;
      e.preventDefault();
      const { x, y } = this.#mapCoords(e.clientX, e.clientY);
      this.socket.emit('viewer:mouse', {
        browserId: this.currentBrowser.id,
        event: {
          type: 'mouseReleased',
          x,
          y,
          button: this.#getButtonName(e.button),
          buttons: e.buttons,
          clickCount: e.detail || 1
        }
      });
    });

    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        if (!this.currentBrowser || this.activeMode !== 'cdp_stream') return;
        e.preventDefault();
        const { x, y } = this.#mapCoords(e.clientX, e.clientY);
        this.socket.emit('viewer:mouse', {
          browserId: this.currentBrowser.id,
          event: {
            type: 'mouseWheel',
            x,
            y,
            deltaX: e.deltaX,
            deltaY: e.deltaY
          }
        });
      },
      { passive: false }
    );

    this.canvas.addEventListener('keydown', (e) => {
      if (!this.currentBrowser || this.activeMode !== 'cdp_stream') return;
      if (e.key === 'F11') return;
      e.preventDefault();
      this.socket.emit('viewer:key', {
        browserId: this.currentBrowser.id,
        event: {
          type: 'keyDown',
          key: e.key,
          code: e.code,
          modifiers: this.#getModifiers(e)
        }
      });
    });

    this.canvas.addEventListener('keyup', (e) => {
      if (!this.currentBrowser || this.activeMode !== 'cdp_stream') return;
      e.preventDefault();
      this.socket.emit('viewer:key', {
        browserId: this.currentBrowser.id,
        event: {
          type: 'keyUp',
          key: e.key,
          code: e.code,
          modifiers: this.#getModifiers(e)
        }
      });
    });

    this.canvas.addEventListener('paste', (e) => {
      if (!this.currentBrowser || this.activeMode !== 'cdp_stream') return;
      const text = e.clipboardData?.getData('text');
      if (text) {
        e.preventDefault();
        this.socket.emit('viewer:paste', { browserId: this.currentBrowser.id, text });
      }
    });
  }
}
