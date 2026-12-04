import {
  apiDownloadFile,
  apiRequest,
  clearAuthSession,
  escapeHtml,
  formatBytes,
  formatRelativeTime,
  getAuthToken,
  setAuthSession
} from './api.js';
import { BrowserViewer } from './viewer.js';

const VIEW_TITLES = {
  dashboard: 'Dashboard',
  browsers: 'All Browsers',
  import: 'Import Browser',
  sessions: 'Running Sessions',
  profiles: 'Browser Profiles',
  proxies: 'Proxy Settings',
  storage: 'Storage Manager',
  downloads: 'Downloads',
  settings: 'Settings',
  monitor: 'System Monitor'
};

const state = {
  user: null,
  needsSetup: false,
  authMode: 'login',
  currentView: 'dashboard',
  filterStatus: 'all',
  searchQuery: '',
  browsers: [],
  hostMetrics: {
    cpuPercent: 0,
    usedRamMb: 0,
    totalRamMb: 0,
    ramPercent: 0,
    totalProfileBytes: 0,
    diskUsedBytes: 0,
    diskTotalBytes: 0,
    cpuCores: 0,
    loadAvg1m: 0,
    nodeHeapMb: 0
  },
  settings: {},
  presets: { resolutions: [], locales: [], timezones: [] },
  downloads: [],
  auditLogs: [],
  selectedStorageBrowserId: null,
  selectedStorageData: null,
  detectedInfo: null,
  socket: null
};

const viewer = new BrowserViewer({
  onToast: showToast,
  onBrowserStopped: () => refreshAllData()
});

// --- DOM References ---
const authScreen = document.getElementById('auth-screen');
const workspace = document.getElementById('workspace');
const mainContent = document.getElementById('main-content');
const viewTitleEl = document.getElementById('view-title');
const globalSearchInput = document.getElementById('global-search');
const modalBackdrop = document.getElementById('modal-backdrop');
const modalTitleEl = document.getElementById('modal-title');
const modalBodyEl = document.getElementById('modal-body');

function showToast(message, type = 'info') {
  const stack = document.getElementById('toast-stack');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4200);
}

function openModal(title, htmlContent) {
  modalTitleEl.textContent = title;
  modalBodyEl.innerHTML = htmlContent;
  modalBackdrop.classList.remove('hidden');
}

function closeModal() {
  modalBackdrop.classList.add('hidden');
  modalBodyEl.innerHTML = '';
}

document.getElementById('modal-close-btn').addEventListener('click', closeModal);
modalBackdrop.addEventListener('click', (e) => {
  if (e.target === modalBackdrop) closeModal();
});

// --- Auth & Bootstrap ---
async function initApp() {
  try {
    const status = await apiRequest('/api/auth/status');
    state.needsSetup = status.needsSetup;
    renderAuthGate();
  } catch (err) {
    showToast(`Failed to connect to server: ${err.message}`, 'error');
  }
}

function renderAuthGate() {
  authScreen.classList.remove('hidden');
  workspace.classList.add('hidden');

  const subtitle = document.getElementById('auth-subtitle');
  const modeTabs = document.getElementById('auth-mode-tabs');
  const idLabel = document.getElementById('auth-identifier-label');
  const idInput = document.getElementById('auth-identifier');
  const emailGroup = document.getElementById('auth-email-group');
  const emailInput = document.getElementById('auth-email');
  const submitBtn = document.getElementById('auth-submit-btn');

  if (state.needsSetup) {
    subtitle.textContent = 'Create the initial administrator account to provision your cloud workspace.';
    modeTabs.classList.add('hidden');
    idLabel.textContent = 'Admin Username';
    idInput.placeholder = 'admin';
    emailGroup.classList.remove('hidden');
    emailInput.required = true;
    submitBtn.textContent = 'Initialize Workspace';
  } else {
    subtitle.textContent = 'Sign in to operate your isolated Chromium fleet.';
    modeTabs.classList.remove('hidden');
    if (state.authMode === 'register') {
      idLabel.textContent = 'Username';
      idInput.placeholder = 'operator1';
      emailGroup.classList.remove('hidden');
      emailInput.required = true;
      submitBtn.textContent = 'Create Account';
    } else {
      idLabel.textContent = 'Username or Email';
      idInput.placeholder = 'admin';
      emailGroup.classList.add('hidden');
      emailInput.required = false;
      submitBtn.textContent = 'Sign In';
    }
  }
}

document.querySelectorAll('[data-auth-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.authMode = btn.getAttribute('data-auth-mode');
    document.querySelectorAll('[data-auth-mode]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('auth-error').classList.add('hidden');
    renderAuthGate();
  });
});

document.getElementById('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('auth-error');
  errEl.classList.add('hidden');

  const identifier = document.getElementById('auth-identifier').value.trim();
  const email = document.getElementById('auth-email').value.trim();
  const password = document.getElementById('auth-password').value;

  try {
    let session;
    if (state.needsSetup) {
      session = await apiRequest('/api/auth/setup', {
        method: 'POST',
        body: JSON.stringify({ username: identifier, email, password })
      });
    } else if (state.authMode === 'register') {
      session = await apiRequest('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ username: identifier, email, password })
      });
    } else {
      session = await apiRequest('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ identifier, password })
      });
    }

    setAuthSession(session.token, session.csrfToken);
    state.user = session.user;
    state.needsSetup = false;
    enterWorkspace();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

document.getElementById('logout-btn').addEventListener('click', async () => {
  try {
    await apiRequest('/api/auth/logout', { method: 'POST' });
  } catch {
    // Ignore
  }
  state.socket?.disconnect();
  state.socket = null;
  clearAuthSession();
  state.user = null;
  state.browsers = [];
  viewer.close();
  renderAuthGate();
});

// --- Workspace Entry & Real-time Socket ---
async function enterWorkspace() {
  authScreen.classList.add('hidden');
  workspace.classList.remove('hidden');

  document.getElementById('user-display-name').textContent = state.user.username;
  document.getElementById('user-role-text').textContent =
    state.user.role === 'admin' ? 'Administrator' : 'Operator';
  document.getElementById('user-avatar-initials').textContent = state.user.username
    .slice(0, 2)
    .toUpperCase();

  connectSocket();
  await refreshAllData();
  renderCurrentView();
}

function connectSocket() {
  if (state.socket) state.socket.disconnect();
  const socket = io({
    auth: { token: getAuthToken() },
    transports: ['websocket', 'polling']
  });

  state.socket = socket;
  viewer.attachSocket(socket);

  socket.on('system:metrics', (snapshot) => {
    if (snapshot.host) state.hostMetrics = snapshot.host;
    if (snapshot.instances) {
      for (const browser of state.browsers) {
        const inst = snapshot.instances[browser.id];
        if (inst) {
          browser.metrics = {
            cpuPercent: inst.cpuPercent,
            ramMb: inst.ramMb,
            pids: inst.pids,
            tabsCount: inst.tabsCount,
            viewerCount: inst.viewerCount
          };
          if (browser.storage) browser.storage.totalBytes = inst.diskBytes;
        }
      }
    }
    updateLiveNumbersInPlace();
  });

  socket.on('browser:status', (payload) => {
    const target = state.browsers.find((b) => b.id === payload.id);
    if (target && payload.name) {
      Object.assign(target, payload);
      renderCurrentView();
    } else {
      refreshBrowsersOnly();
    }
  });

  socket.on('browser:created', (browser) => {
    if (!state.browsers.some((b) => b.id === browser.id)) {
      state.browsers.push(browser);
      renderCurrentView();
    }
  });

  socket.on('browser:updated', (payload) => {
    const target = state.browsers.find((b) => b.id === payload.id);
    if (target) {
      Object.assign(target, payload);
      if (state.currentView === 'dashboard' || state.currentView === 'browsers' || state.currentView === 'sessions') {
        renderCurrentView();
      }
    }
  });

  socket.on('browser:deleted', ({ id }) => {
    state.browsers = state.browsers.filter((b) => b.id !== id);
    renderCurrentView();
  });

  socket.on('browser:download', () => {
    refreshDownloadsOnly();
  });
}

async function refreshBrowsersOnly() {
  try {
    const res = await apiRequest('/api/browsers');
    state.browsers = res.browsers || [];
    if (!state.selectedStorageBrowserId && state.browsers.length > 0) {
      state.selectedStorageBrowserId = state.browsers[0].id;
    }
    renderCurrentView();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function refreshDownloadsOnly() {
  try {
    const res = await apiRequest('/api/downloads');
    state.downloads = res.downloads || [];
    if (state.currentView === 'downloads') renderCurrentView();
  } catch {
    // Ignore
  }
}

async function refreshAllData() {
  try {
    const [browsersRes, overviewRes, downloadsRes] = await Promise.all([
      apiRequest('/api/browsers'),
      apiRequest('/api/system/overview'),
      apiRequest('/api/downloads')
    ]);
    state.browsers = browsersRes.browsers || [];
    state.hostMetrics = overviewRes.host || state.hostMetrics;
    state.settings = overviewRes.settings || {};
    state.presets = overviewRes.presets || state.presets;
    state.auditLogs = overviewRes.auditLogs || [];
    state.downloads = downloadsRes.downloads || [];

    if (!state.selectedStorageBrowserId && state.browsers.length > 0) {
      state.selectedStorageBrowserId = state.browsers[0].id;
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function updateLiveNumbersInPlace() {
  const runningCount = state.browsers.filter((b) => b.status === 'running' || b.status === 'starting').length;
  const totalStorage = state.browsers.reduce((acc, b) => acc + (b.storage?.totalBytes || 0), 0);

  const elMap = {
    'kpi-total': String(state.browsers.length),
    'kpi-running': String(runningCount),
    'kpi-stopped': String(state.browsers.length - runningCount),
    'kpi-storage': formatBytes(totalStorage),
    'kpi-cpu': `${state.hostMetrics.cpuPercent ?? 0}%`,
    'kpi-ram': `${state.hostMetrics.usedRamMb ?? 0} / ${state.hostMetrics.totalRamMb ?? 0} MB`
  };

  for (const [id, text] of Object.entries(elMap)) {
    const node = document.getElementById(id);
    if (node) node.textContent = text;
  }

  for (const b of state.browsers) {
    const cpuEl = document.getElementById(`card-cpu-${b.id}`);
    const ramEl = document.getElementById(`card-ram-${b.id}`);
    const diskEl = document.getElementById(`card-disk-${b.id}`);
    if (cpuEl) cpuEl.textContent = `${b.metrics?.cpuPercent ?? 0}%`;
    if (ramEl) ramEl.textContent = `${b.metrics?.ramMb ?? 0} MB`;
    if (diskEl) diskEl.textContent = formatBytes(b.storage?.totalBytes ?? 0);
  }

  if (state.currentView === 'monitor') {
    const hostPanel = document.getElementById('monitor-host-grid');
    if (hostPanel) renderMonitorHostValues();
  }
}

// --- Navigation & Search ---
document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => {
    const view = btn.getAttribute('data-view');
    state.currentView = view;
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    viewTitleEl.textContent = VIEW_TITLES[view] || 'Dashboard';
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('sidebar-backdrop').classList.add('hidden');
    if (view === 'storage' && state.selectedStorageBrowserId) {
      loadStorageInspector(state.selectedStorageBrowserId);
    } else if (view === 'import') {
      loadDetectedBrowsers();
    } else if (view === 'monitor' || view === 'settings') {
      refreshAllData().then(renderCurrentView);
    } else {
      renderCurrentView();
    }
  });
});

document.getElementById('mobile-menu-btn').addEventListener('click', () => {
  document.getElementById('sidebar').classList.toggle('open');
  document.getElementById('sidebar-backdrop').classList.toggle('hidden');
});

document.getElementById('sidebar-backdrop').addEventListener('click', () => {
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('sidebar-backdrop').classList.add('hidden');
});

globalSearchInput.addEventListener('input', (e) => {
  state.searchQuery = e.target.value.trim().toLowerCase();
  renderCurrentView();
});

document.getElementById('import-browser-top-btn').addEventListener('click', () => openImportChromiumModal());
document.getElementById('create-browser-btn').addEventListener('click', () => openCreateBrowserModal());

function getFilteredBrowsers() {
  return state.browsers.filter((b) => {
    if (state.filterStatus === 'running' && b.status !== 'running' && b.status !== 'starting') return false;
    if (state.filterStatus === 'stopped' && b.status !== 'stopped' && b.status !== 'error') return false;
    if (state.searchQuery) {
      const hay = `${b.name} ${b.id} ${b.current_url} ${b.locale} ${b.timezone} ${b.executable_path}`.toLowerCase();
      if (!hay.includes(state.searchQuery)) return false;
    }
    return true;
  });
}

// --- View Renderers ---
function renderCurrentView() {
  switch (state.currentView) {
    case 'dashboard':
      renderDashboardView();
      break;
    case 'browsers':
      renderAllBrowsersView();
      break;
    case 'import':
      renderImportView();
      break;
    case 'sessions':
      renderRunningSessionsView();
      break;
    case 'profiles':
      renderProfilesView();
      break;
    case 'proxies':
      renderProxiesView();
      break;
    case 'storage':
      renderStorageView();
      break;
    case 'downloads':
      renderDownloadsView();
      break;
    case 'settings':
      renderSettingsView();
      break;
    case 'monitor':
      renderMonitorView();
      break;
    default:
      renderDashboardView();
  }
}

function renderKpiCards() {
  const runningCount = state.browsers.filter((b) => b.status === 'running' || b.status === 'starting').length;
  const stoppedCount = state.browsers.length - runningCount;
  const totalStorage = state.browsers.reduce((acc, b) => acc + (b.storage?.totalBytes || 0), 0);

  return `
    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Total Browsers</div>
        <div id="kpi-total" class="kpi-value">${state.browsers.length}</div>
        <div class="kpi-sub">Limit ${escapeHtml(state.settings.maxBrowsers ?? 6)} concurrent</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Running Browsers</div>
        <div id="kpi-running" class="kpi-value">${runningCount}</div>
        <div class="kpi-sub">Active Chromium contexts</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Stopped Browsers</div>
        <div id="kpi-stopped" class="kpi-value">${stoppedCount}</div>
        <div class="kpi-sub">Persisted on disk</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Total Storage</div>
        <div id="kpi-storage" class="kpi-value">${formatBytes(totalStorage)}</div>
        <div class="kpi-sub">Profiles, cache &amp; downloads</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">CPU Usage</div>
        <div id="kpi-cpu" class="kpi-value">${state.hostMetrics.cpuPercent ?? 0}%</div>
        <div class="kpi-sub">${state.hostMetrics.cpuCores ?? 0} vCPU cores</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">RAM Usage</div>
        <div id="kpi-ram" class="kpi-value">${state.hostMetrics.usedRamMb ?? 0} / ${state.hostMetrics.totalRamMb ?? 0} MB</div>
        <div class="kpi-sub">${state.hostMetrics.ramPercent ?? 0}% host memory</div>
      </div>
    </section>
  `;
}

function renderBrowserCard(b) {
  const isRunning = b.status === 'running';
  const isBusy = b.status === 'starting' || b.status === 'stopping';
  const statusText = b.status.charAt(0).toUpperCase() + b.status.slice(1);

  return `
    <article class="browser-card" data-browser-id="${escapeHtml(b.id)}">
      <div class="card-top">
        <div>
          <h3 class="card-title">${escapeHtml(b.name)}</h3>
          <div class="card-subtitle-line">
            <span class="mono">${escapeHtml(b.id)}</span>
            <span>·</span>
            <span>${escapeHtml(b.engine)} ${escapeHtml(b.chromium_version)}</span>
            <span>·</span>
            <span>${escapeHtml(b.resolution)}</span>
            <span>·</span>
            <span>${escapeHtml(b.timezone)}</span>
          </div>
        </div>
        <span class="status-label ${escapeHtml(b.status)}">
          ${isRunning ? '<span class="live-dot" aria-hidden="true"></span>' : ''}
          <span>${escapeHtml(statusText)}</span>
        </span>
      </div>

      <div class="metrics-row">
        <div>
          <div class="metric-cell-label">CPU</div>
          <div id="card-cpu-${escapeHtml(b.id)}" class="metric-cell-val">${b.metrics?.cpuPercent ?? 0}%</div>
        </div>
        <div>
          <div class="metric-cell-label">Memory</div>
          <div id="card-ram-${escapeHtml(b.id)}" class="metric-cell-val">${b.metrics?.ramMb ?? 0} MB</div>
        </div>
        <div>
          <div class="metric-cell-label">Storage</div>
          <div id="card-disk-${escapeHtml(b.id)}" class="metric-cell-val">${formatBytes(b.storage?.totalBytes ?? 0)}</div>
        </div>
      </div>

      <div class="url-meta-block">
        <div class="url-line" title="${escapeHtml(b.current_url)}">${escapeHtml(b.current_url || 'about:blank')}</div>
        <div class="activity-line">
          ${b.display_mode === 'desktop_novnc' ? 'Real Desktop (noVNC)' : 'CDP Stream'} · ${
            b.import_status === 'imported' ? 'Imported' : 'Native'
          } · Locale ${escapeHtml(b.locale)} · Last activity ${escapeHtml(formatRelativeTime(b.last_activity_at))}
        </div>
      </div>

      <div class="card-actions">
        ${
          isRunning
            ? `<button type="button" class="btn btn-primary btn-xs" data-action="open" data-id="${escapeHtml(b.id)}">Open</button>
               <button type="button" class="btn btn-danger btn-xs" data-action="stop" data-id="${escapeHtml(b.id)}">Stop</button>`
            : `<button type="button" class="btn btn-success btn-xs" data-action="launch" data-id="${escapeHtml(b.id)}" ${
                isBusy ? 'disabled' : ''
              }>Launch</button>`
        }
        <button type="button" class="btn btn-secondary btn-xs" data-action="restart" data-id="${escapeHtml(b.id)}" ${
          isBusy ? 'disabled' : ''
        }>Restart</button>
        <button type="button" class="btn btn-secondary btn-xs" data-action="rename" data-id="${escapeHtml(b.id)}">Rename</button>
        <button type="button" class="btn btn-secondary btn-xs" data-action="duplicate" data-id="${escapeHtml(b.id)}">Duplicate</button>
        <button type="button" class="btn btn-secondary btn-xs" data-action="settings" data-id="${escapeHtml(b.id)}">Settings</button>
        <button type="button" class="btn btn-danger btn-xs" data-action="delete" data-id="${escapeHtml(b.id)}">Delete</button>
      </div>
    </article>
  `;
}

function renderDashboardView() {
  const list = getFilteredBrowsers();
  mainContent.innerHTML = `
    ${renderKpiCards()}
    <div class="section-header">
      <div>
        <h3 class="section-title">Browser Instances</h3>
        <p class="section-desc">Each browser runs in an isolated Chromium process with persistent storage.</p>
      </div>
      <div class="filter-bar">
        <button type="button" class="filter-tab ${state.filterStatus === 'all' ? 'active' : ''}" data-filter="all">All</button>
        <button type="button" class="filter-tab ${state.filterStatus === 'running' ? 'active' : ''}" data-filter="running">Running</button>
        <button type="button" class="filter-tab ${state.filterStatus === 'stopped' ? 'active' : ''}" data-filter="stopped">Stopped</button>
      </div>
    </div>
    ${
      list.length === 0
        ? `<div class="empty-state">
            <h4>No browser instances match this filter</h4>
            <p>Create a new isolated browser instance or adjust your filter criteria.</p>
          </div>`
        : `<section class="browsers-grid">${list.map(renderBrowserCard).join('')}</section>`
    }
  `;
  bindCardAndFilterEvents();
}

function renderAllBrowsersView() {
  const list = getFilteredBrowsers();
  mainContent.innerHTML = `
    <div class="section-header">
      <div>
        <h3 class="section-title">All Browser Instances (${list.length})</h3>
        <p class="section-desc">Manage isolated browser configurations, lifecycle controls, and persistent directories.</p>
      </div>
      <div class="filter-bar">
        <button type="button" class="filter-tab ${state.filterStatus === 'all' ? 'active' : ''}" data-filter="all">All</button>
        <button type="button" class="filter-tab ${state.filterStatus === 'running' ? 'active' : ''}" data-filter="running">Running</button>
        <button type="button" class="filter-tab ${state.filterStatus === 'stopped' ? 'active' : ''}" data-filter="stopped">Stopped</button>
      </div>
    </div>
    <div class="panel">
      <div class="data-table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Instance</th>
              <th>Status</th>
              <th>Environment</th>
              <th class="text-right">CPU</th>
              <th class="text-right">RAM</th>
              <th class="text-right">Storage</th>
              <th>Current URL</th>
              <th class="text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${
              list.length === 0
                ? `<tr><td colspan="8" style="text-align:center;color:var(--text-muted)">No browsers found.</td></tr>`
                : list
                    .map(
                      (b) => `
                <tr>
                  <td>
                    <div style="font-weight:600">${escapeHtml(b.name)}</div>
                    <div class="mono" style="font-size:12px;color:var(--text-muted)">${escapeHtml(b.id)}</div>
                  </td>
                  <td>
                    <span class="status-label ${escapeHtml(b.status)}">
                      ${b.status === 'running' ? '<span class="live-dot"></span>' : ''}
                      <span>${escapeHtml(b.status)}</span>
                    </span>
                  </td>
                  <td style="color:var(--text-secondary)">${escapeHtml(b.resolution)} · ${escapeHtml(b.locale)} · ${escapeHtml(b.timezone)}</td>
                  <td class="text-right tabular">${b.metrics?.cpuPercent ?? 0}%</td>
                  <td class="text-right tabular">${b.metrics?.ramMb ?? 0} MB</td>
                  <td class="text-right tabular">${formatBytes(b.storage?.totalBytes ?? 0)}</td>
                  <td class="mono" style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(
                    b.current_url
                  )}</td>
                  <td class="text-right">
                    <div style="display:inline-flex;gap:6px">
                      ${
                        b.status === 'running'
                          ? `<button type="button" class="btn btn-primary btn-xs" data-action="open" data-id="${escapeHtml(b.id)}">Open</button>
                             <button type="button" class="btn btn-danger btn-xs" data-action="stop" data-id="${escapeHtml(b.id)}">Stop</button>`
                          : `<button type="button" class="btn btn-success btn-xs" data-action="launch" data-id="${escapeHtml(b.id)}">Launch</button>`
                      }
                      <button type="button" class="btn btn-secondary btn-xs" data-action="settings" data-id="${escapeHtml(b.id)}">Settings</button>
                    </div>
                  </td>
                </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
  bindCardAndFilterEvents();
}

async function loadDetectedBrowsers(notify = false) {
  try {
    state.detectedInfo = await apiRequest('/api/browsers/detect');
    if (notify) {
      showToast(`Detected ${state.detectedInfo.browsers?.length || 0} Chromium installation(s).`, 'success');
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
  if (state.currentView === 'import') {
    renderCurrentView();
  }
}

function renderImportView() {
  const det = state.detectedInfo;
  if (!det) {
    loadDetectedBrowsers(false);
    mainContent.innerHTML = `<div class="panel">Scanning host environment for Chromium installations and display servers...</div>`;
    return;
  }

  const caps = det.capabilities || {};
  const detectedBins = det.browsers || [];
  const detectedProfiles = det.detectedProfiles || [];

  mainContent.innerHTML = `
    <div class="section-header">
      <div>
        <h3 class="section-title">Browser Import Manager</h3>
        <p class="section-desc">
          Host: <span class="mono">${escapeHtml(det.hostPlatform)} (${escapeHtml(det.hostArch)})</span> ·
          X11/noVNC Graphical Desktop: ${caps.desktopNovncSupported ? 'Ready (Xvfb + Openbox + x11vnc)' : 'Fallback CDP Mode'}
        </p>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:8px">
        <button type="button" class="btn btn-primary btn-sm" id="imp-btn-chromium">Import Chromium</button>
        <button type="button" class="btn btn-secondary btn-sm" id="imp-btn-detect">Detect Installed Browsers</button>
        <button type="button" class="btn btn-secondary btn-sm" id="imp-btn-profile">Import Browser Profile</button>
        <button type="button" class="btn btn-secondary btn-sm" id="imp-btn-create">Create New Browser</button>
        <button type="button" class="btn btn-secondary btn-sm" id="imp-btn-export">Export Browser Profile</button>
      </div>
    </div>

    <div class="panel">
      <h4 style="margin:0 0 12px;font-family:var(--font-display)">Detected Chromium &amp; Chrome Installations (${detectedBins.length})</h4>
      <div class="data-table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Browser Name</th>
              <th>Executable Path</th>
              <th>Version</th>
              <th>Source</th>
              <th class="text-right">Action</th>
            </tr>
          </thead>
          <tbody>
            ${
              detectedBins.length === 0
                ? `<tr><td colspan="5" style="color:var(--text-muted)">No local Chromium binaries detected automatically. Use "Import Chromium" to configure a custom executable path.</td></tr>`
                : detectedBins
                    .map(
                      (bin, idx) => `
                  <tr>
                    <td style="font-weight:600">${escapeHtml(bin.name)}</td>
                    <td class="mono" style="font-size:12px;color:var(--text-secondary)">${escapeHtml(bin.executablePath)}</td>
                    <td class="mono">${escapeHtml(bin.version)}</td>
                    <td style="color:var(--text-secondary)">${escapeHtml(bin.source)}</td>
                    <td class="text-right">
                      <button type="button" class="btn btn-primary btn-xs" data-import-detected="${idx}">Import Chromium</button>
                    </td>
                  </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>
      ${
        detectedProfiles.length > 0
          ? `<div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--border-hairline)">
              <div style="font-size:13px;font-weight:600;margin-bottom:8px">Detected Host User-Data Directories (Copied Safely on Import)</div>
              <div style="display:flex;flex-wrap:wrap;gap:8px">
                ${detectedProfiles
                  .map(
                    (p, idx) => `
                  <button type="button" class="btn btn-secondary btn-xs" data-import-host-profile="${idx}">
                    Import Copy: ${escapeHtml(p.name)} (${escapeHtml(p.path)})
                  </button>`
                  )
                  .join('')}
              </div>
            </div>`
          : ''
      }
    </div>

    <div class="panel">
      <h4 style="margin:0 0 12px;font-family:var(--font-display)">Imported &amp; Managed Browsers (${state.browsers.length})</h4>
      <div class="data-table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Browser Name</th>
              <th>Executable Path</th>
              <th>Version</th>
              <th>Profile Path</th>
              <th>Import Status</th>
              <th>Running Status</th>
              <th class="text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${state.browsers
              .map(
                (b) => `
              <tr>
                <td>
                  <div style="font-weight:600">${escapeHtml(b.name)}</div>
                  <div class="mono" style="font-size:11.5px;color:var(--text-muted)">${escapeHtml(b.id)}</div>
                </td>
                <td class="mono" style="font-size:11.5px;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(
                  b.executable_path
                )}">${escapeHtml(b.executable_path || 'Default Managed Chromium')}</td>
                <td class="mono">${escapeHtml(b.chromium_version)}</td>
                <td class="mono" style="font-size:11.5px;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(
                  b.storage_dir
                )}">${escapeHtml(b.storage_dir)}</td>
                <td style="text-transform:capitalize">${escapeHtml(b.import_status || 'native')}</td>
                <td>
                  <span class="status-label ${escapeHtml(b.status)}">
                    ${b.status === 'running' ? '<span class="live-dot"></span>' : ''}
                    <span>${escapeHtml(b.status)}</span>
                  </span>
                </td>
                <td class="text-right">
                  <div style="display:inline-flex;gap:6px">
                    ${
                      b.status === 'running'
                        ? `<button type="button" class="btn btn-primary btn-xs" data-action="open" data-id="${escapeHtml(b.id)}">Open</button>
                           <button type="button" class="btn btn-danger btn-xs" data-action="stop" data-id="${escapeHtml(b.id)}">Stop</button>`
                        : `<button type="button" class="btn btn-success btn-xs" data-action="launch" data-id="${escapeHtml(b.id)}">Launch</button>`
                    }
                    <button type="button" class="btn btn-secondary btn-xs" data-imp-into="${escapeHtml(b.id)}">Import Profile</button>
                    <button type="button" class="btn btn-secondary btn-xs" data-exp-from="${escapeHtml(b.id)}">Export</button>
                  </div>
                </td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>

    <div class="panel">
      <h4 style="margin:0 0 12px;font-family:var(--font-display)">Windows 11 Local vs Remote Linux Server Architecture</h4>
      <div class="arch-grid-3">
        <div class="arch-box">
          <h5>1. Running Locally on Windows 11</h5>
          <p>When running Ghost locally on Windows 11, the detector inspects <span class="mono">Program Files</span> and <span class="mono">%LOCALAPPDATA%</span> for <span class="mono">chrome.exe</span> and <span class="mono">User Data</span>, copying profiles safely before launching.</p>
        </div>
        <div class="arch-box">
          <h5>2. Running Remotely on Linux Server</h5>
          <p>A Windows <span class="mono">.exe</span> binary cannot execute inside a Linux container. Linux servers run native Linux Chromium binaries inside isolated <span class="mono">Xvfb</span> + <span class="mono">Openbox</span> virtual displays.</p>
        </div>
        <div class="arch-box">
          <h5>3. Streaming &amp; Migrating Profiles</h5>
          <p><span class="mono">x11vnc</span> + <span class="mono">noVNC</span> streams the real Chromium GUI over WebSockets. To move a Windows 11 profile to Linux, zip your Windows <span class="mono">User Data</span> folder and upload it via <strong>Import Browser Profile</strong>.</p>
        </div>
      </div>
    </div>
  `;

  document.getElementById('imp-btn-chromium').addEventListener('click', () => openImportChromiumModal());
  document.getElementById('imp-btn-detect').addEventListener('click', () => loadDetectedBrowsers(true));
  document.getElementById('imp-btn-profile').addEventListener('click', () => openImportProfileModal());
  document.getElementById('imp-btn-create').addEventListener('click', () => openCreateBrowserModal());
  document.getElementById('imp-btn-export').addEventListener('click', () => openExportProfileModal());

  mainContent.querySelectorAll('[data-import-detected]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const bin = detectedBins[Number(btn.getAttribute('data-import-detected'))];
      if (!bin) return;
      openImportChromiumModal({
        name: `${bin.name} Instance`,
        executable_path: bin.executablePath,
        engine: bin.engine,
        chromium_version: bin.version
      });
    });
  });

  mainContent.querySelectorAll('[data-import-host-profile]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const prof = detectedProfiles[Number(btn.getAttribute('data-import-host-profile'))];
      if (!prof) return;
      openImportChromiumModal({
        name: `${prof.name} (Isolated)`,
        import_profile_dir: prof.path
      });
    });
  });

  mainContent.querySelectorAll('[data-imp-into]').forEach((btn) => {
    btn.addEventListener('click', () => openImportProfileModal(btn.getAttribute('data-imp-into')));
  });

  mainContent.querySelectorAll('[data-exp-from]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-exp-from');
      try {
        await apiDownloadFile(`/api/browsers/${id}/export`, `${id}-profile.zip`);
        showToast(`Exported profile for ${id}.`, 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  bindCardAndFilterEvents();
}

function renderRunningSessionsView() {
  const running = state.browsers.filter((b) => b.status === 'running' || b.status === 'starting');
  mainContent.innerHTML = `
    <div class="section-header">
      <div>
        <h3 class="section-title">Running Sessions (${running.length})</h3>
        <p class="section-desc">Live Chromium processes actively executing in isolated virtual displays.</p>
      </div>
    </div>
    ${
      running.length === 0
        ? `<div class="empty-state">
            <h4>No active browser sessions</h4>
            <p>Launch any browser from the Dashboard or Import Browser page to start a real Chromium session.</p>
          </div>`
        : `<section class="browsers-grid">${running.map(renderBrowserCard).join('')}</section>`
    }
  `;
  bindCardAndFilterEvents();
}

function renderProfilesView() {
  mainContent.innerHTML = `
    <div class="section-header">
      <div>
        <h3 class="section-title">Isolated Browser Profiles</h3>
        <p class="section-desc">Every browser instance maps to an exclusive persistent directory on disk.</p>
      </div>
    </div>
    <div class="panel">
      <div class="data-table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Browser</th>
              <th>Profile Path</th>
              <th class="text-right">Profile</th>
              <th class="text-right">Cache</th>
              <th class="text-right">Downloads</th>
              <th class="text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${state.browsers
              .map(
                (b) => `
              <tr>
                <td>
                  <div style="font-weight:600">${escapeHtml(b.name)}</div>
                  <div class="mono" style="font-size:12px;color:var(--text-muted)">${escapeHtml(b.id)}</div>
                </td>
                <td class="mono" style="font-size:12px;color:var(--text-secondary)">${escapeHtml(b.storage_dir)}</td>
                <td class="text-right tabular">${formatBytes(b.storage?.profileBytes ?? 0)}</td>
                <td class="text-right tabular">${formatBytes(b.storage?.cacheBytes ?? 0)}</td>
                <td class="text-right tabular">${formatBytes(b.storage?.downloadsBytes ?? 0)}</td>
                <td class="text-right">
                  <div style="display:inline-flex;gap:6px">
                    <button type="button" class="btn btn-secondary btn-xs" data-inspect-storage="${escapeHtml(b.id)}">Manage Storage</button>
                    <button type="button" class="btn btn-secondary btn-xs" data-export-profile="${escapeHtml(b.id)}">Export ZIP</button>
                  </div>
                </td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  mainContent.querySelectorAll('[data-inspect-storage]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-inspect-storage');
      state.selectedStorageBrowserId = id;
      switchSidebarView('storage');
    });
  });

  mainContent.querySelectorAll('[data-export-profile]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-export-profile');
      try {
        await apiDownloadFile(`/api/browsers/${id}/export`, `${id}-profile.zip`);
        showToast(`Exported ${id} profile archive.`, 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

function renderProxiesView() {
  mainContent.innerHTML = `
    <div class="section-header">
      <div>
        <h3 class="section-title">Per-Instance Network &amp; Proxy Settings</h3>
        <p class="section-desc">Configure HTTP, HTTPS, or SOCKS5 proxies independently per browser instance.</p>
      </div>
    </div>
    <div class="panel">
      <div class="data-table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Browser</th>
              <th>Mode</th>
              <th>Proxy Server</th>
              <th>Username</th>
              <th class="text-right">Configure</th>
            </tr>
          </thead>
          <tbody>
            ${state.browsers
              .map(
                (b) => `
              <tr>
                <td>
                  <div style="font-weight:600">${escapeHtml(b.name)}</div>
                  <div class="mono" style="font-size:12px;color:var(--text-muted)">${escapeHtml(b.id)}</div>
                </td>
                <td>${b.proxy_mode === 'custom' ? 'Custom Proxy' : 'Direct Connection'}</td>
                <td class="mono" style="color:var(--text-secondary)">${escapeHtml(b.proxy_server || '—')}</td>
                <td class="mono" style="color:var(--text-secondary)">${escapeHtml(b.proxy_username || '—')}</td>
                <td class="text-right">
                  <button type="button" class="btn btn-secondary btn-xs" data-action="settings" data-id="${escapeHtml(b.id)}">Edit Network</button>
                </td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
  bindCardAndFilterEvents();
}

async function loadStorageInspector(browserId) {
  state.selectedStorageBrowserId = browserId;
  try {
    state.selectedStorageData = await apiRequest(`/api/browsers/${browserId}/storage`);
  } catch (err) {
    showToast(err.message, 'error');
    state.selectedStorageData = null;
  }
  renderCurrentView();
}

function renderStorageView() {
  const selectedId = state.selectedStorageBrowserId || state.browsers[0]?.id;
  if (!selectedId) {
    mainContent.innerHTML = `<div class="empty-state"><h4>No browsers available</h4><p>Create a browser first to inspect its isolated storage.</p></div>`;
    return;
  }
  if (!state.selectedStorageData || state.selectedStorageData.storage?.browserId !== selectedId) {
    loadStorageInspector(selectedId);
    mainContent.innerHTML = `<div class="panel">Loading storage profile details...</div>`;
    return;
  }

  const data = state.selectedStorageData;
  const st = data.storage;
  const backups = data.backups || [];
  const cookies = data.cookies || [];

  mainContent.innerHTML = `
    <div class="section-header">
      <div>
        <h3 class="section-title">Storage Manager</h3>
        <p class="section-desc">Inspect profile disk usage, active cookies, cache cleanup, and archive backup/restore.</p>
      </div>
      <div style="display:flex;gap:10px;align-items:center">
        <select id="storage-browser-select" style="background:var(--bg-surface);border:1px solid var(--border-hairline);color:var(--text-primary);padding:8px 12px;border-radius:var(--radius-sm)">
          ${state.browsers
            .map(
              (b) =>
                `<option value="${escapeHtml(b.id)}" ${b.id === selectedId ? 'selected' : ''}>${escapeHtml(b.name)} (${escapeHtml(
                  b.id
                )})</option>`
            )
            .join('')}
        </select>
      </div>
    </div>

    <section class="kpi-grid" style="grid-template-columns: repeat(4, minmax(0, 1fr))">
      <div class="kpi-card">
        <div class="kpi-label">Total Storage</div>
        <div class="kpi-value">${formatBytes(st.totalBytes)}</div>
        <div class="kpi-sub mono" style="font-size:11px;overflow:hidden;text-overflow:ellipsis">${escapeHtml(st.rootDir)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Profile Data</div>
        <div class="kpi-value">${formatBytes(st.profileBytes)}</div>
        <div class="kpi-sub">Cookies, localStorage, IndexedDB, history</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Disk Cache</div>
        <div class="kpi-value">${formatBytes(st.cacheBytes)}</div>
        <div class="kpi-sub">Isolated HTTP &amp; code cache</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Downloads Folder</div>
        <div class="kpi-value">${formatBytes(st.downloadsBytes)}</div>
        <div class="kpi-sub">${st.downloadFiles?.length || 0} stored file(s)</div>
      </div>
    </section>

    <div class="panel">
      <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between">
        <div style="display:flex;flex-wrap:wrap;gap:8px">
          <button type="button" class="btn btn-secondary btn-sm" id="st-clear-cache">Clear Cache</button>
          <button type="button" class="btn btn-secondary btn-sm" id="st-clear-history">Clear History</button>
          <button type="button" class="btn btn-secondary btn-sm" id="st-clear-cookies">Clear Cookies</button>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:8px">
          <button type="button" class="btn btn-primary btn-sm" id="st-backup-btn">Backup Profile</button>
          <button type="button" class="btn btn-secondary btn-sm" id="st-export-btn">Export Profile (.zip)</button>
          <label class="btn btn-secondary btn-sm" style="cursor:pointer">
            Import Profile (.zip)
            <input type="file" id="st-import-file" accept=".zip" class="hidden" />
          </label>
        </div>
      </div>
    </div>

    <div class="panel">
      <h4 style="margin:0 0 12px;font-family:var(--font-display)">Saved Backups (${backups.length})</h4>
      <div class="data-table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Archive Filename</th>
              <th class="text-right">Size</th>
              <th>Created</th>
              <th class="text-right">Action</th>
            </tr>
          </thead>
          <tbody>
            ${
              backups.length === 0
                ? `<tr><td colspan="4" style="color:var(--text-muted)">No backups created for this profile yet.</td></tr>`
                : backups
                    .map(
                      (bk) => `
                  <tr>
                    <td class="mono">${escapeHtml(bk.filename)}</td>
                    <td class="text-right tabular">${formatBytes(bk.size_bytes)}</td>
                    <td>${escapeHtml(new Date(bk.created_at).toLocaleString())}</td>
                    <td class="text-right">
                      <button type="button" class="btn btn-secondary btn-xs" data-restore-backup="${escapeHtml(bk.id)}">Restore</button>
                    </td>
                  </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>
    </div>

    <div class="panel">
      <h4 style="margin:0 0 12px;font-family:var(--font-display)">Live Session Cookies (${data.cookiesCount ?? 0})</h4>
      <div class="data-table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Domain</th>
              <th>Name</th>
              <th>Path</th>
              <th>Security</th>
            </tr>
          </thead>
          <tbody>
            ${
              cookies.length === 0
                ? `<tr><td colspan="4" style="color:var(--text-muted)">Launch this browser and visit sites to inspect live cookies.</td></tr>`
                : cookies
                    .map(
                      (c) => `
                  <tr>
                    <td class="mono">${escapeHtml(c.domain)}</td>
                    <td class="mono">${escapeHtml(c.name)}</td>
                    <td class="mono">${escapeHtml(c.path)}</td>
                    <td style="color:var(--text-secondary)">${c.httpOnly ? 'HttpOnly ' : ''}${c.secure ? 'Secure' : 'Standard'}</td>
                  </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>
    </div>
  `;

  document.getElementById('storage-browser-select').addEventListener('change', (e) => {
    loadStorageInspector(e.target.value);
  });

  const clearAction = async (target) => {
    try {
      await apiRequest(`/api/browsers/${selectedId}/storage/clear`, {
        method: 'POST',
        body: JSON.stringify({ target })
      });
      showToast(`Cleared ${target} for ${selectedId}.`, 'success');
      await refreshBrowsersOnly();
      await loadStorageInspector(selectedId);
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  document.getElementById('st-clear-cache').addEventListener('click', () => clearAction('cache'));
  document.getElementById('st-clear-history').addEventListener('click', () => clearAction('history'));
  document.getElementById('st-clear-cookies').addEventListener('click', () => clearAction('cookies'));

  document.getElementById('st-backup-btn').addEventListener('click', async () => {
    try {
      await apiRequest(`/api/browsers/${selectedId}/backup`, { method: 'POST' });
      showToast('Profile backup archive created.', 'success');
      await loadStorageInspector(selectedId);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('st-export-btn').addEventListener('click', async () => {
    try {
      await apiDownloadFile(`/api/browsers/${selectedId}/export`, `${selectedId}-profile.zip`);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('st-import-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const formData = new FormData();
    formData.append('archive', file);
    try {
      await apiRequest(`/api/browsers/${selectedId}/restore`, {
        method: 'POST',
        body: formData
      });
      showToast('Imported and restored profile archive.', 'success');
      await refreshBrowsersOnly();
      await loadStorageInspector(selectedId);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      e.target.value = '';
    }
  });

  mainContent.querySelectorAll('[data-restore-backup]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const backupId = btn.getAttribute('data-restore-backup');
      try {
        await apiRequest(`/api/browsers/${selectedId}/restore`, {
          method: 'POST',
          body: JSON.stringify({ backupId })
        });
        showToast('Restored browser profile from backup.', 'success');
        await refreshBrowsersOnly();
        await loadStorageInspector(selectedId);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

function renderDownloadsView() {
  mainContent.innerHTML = `
    <div class="section-header">
      <div>
        <h3 class="section-title">Downloads (${state.downloads.length})</h3>
        <p class="section-desc">Files downloaded inside isolated browser instances are quarantined per profile.</p>
      </div>
    </div>
    <div class="panel">
      <div class="data-table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Filename</th>
              <th>Browser</th>
              <th class="text-right">Size</th>
              <th>Downloaded</th>
              <th class="text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${
              state.downloads.length === 0
                ? `<tr><td colspan="5" style="text-align:center;color:var(--text-muted)">No files downloaded yet.</td></tr>`
                : state.downloads
                    .map(
                      (d) => `
                  <tr>
                    <td class="mono">${escapeHtml(d.filename)}</td>
                    <td>${escapeHtml(d.browser_name || d.browser_id)}</td>
                    <td class="text-right tabular">${formatBytes(d.size_bytes)}</td>
                    <td>${escapeHtml(new Date(d.created_at).toLocaleString())}</td>
                    <td class="text-right">
                      <div style="display:inline-flex;gap:6px">
                        <button type="button" class="btn btn-secondary btn-xs" data-dl-file="${escapeHtml(d.id)}" data-dl-name="${escapeHtml(
                        d.filename
                      )}">Download</button>
                        <button type="button" class="btn btn-danger btn-xs" data-dl-delete="${escapeHtml(d.id)}">Delete</button>
                      </div>
                    </td>
                  </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>
    </div>
  `;

  mainContent.querySelectorAll('[data-dl-file]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-dl-file');
      const name = btn.getAttribute('data-dl-name');
      try {
        await apiDownloadFile(`/api/downloads/${id}/file`, name);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  mainContent.querySelectorAll('[data-dl-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-dl-delete');
      try {
        await apiRequest(`/api/downloads/${id}`, { method: 'DELETE' });
        showToast('Download deleted.', 'success');
        await refreshDownloadsOnly();
        renderCurrentView();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

function renderSettingsView() {
  const s = state.settings;
  mainContent.innerHTML = `
    <div class="section-header">
      <div>
        <h3 class="section-title">Platform Resource Governance &amp; Limits</h3>
        <p class="section-desc">Configure concurrent instance caps, memory thresholds, and idle session cleanup.</p>
      </div>
    </div>
    <div class="panel" style="max-width:720px">
      <form id="platform-settings-form" class="form-stack">
        <div class="form-grid-2">
          <div class="field-group">
            <label for="set-max-browsers">Maximum Concurrent Browsers</label>
            <input id="set-max-browsers" type="number" min="1" max="50" value="${escapeHtml(s.maxBrowsers ?? 6)}" />
          </div>
          <div class="field-group">
            <label for="set-max-ram">Default Max RAM per Browser (MB)</label>
            <input id="set-max-ram" type="number" min="256" max="8192" step="128" value="${escapeHtml(
              s.maxRamPerBrowserMb ?? 1024
            )}" />
          </div>
          <div class="field-group">
            <label for="set-max-cpu">Max CPU Allocation per Instance (%)</label>
            <input id="set-max-cpu" type="number" min="10" max="100" value="${escapeHtml(
              s.maxCpuPerContainerPercent ?? 80
            )}" />
          </div>
          <div class="field-group">
            <label for="set-idle-timeout">Auto-Stop Idle Sessions (Minutes)</label>
            <input id="set-idle-timeout" type="number" min="5" max="1440" value="${escapeHtml(s.idleTimeoutMinutes ?? 60)}" />
          </div>
          <div class="field-group">
            <label for="set-quality">Remote Stream JPEG Quality (30–95)</label>
            <input id="set-quality" type="number" min="30" max="95" value="${escapeHtml(s.screencastQuality ?? 78)}" />
          </div>
          <div class="field-group">
            <label for="set-home-url">Default New Browser Home URL</label>
            <input id="set-home-url" type="url" value="${escapeHtml(s.defaultHomeUrl || 'https://example.com')}" />
          </div>
        </div>
        <div style="display:flex;justify-content:flex-end">
          <button type="submit" class="btn btn-primary">Save Platform Settings</button>
        </div>
      </form>
    </div>
  `;

  document.getElementById('platform-settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const payload = {
        maxBrowsers: Number(document.getElementById('set-max-browsers').value),
        maxRamPerBrowserMb: Number(document.getElementById('set-max-ram').value),
        maxCpuPerContainerPercent: Number(document.getElementById('set-max-cpu').value),
        idleTimeoutMinutes: Number(document.getElementById('set-idle-timeout').value),
        screencastQuality: Number(document.getElementById('set-quality').value),
        defaultHomeUrl: document.getElementById('set-home-url').value.trim()
      };
      const res = await apiRequest('/api/system/settings', {
        method: 'PATCH',
        body: JSON.stringify(payload)
      });
      state.settings = res.settings;
      showToast('Platform resource settings saved.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

function renderMonitorHostValues() {
  const h = state.hostMetrics;
  const el = document.getElementById('monitor-host-grid');
  if (!el) return;
  el.innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">Host CPU Load</div>
      <div class="kpi-value">${h.cpuPercent ?? 0}%</div>
      <div class="kpi-sub">1m Load Avg: ${h.loadAvg1m ?? 0}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Host Memory</div>
      <div class="kpi-value">${h.usedRamMb ?? 0} MB</div>
      <div class="kpi-sub">of ${h.totalRamMb ?? 0} MB (${h.ramPercent ?? 0}%)</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Volume Disk Used</div>
      <div class="kpi-value">${formatBytes(h.diskUsedBytes ?? 0)}</div>
      <div class="kpi-sub">of ${formatBytes(h.diskTotalBytes ?? 0)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Control Plane RSS</div>
      <div class="kpi-value">${h.nodeHeapMb ?? 0} MB</div>
      <div class="kpi-sub">${escapeHtml(h.platform || 'linux')}</div>
    </div>
  `;
}

function renderMonitorView() {
  const running = state.browsers.filter((b) => b.status === 'running');
  mainContent.innerHTML = `
    <div class="section-header">
      <div>
        <h3 class="section-title">Real-Time System Monitor</h3>
        <p class="section-desc">Live OS process telemetry from Chromium instances and host kernel metrics.</p>
      </div>
    </div>
    <section id="monitor-host-grid" class="kpi-grid" style="grid-template-columns: repeat(4, minmax(0, 1fr))"></section>

    <div class="panel">
      <h4 style="margin:0 0 12px;font-family:var(--font-display)">Active Chromium Process Trees (${running.length})</h4>
      <div class="data-table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Instance</th>
              <th>PID(s)</th>
              <th class="text-right">Tabs</th>
              <th class="text-right">Viewers</th>
              <th class="text-right">CPU</th>
              <th class="text-right">RSS Memory</th>
            </tr>
          </thead>
          <tbody>
            ${
              running.length === 0
                ? `<tr><td colspan="6" style="color:var(--text-muted)">No active Chromium processes running.</td></tr>`
                : running
                    .map(
                      (b) => `
                  <tr>
                    <td>${escapeHtml(b.name)} <span class="mono" style="color:var(--text-muted)">(${escapeHtml(b.id)})</span></td>
                    <td class="mono">${escapeHtml((b.metrics?.pids || [b.pid]).filter(Boolean).join(', ') || '—')}</td>
                    <td class="text-right tabular">${b.metrics?.tabsCount ?? 0}</td>
                    <td class="text-right tabular">${b.metrics?.viewerCount ?? 0}</td>
                    <td class="text-right tabular">${b.metrics?.cpuPercent ?? 0}%</td>
                    <td class="text-right tabular">${b.metrics?.ramMb ?? 0} MB</td>
                  </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>
    </div>

    <div class="panel">
      <h4 style="margin:0 0 12px;font-family:var(--font-display)">Audit &amp; Lifecycle Log</h4>
      <div class="data-table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Timestamp</th>
              <th>Actor</th>
              <th>Action</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            ${state.auditLogs
              .map(
                (a) => `
              <tr>
                <td class="mono" style="font-size:12px;color:var(--text-secondary)">${escapeHtml(
                  new Date(a.created_at).toLocaleString()
                )}</td>
                <td>${escapeHtml(a.username || 'system')}</td>
                <td class="mono">${escapeHtml(a.action)}</td>
                <td style="color:var(--text-secondary)">${escapeHtml(a.details)}</td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
  renderMonitorHostValues();
}

// --- Card & Action Modals ---
function switchSidebarView(viewName) {
  state.currentView = viewName;
  document.querySelectorAll('.nav-item').forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-view') === viewName);
  });
  viewTitleEl.textContent = VIEW_TITLES[viewName] || 'Dashboard';
  if (viewName === 'storage' && state.selectedStorageBrowserId) {
    loadStorageInspector(state.selectedStorageBrowserId);
  } else {
    renderCurrentView();
  }
}

function bindCardAndFilterEvents() {
  mainContent.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filterStatus = btn.getAttribute('data-filter');
      renderCurrentView();
    });
  });

  mainContent.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.getAttribute('data-action');
      const id = btn.getAttribute('data-id');
      const browser = state.browsers.find((b) => b.id === id);
      if (!browser) return;

      try {
        if (action === 'launch') {
          btn.disabled = true;
          btn.textContent = 'Starting...';
          await apiRequest(`/api/browsers/${id}/start`, { method: 'POST' });
          await refreshBrowsersOnly();
          showToast(`Launched ${browser.name}.`, 'success');
        } else if (action === 'open') {
          viewer.open(browser);
        } else if (action === 'stop') {
          btn.disabled = true;
          await apiRequest(`/api/browsers/${id}/stop`, { method: 'POST' });
          await refreshBrowsersOnly();
          showToast(`Stopped ${browser.name}.`, 'success');
        } else if (action === 'restart') {
          btn.disabled = true;
          btn.textContent = 'Restarting...';
          await apiRequest(`/api/browsers/${id}/restart`, { method: 'POST' });
          await refreshBrowsersOnly();
          showToast(`Restarted ${browser.name} with persistent profile preserved.`, 'success');
        } else if (action === 'rename') {
          openRenameModal(browser);
        } else if (action === 'duplicate') {
          await apiRequest(`/api/browsers/${id}/duplicate`, { method: 'POST' });
          await refreshBrowsersOnly();
          showToast(`Duplicated ${browser.name} into a new isolated profile.`, 'success');
        } else if (action === 'settings') {
          openBrowserSettingsModal(browser);
        } else if (action === 'delete') {
          openDeleteModal(browser);
        }
      } catch (err) {
        showToast(err.message, 'error');
        await refreshBrowsersOnly();
      }
    });
  });
}

function buildBrowserFormFields(browser = null) {
  const b = browser || {
    name: '',
    executable_path: '',
    display_mode: 'desktop_novnc',
    resolution: '1920x1080',
    device_scale_factor: 1,
    language: 'en-US',
    locale: 'en-US',
    timezone: 'UTC',
    user_agent: '',
    javascript_enabled: true,
    cookies_enabled: true,
    proxy_mode: 'direct',
    proxy_server: '',
    proxy_username: '',
    proxy_password: '',
    home_url: state.settings.defaultHomeUrl || 'https://www.google.com',
    max_ram_mb: state.settings.maxRamPerBrowserMb || 1024,
    max_cpu_percent: state.settings.maxCpuPerContainerPercent || 80
  };

  const resList = state.presets.resolutions?.length
    ? state.presets.resolutions
    : ['1920x1080', '1600x900', '1366x768', '1280x720'];
  const locList = state.presets.locales?.length ? state.presets.locales : ['en-US', 'en-GB', 'en-IN'];
  const tzList = state.presets.timezones?.length
    ? state.presets.timezones
    : ['UTC', 'Asia/Kolkata', 'Europe/London', 'America/New_York'];

  return `
    <div class="form-grid-2">
      <div class="field-group">
        <label for="bf-name">Browser Name</label>
        <input id="bf-name" type="text" required value="${escapeHtml(b.name)}" placeholder="Marketing Ops Browser" />
      </div>
      <div class="field-group">
        <label for="bf-home">Startup / Home URL</label>
        <input id="bf-home" type="url" value="${escapeHtml(b.home_url)}" placeholder="https://www.google.com" />
      </div>
      <div class="field-group">
        <label for="bf-exec">Chromium Executable Path (optional)</label>
        <input id="bf-exec" type="text" value="${escapeHtml(b.executable_path || '')}" placeholder="Auto-detected Chromium binary" />
      </div>
      <div class="field-group">
        <label for="bf-display-mode">Viewer Streaming Engine</label>
        <select id="bf-display-mode">
          <option value="desktop_novnc" ${b.display_mode !== 'cdp_stream' ? 'selected' : ''}>Real Chromium GUI (X11 + noVNC)</option>
          <option value="cdp_stream" ${b.display_mode === 'cdp_stream' ? 'selected' : ''}>Headless CDP Stream (Fallback)</option>
        </select>
      </div>
      <div class="field-group">
        <label for="bf-res">Display Resolution</label>
        <select id="bf-res">
          ${resList
            .map((r) => `<option value="${escapeHtml(r)}" ${b.resolution === r ? 'selected' : ''}>${escapeHtml(r)}</option>`)
            .join('')}
        </select>
      </div>
      <div class="field-group">
        <label for="bf-scale">Device Scale Factor</label>
        <input id="bf-scale" type="number" step="0.25" min="0.5" max="3" value="${escapeHtml(b.device_scale_factor)}" />
      </div>
      <div class="field-group">
        <label for="bf-locale">Locale</label>
        <select id="bf-locale">
          ${locList
            .map((l) => `<option value="${escapeHtml(l)}" ${b.locale === l ? 'selected' : ''}>${escapeHtml(l)}</option>`)
            .join('')}
        </select>
      </div>
      <div class="field-group">
        <label for="bf-tz">Timezone</label>
        <select id="bf-tz">
          ${tzList
            .map((t) => `<option value="${escapeHtml(t)}" ${b.timezone === t ? 'selected' : ''}>${escapeHtml(t)}</option>`)
            .join('')}
        </select>
      </div>
      <div class="field-group">
        <label for="bf-lang">Accept-Language Header</label>
        <input id="bf-lang" type="text" value="${escapeHtml(b.language)}" placeholder="en-US" />
      </div>
      <div class="field-group">
        <label for="bf-ram">Memory Cap (MB)</label>
        <input id="bf-ram" type="number" min="256" max="8192" step="128" value="${escapeHtml(b.max_ram_mb)}" />
      </div>
    </div>

    <div class="field-group">
      <label for="bf-ua">Custom User-Agent (optional)</label>
      <input id="bf-ua" type="text" value="${escapeHtml(b.user_agent)}" placeholder="Leave blank for Chromium default" />
    </div>

    <div class="form-grid-2">
      <label class="checkbox-row">
        <input id="bf-js" type="checkbox" ${b.javascript_enabled ? 'checked' : ''} />
        <span>JavaScript Enabled</span>
      </label>
      <label class="checkbox-row">
        <input id="bf-cookies" type="checkbox" ${b.cookies_enabled ? 'checked' : ''} />
        <span>Cookies Enabled</span>
      </label>
    </div>

    <div class="form-grid-2">
      <div class="field-group">
        <label for="bf-proxy-mode">Network Routing</label>
        <select id="bf-proxy-mode">
          <option value="direct" ${b.proxy_mode === 'direct' ? 'selected' : ''}>Direct Connection</option>
          <option value="custom" ${b.proxy_mode === 'custom' ? 'selected' : ''}>Custom Proxy Server</option>
        </select>
      </div>
      <div class="field-group">
        <label for="bf-proxy-server">Proxy Server URL</label>
        <input id="bf-proxy-server" type="text" value="${escapeHtml(b.proxy_server)}" placeholder="http://proxy.host:8080" />
      </div>
      <div class="field-group">
        <label for="bf-proxy-user">Proxy Username</label>
        <input id="bf-proxy-user" type="text" value="${escapeHtml(b.proxy_username)}" />
      </div>
      <div class="field-group">
        <label for="bf-proxy-pass">Proxy Password</label>
        <input id="bf-proxy-pass" type="password" value="${escapeHtml(b.proxy_password)}" placeholder="Unchanged if masked" />
      </div>
    </div>
  `;
}

function collectBrowserFormPayload() {
  return {
    name: document.getElementById('bf-name').value.trim(),
    home_url: document.getElementById('bf-home').value.trim(),
    executable_path: document.getElementById('bf-exec').value.trim(),
    display_mode: document.getElementById('bf-display-mode').value,
    resolution: document.getElementById('bf-res').value,
    device_scale_factor: Number(document.getElementById('bf-scale').value) || 1,
    locale: document.getElementById('bf-locale').value,
    timezone: document.getElementById('bf-tz').value,
    language: document.getElementById('bf-lang').value.trim(),
    max_ram_mb: Number(document.getElementById('bf-ram').value) || 1024,
    user_agent: document.getElementById('bf-ua').value.trim(),
    javascript_enabled: document.getElementById('bf-js').checked,
    cookies_enabled: document.getElementById('bf-cookies').checked,
    proxy_mode: document.getElementById('bf-proxy-mode').value,
    proxy_server: document.getElementById('bf-proxy-server').value.trim(),
    proxy_username: document.getElementById('bf-proxy-user').value.trim(),
    proxy_password: document.getElementById('bf-proxy-pass').value
  };
}

function openImportChromiumModal(preset = {}) {
  const detectedList = state.detectedInfo?.browsers || [];
  openModal(
    'Import Chromium Browser',
    `
    <form id="import-chromium-form" class="form-stack">
      <div class="field-group">
        <label for="imp-name">Browser Instance Name</label>
        <input id="imp-name" type="text" required value="${escapeHtml(preset.name || 'Imported Chromium')}" />
      </div>
      <div class="field-group">
        <label for="imp-exec">Chromium / Chrome Executable Path</label>
        <input id="imp-exec" type="text" list="detected-exec-list" value="${escapeHtml(
          preset.executable_path || detectedList[0]?.executablePath || ''
        )}" placeholder="/usr/bin/chromium or /ms-playwright/.../chrome" />
        <datalist id="detected-exec-list">
          ${detectedList.map((b) => `<option value="${escapeHtml(b.executablePath)}">${escapeHtml(b.name)} (${escapeHtml(b.version)})</option>`).join('')}
        </datalist>
      </div>
      <div class="field-group">
        <label for="imp-dir">Existing Server User-Data / Profile Directory to Copy (optional)</label>
        <input id="imp-dir" type="text" value="${escapeHtml(preset.import_profile_dir || '')}" placeholder="/root/.config/chromium (copied safely into isolated profile)" />
      </div>
      <div class="field-group">
        <label for="imp-zip">Or Upload Zipped Chrome/Chromium Profile Archive (.zip, optional)</label>
        <input id="imp-zip" type="file" accept=".zip" />
      </div>
      <div class="form-grid-2">
        <div class="field-group">
          <label for="imp-res">Display Resolution</label>
          <select id="imp-res">
            <option value="1920x1080">1920x1080</option>
            <option value="1366x768">1366x768</option>
            <option value="1280x720">1280x720</option>
          </select>
        </div>
        <div class="field-group">
          <label for="imp-home">Startup URL</label>
          <input id="imp-home" type="url" value="https://www.google.com" />
        </div>
      </div>
      <p style="margin:0;font-size:12px;color:var(--text-muted)">
        Imported profiles are always copied into an isolated <span class="mono">/storage/profiles/&lt;id&gt;/</span> directory before launching.
      </p>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:6px">
        <button type="button" class="btn btn-secondary" id="modal-cancel-btn">Cancel</button>
        <button type="submit" class="btn btn-primary">Import &amp; Create Instance</button>
      </div>
    </form>
  `
  );
  document.getElementById('modal-cancel-btn').addEventListener('click', closeModal);
  document.getElementById('import-chromium-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const formData = new FormData();
    formData.append('name', document.getElementById('imp-name').value.trim());
    formData.append('executable_path', document.getElementById('imp-exec').value.trim());
    formData.append('import_profile_dir', document.getElementById('imp-dir').value.trim());
    formData.append('resolution', document.getElementById('imp-res').value);
    formData.append('home_url', document.getElementById('imp-home').value.trim());
    const zipFile = document.getElementById('imp-zip').files?.[0];
    if (zipFile) formData.append('archive', zipFile);

    try {
      const res = await apiRequest('/api/browsers/import', { method: 'POST', body: formData });
      closeModal();
      await refreshBrowsersOnly();
      showToast(`Imported ${res.browser.name} (${res.browser.id}).`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

function openImportProfileModal(targetBrowserId = '') {
  const options = state.browsers
    .map(
      (b) =>
        `<option value="${escapeHtml(b.id)}" ${b.id === targetBrowserId ? 'selected' : ''}>${escapeHtml(b.name)} (${escapeHtml(
          b.id
        )})</option>`
    )
    .join('');

  openModal(
    'Import Browser Profile into Isolated Directory',
    `
    <form id="import-profile-form" class="form-stack">
      <div class="field-group">
        <label for="ip-target">Target Browser Instance</label>
        <select id="ip-target">${options}</select>
      </div>
      <div class="field-group">
        <label for="ip-dir">Host User-Data Directory Path (optional)</label>
        <input id="ip-dir" type="text" placeholder="/home/user/.config/chromium" />
      </div>
      <div class="field-group">
        <label for="ip-zip">Or Upload Profile Archive (.zip)</label>
        <input id="ip-zip" type="file" accept=".zip" />
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px">
        <button type="button" class="btn btn-secondary" id="modal-cancel-btn">Cancel</button>
        <button type="submit" class="btn btn-primary">Copy &amp; Import Profile</button>
      </div>
    </form>
  `
  );
  document.getElementById('modal-cancel-btn').addEventListener('click', closeModal);
  document.getElementById('import-profile-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('ip-target').value;
    const formData = new FormData();
    const dir = document.getElementById('ip-dir').value.trim();
    if (dir) formData.append('import_profile_dir', dir);
    const file = document.getElementById('ip-zip').files?.[0];
    if (file) formData.append('archive', file);

    try {
      await apiRequest(`/api/browsers/${id}/import-profile`, { method: 'POST', body: formData });
      closeModal();
      await refreshBrowsersOnly();
      showToast(`Imported profile into ${id}.`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

function openExportProfileModal() {
  const options = state.browsers
    .map((b) => `<option value="${escapeHtml(b.id)}">${escapeHtml(b.name)} (${escapeHtml(b.id)})</option>`)
    .join('');
  openModal(
    'Export Browser Profile (.zip)',
    `
    <form id="export-profile-form" class="form-stack">
      <div class="field-group">
        <label for="ep-target">Select Browser Instance</label>
        <select id="ep-target">${options}</select>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px">
        <button type="button" class="btn btn-secondary" id="modal-cancel-btn">Cancel</button>
        <button type="submit" class="btn btn-primary">Download Profile Archive</button>
      </div>
    </form>
  `
  );
  document.getElementById('modal-cancel-btn').addEventListener('click', closeModal);
  document.getElementById('export-profile-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('ep-target').value;
    try {
      await apiDownloadFile(`/api/browsers/${id}/export`, `${id}-profile.zip`);
      closeModal();
      showToast(`Exported ${id} profile archive.`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

function openCreateBrowserModal() {
  openModal(
    'Create Isolated Browser Instance',
    `
    <form id="create-browser-form" class="form-stack">
      ${buildBrowserFormFields()}
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:8px">
        <button type="button" class="btn btn-secondary" id="modal-cancel-btn">Cancel</button>
        <button type="submit" class="btn btn-primary">Create Browser</button>
      </div>
    </form>
  `
  );
  document.getElementById('modal-cancel-btn').addEventListener('click', closeModal);
  document.getElementById('create-browser-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const payload = collectBrowserFormPayload();
      await apiRequest('/api/browsers', { method: 'POST', body: JSON.stringify(payload) });
      closeModal();
      await refreshBrowsersOnly();
      showToast(`Created ${payload.name}.`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

function openBrowserSettingsModal(browser) {
  openModal(
    `Environment Settings — ${browser.name}`,
    `
    <form id="edit-browser-form" class="form-stack">
      ${buildBrowserFormFields(browser)}
      <p style="margin:0;font-size:12px;color:var(--text-muted)">
        ${browser.status === 'running' ? 'Restart the browser instance after saving for launch-time display, locale, or proxy changes to take effect.' : 'Changes apply immediately on next launch.'}
      </p>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:6px">
        <button type="button" class="btn btn-secondary" id="modal-cancel-btn">Cancel</button>
        <button type="submit" class="btn btn-primary">Save Settings</button>
      </div>
    </form>
  `
  );
  document.getElementById('modal-cancel-btn').addEventListener('click', closeModal);
  document.getElementById('edit-browser-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const payload = collectBrowserFormPayload();
      await apiRequest(`/api/browsers/${browser.id}`, {
        method: 'PATCH',
        body: JSON.stringify(payload)
      });
      closeModal();
      await refreshBrowsersOnly();
      showToast(`Saved settings for ${payload.name}.`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

function openRenameModal(browser) {
  openModal(
    `Rename ${browser.name}`,
    `
    <form id="rename-browser-form" class="form-stack">
      <div class="field-group">
        <label for="rename-input">New Browser Name</label>
        <input id="rename-input" type="text" required value="${escapeHtml(browser.name)}" />
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px">
        <button type="button" class="btn btn-secondary" id="modal-cancel-btn">Cancel</button>
        <button type="submit" class="btn btn-primary">Rename</button>
      </div>
    </form>
  `
  );
  document.getElementById('modal-cancel-btn').addEventListener('click', closeModal);
  document.getElementById('rename-browser-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = document.getElementById('rename-input').value.trim();
    try {
      await apiRequest(`/api/browsers/${browser.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name })
      });
      closeModal();
      await refreshBrowsersOnly();
      showToast(`Renamed to ${name}.`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

function openDeleteModal(browser) {
  openModal(
    `Delete ${browser.name}?`,
    `
    <div class="form-stack">
      <p style="margin:0;color:var(--text-secondary)">
        Deleting <strong style="color:var(--text-primary)">${escapeHtml(browser.name)}</strong> (${escapeHtml(
    browser.id
  )}) stops its Chromium process and permanently erases its isolated profile, cookies, cache, and downloads directory.
      </p>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:8px">
        <button type="button" class="btn btn-secondary" id="modal-cancel-btn">Cancel</button>
        <button type="button" class="btn btn-danger" id="confirm-delete-btn">Delete Permanently</button>
      </div>
    </div>
  `
  );
  document.getElementById('modal-cancel-btn').addEventListener('click', closeModal);
  document.getElementById('confirm-delete-btn').addEventListener('click', async () => {
    try {
      await apiRequest(`/api/browsers/${browser.id}`, { method: 'DELETE' });
      closeModal();
      await refreshBrowsersOnly();
      showToast(`Deleted ${browser.name}.`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

initApp();
