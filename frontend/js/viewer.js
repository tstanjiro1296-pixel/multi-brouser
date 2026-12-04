import RFB from '/vendor/novnc/core/rfb.js';
import { apiRequest, escapeHtml } from './api.js';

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

    this.#bindControls();
  }

  attachSocket(socket) {
    this.socket = socket;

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

    this.socket.on('viewer:filechooser', ({ browserId, multiple }) => {
      if (!this.currentBrowser || this.currentBrowser.id !== browserId) return;
      this.fileInput.multiple = Boolean(multiple);
      this.showNotice('Remote website requested a file upload. Select file(s) to send to Chromium.');
      this.fileInput.click();
    });

    this.socket.on('viewer:notice', ({ browserId, message }) => {
      if (!this.currentBrowser || this.currentBrowser.id !== browserId) return;
      this.showNotice(message);
    });
  }

  async open(browser) {
    this.currentBrowser = browser;
    this.activeMode = browser.display_mode === 'cdp_stream' ? 'cdp_stream' : 'desktop_novnc';
    this.overlay.classList.remove('hidden');
    this.noticeBar.classList.add('hidden');

    if (this.activeMode === 'desktop_novnc') {
      await this.#openNoVncDesktop(browser);
    } else {
      this.#openCdpFallback(browser);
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
      this.#renderTabs();
      this.canvas.focus();
    });
  }

  close() {
    if (this.rfb) {
      try {
        this.rfb.disconnect();
      } catch {
        // Ignore
      }
      this.rfb = null;
    }
    this.novncScreen.innerHTML = '';

    if (this.currentBrowser && this.socket && this.activeMode === 'cdp_stream') {
      this.socket.emit('viewer:leave', { browserId: this.currentBrowser.id });
    }
    this.currentBrowser = null;
    this.overlay.classList.add('hidden');
    this.noticeBar.classList.add('hidden');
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

    // Desktop noVNC bar controls
    document.getElementById('desktop-close-btn').addEventListener('click', () => this.close());
    document.getElementById('desktop-stop-btn').addEventListener('click', stopActiveBrowser);
    document.getElementById('desktop-fullscreen-btn').addEventListener('click', toggleFullscreen);
    document.getElementById('desktop-upload-btn').addEventListener('click', () => this.fileInput.click());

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
    document.getElementById('viewer-upload-btn').addEventListener('click', () => this.fileInput.click());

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
      const formData = new FormData();
      for (const file of this.fileInput.files) {
        formData.append('files', file);
      }
      try {
        const res = await apiRequest(`/api/browsers/${this.currentBrowser.id}/upload`, {
          method: 'POST',
          body: formData
        });
        if (res.destinationDir) {
          this.showNotice(
            `Staged ${res.count} file(s) inside Chromium downloads folder (${res.destinationDir}). Select them from the browser's native file chooser.`
          );
        } else {
          this.showNotice(`Uploaded ${this.fileInput.files.length} file(s) to browser.`);
        }
      } catch (err) {
        this.onToast(err.message, 'error');
      } finally {
        this.fileInput.value = '';
      }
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
