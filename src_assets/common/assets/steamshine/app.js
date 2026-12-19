/**
 * @file app.js
 * @brief SteamShine browser client for the shared Sunshine Web facade.
 */

const app = document.querySelector('#app');
let csrfToken = '';
let pollTimer = null;
let terminalSocket = null;
let terminalInstance = null;
let terminalCleanup = null;
let administratorDialog = null;

/** @brief Escape arbitrary strings before putting them into a rendered template. */
function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[character]);
}

/** @brief Send one request to the SteamShine facade. */
function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body && !(options.body instanceof Blob)) headers.set('Content-Type', 'application/json');
  if (csrfToken) headers.set('X-SteamShine-CSRF-Token', csrfToken);
  return fetch(`/api/steamshine/v1${path}`, { credentials: 'same-origin', ...options, headers });
}

/** @brief Parse a JSON response and throw a safe message on failure. */
async function json(response) {
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.status === false) throw new Error(result.message || result.error || `Request failed (${response.status})`);
  return result;
}

/** @brief Stop any page-scoped background timers before rendering a new page. */
function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (terminalCleanup) {
    const cleanup = terminalCleanup;
    terminalCleanup = null;
    cleanup();
  }
}

/** @brief Show a transient toast message. */
function toast(message, kind = 'info') {
  let wrap = document.querySelector('.toast-wrap');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'toast-wrap';
    document.body.appendChild(wrap);
  }
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

/** @brief Show a confirmation modal for a destructive action. Resolves true/false. */
function confirmDialog({ title, message, confirmLabel = 'Confirm', danger = true }) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `<div class="modal" role="alertdialog"><h3>${escapeHtml(title)}</h3><p>${escapeHtml(message)}</p><div class="btn-row"><button class="btn-ghost" data-a="cancel">Cancel</button><button class="${danger ? 'btn-danger' : 'btn-primary'}" data-a="confirm">${escapeHtml(confirmLabel)}</button></div></div>`;
    document.body.appendChild(backdrop);
    const close = (value) => { backdrop.remove(); resolve(value); };
    backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(false); });
    backdrop.querySelector('[data-a="cancel"]').onclick = () => close(false);
    backdrop.querySelector('[data-a="confirm"]').onclick = () => close(true);
  });
}

/** @brief Authenticate the local administrator over HTTPS without retaining credentials. */
function authorizeManagement() {
  if (administratorDialog) return administratorDialog;
  administratorDialog = new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-labelledby="administrator-title"><h3 id="administrator-title">Administrator authentication</h3><p>Enter this host's administrator password to enable Decky management, GPU profiles, and storage recovery. The password is used for this request only and is not saved.</p><form id="administrator-form" class="stack" autocomplete="off"><label>Administrator password<input name="administrator_password" type="password" autocomplete="off" maxlength="1024" required></label><div class="notice" role="status"></div><div class="btn-row"><button type="button" class="btn-ghost" data-admin-cancel>Cancel</button><button type="submit" class="btn-primary">Authorize</button></div></form></div>`;
    document.body.appendChild(backdrop);
    const form = backdrop.querySelector('form');
    const field = form.elements.administrator_password;
    const cancel = backdrop.querySelector('[data-admin-cancel]');
    const submit = form.querySelector('[type="submit"]');
    const close = (result) => { field.value = ''; backdrop.remove(); resolve(result); };
    cancel.onclick = () => close(false);
    form.onsubmit = async (event) => {
      event.preventDefault();
      const body = JSON.stringify({ password: field.value });
      field.value = '';
      submit.disabled = true;
      cancel.disabled = true;
      form.querySelector('.notice').textContent = 'Authenticating…';
      try {
        await json(await api('/system/authorize', { method: 'POST', body }));
        close(true);
      } catch (error) {
        form.querySelector('.notice').textContent = error.message;
        submit.disabled = false;
        cancel.disabled = false;
        field.focus();
      }
    };
    field.focus();
  }).finally(() => { administratorDialog = null; });
  return administratorDialog;
}

/** @brief Retry a fixed management action after an explicit administrator-authentication challenge. */
async function managedApi(path, options = {}) {
  const response = await api(path, options);
  if (response.status !== 403) return response;
  const failure = await response.clone().json().catch(() => ({}));
  if (failure.code !== 'admin_authorization_required') return response;
  if (!await authorizeManagement()) throw new Error('Administrator authentication cancelled. No action was run.');
  return api(path, options);
}

/** @brief Inline icon set (stroke-based, 24x24 viewbox). */
const ICONS = {
  home: '<path d="M4 11.5 12 4l8 7.5"/><path d="M6 10v9h5v-5h2v5h5v-9"/>',
  activity: '<path d="M3 12h4l2 7 4-14 2 7h6"/>',
  grid: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
  sliders: '<path d="M5 5v6M5 15v4M12 5v3M12 12v7M19 5v10M19 19v0"/><circle cx="5" cy="12.5" r="1.7"/><circle cx="12" cy="9.5" r="1.7"/><circle cx="19" cy="16" r="1.7"/>',
  cpu: '<rect x="7" y="7" width="10" height="10" rx="1.5"/><rect x="10" y="10" width="4" height="4"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/>',
  addon: '<path d="M8 3h8v5h5v8h-5v5H8v-5H3V8h5z"/><path d="M10 8h4v8h-4z"/>',
  key: '<circle cx="8" cy="14.5" r="3.5"/><path d="M10.8 12 19 3.8M16 7l2.3 2.3M13.3 9.7 15.5 12"/>',
  users: '<circle cx="9" cy="8" r="3"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><circle cx="17.5" cy="9.5" r="2.3"/><path d="M15 20c0-2.4 1.3-4.5 3.2-5.4"/>',
  file: '<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4"/><path d="M9.5 12h6M9.5 15.5h6"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M13 15h4"/>',
  logout: '<path d="M15 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h9"/><path d="M10 12h11M17 8l4 4-4 4"/>',
  power: '<path d="M12 3v9"/><path d="M7.1 5.6a8 8 0 1 0 9.8 0"/>',
  restart: '<path d="M20 7v5h-5"/><path d="M19 12a7 7 0 1 0-1.7 4.6"/>',
  play: '<path d="M8 5.5v13l11-6.5z"/>',
  display: '<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M9 20h6M12 16.5V20"/>',
  gear: '<circle cx="12" cy="12" r="3.2"/><path d="M12 3v2.2M12 18.8V21M4.2 7.5l1.9 1.1M17.9 15.4l1.9 1.1M4.2 16.5l1.9-1.1M17.9 8.6l1.9-1.1"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  fan: '<circle cx="12" cy="12" r="2.2"/><path d="M12 9.8c0-3.2 1.6-5 3.4-5 1.5 0 2.4 1.2 2.4 2.4 0 1.9-2.6 2.6-5.8 2.6zM12 14.2c0 3.2-1.6 5-3.4 5-1.5 0-2.4-1.2-2.4-2.4 0-1.9 2.6-2.6 5.8-2.6zM9.8 12c-3.2 0-5-1.6-5-3.4 0-1.5 1.2-2.4 2.4-2.4 1.9 0 2.6 2.6 2.6 5.8zM14.2 12c3.2 0 5 1.6 5 3.4 0 1.5-1.2 2.4-2.4 2.4-1.9 0-2.6-2.6-2.6-5.8z"/>',
};

function icon(name, extraClass = '') {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" class="${extraClass}" aria-hidden="true">${ICONS[name] || ''}</svg>`;
}

const NAV = [
  { id: 'monitor', label: 'Monitor', icon: 'activity' },
  { id: 'stream', label: 'Stream', icon: 'play' },
  { id: 'applications', label: 'Apps', icon: 'grid' },
  { id: 'gpu', label: 'GPU', icon: 'cpu' },
  { id: 'addons', label: 'Addon', icon: 'addon' },
  { id: 'config', label: 'Display', icon: 'display' },
  { id: 'clients', label: 'Clients & PIN', icon: 'users' },
  { id: 'settings', label: 'Settings', icon: 'gear' },
  { id: 'diagnostics', label: 'Diagnostics', icon: 'file' },
  { id: 'terminal', label: 'Terminal', icon: 'terminal' },
];
const DEFAULT_PAGE = 'monitor';

/** @brief Build an inline SVG sparkline from a rolling value buffer. */
function sparkline(values, max = 100) {
  const w = 100;
  const h = 30;
  const pts = values
    .map((v, i) => {
      if (v == null) return null;
      const x = (i / Math.max(1, values.length - 1)) * w;
      const y = h - (Math.min(v, max) / max) * h;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .filter(Boolean)
    .join(' ');
  if (!pts) return '<div class="sparkline-empty"></div>';
  return `<svg class="sparkline" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><polygon points="0,${h} ${pts} ${w},${h}" fill="currentColor" opacity="0.12"/><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg>`;
}

/** @brief Tone class (chrome/amber/red) for a percentage-based reading. */
function toneFor(percent) {
  if (percent == null) return 'tone-neutral';
  if (percent >= 90) return 'tone-danger';
  if (percent >= 72) return 'tone-warn';
  return 'tone-neutral';
}

/** @brief Render one metric tile (label + value + sparkline + temp/fan sub-row). */
function metricTile({ label, value, percent, values, sub, temp, fan, max = 100, tone }) {
  const toneClass = tone ? `tone-${tone}` : toneFor(percent);
  return `<div class="metric-tile ${toneClass}">
    <div class="metric-tile-head"><span class="metric-label">${escapeHtml(label)}</span><span class="metric-value num">${value == null ? '—' : escapeHtml(value)}</span></div>
    ${sparkline(values || [], max)}
    <div class="metric-sub num">${sub ? `<span>${escapeHtml(sub)}</span>` : ''}${temp ? `<span class="metric-temp">${escapeHtml(temp)}</span>` : ''}${fan ? `<span class="fan">${icon('fan')}${escapeHtml(fan)} RPM</span>` : ''}</div>
  </div>`;
}

/** @brief Render the shared SteamShine shell around a page's content. */
function shell(content, { authenticated = false, activeId = '' } = {}) {
  if (!authenticated) {
    app.innerHTML = `<div class="shell unauth">${content}</div>`;
    return;
  }
  const navLinks = NAV.map((item) => `<a class="nav-link${item.id === activeId ? ' active' : ''}" href="/steamshine/${item.id}" data-nav="${item.id}">${icon(item.icon)}<span>${item.label}</span></a>`).join('');
  app.innerHTML = `<div class="shell">
    <header class="mobile-topbar">
      <img src="/steamshine/images/logo-mark-64.png" alt="SteamShine">
      <span class="mobile-brand-label">SteamShine</span>
      <div class="mobile-actions">
        <button id="mobile-shutdown" class="icon-btn" aria-label="Shut down PC" title="Shut down PC">${icon('power')}</button>
        <button id="mobile-restart" class="mobile-restart-btn" aria-label="Restart SteamShine" title="Restart SteamShine">${icon('restart')}<span>Restart</span></button>
        <button id="mobile-logout" class="icon-btn" aria-label="Log out" title="Log out">${icon('logout')}</button>
      </div>
    </header>
    <nav class="sidenav">
      <div class="brand"><img src="/steamshine/images/logo-mark-64.png" alt="SteamShine"><div class="brand-text"><h1>SteamShine</h1><p>Sunshine for SteamOS</p></div></div>
      ${navLinks}
      <div class="nav-spacer"></div>
      <div class="nav-foot">
        <button id="shutdown-pc" class="nav-link lifecycle-link">${icon('power')}<span>Shut down PC</span></button>
        <button id="restart-steamshine" class="nav-link lifecycle-link">${icon('restart')}<span>Restart SteamShine</span></button>
        <button id="logout" class="nav-link">${icon('logout')}<span>Log out</span></button>
      </div>
    </nav>
    <main class="main">${content}</main>
  </div>`;
  document.querySelectorAll('[data-nav]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); navigate(a.getAttribute('href')); }));
  document.querySelector('#logout')?.addEventListener('click', logout);
  document.querySelector('#mobile-logout')?.addEventListener('click', logout);
  document.querySelector('#shutdown-pc')?.addEventListener('click', () => lifecycleAction('shutdown'));
  document.querySelector('#restart-steamshine')?.addEventListener('click', () => lifecycleAction('restart'));
  document.querySelector('#mobile-shutdown')?.addEventListener('click', () => lifecycleAction('shutdown'));
  document.querySelector('#mobile-restart')?.addEventListener('click', () => lifecycleAction('restart'));
}

/** @brief Redirect to a SteamShine route. */
function navigate(path) { history.pushState({}, '', path); render().catch(showError); }

/** @brief Render a safe error state. */
function showError(error) {
  stopPolling();
  shell(`<div class="auth-card"><div class="brand"><img src="/steamshine/images/logo-mark-64.png" alt="SteamShine"><div class="brand-text"><h1>SteamShine is unavailable</h1></div></div><p class="notice error">${escapeHtml(error.message || error)}</p><button id="retry" class="btn-primary">Try again</button></div>`);
  document.querySelector('#retry').onclick = () => render().catch(showError);
}

/** @brief Render the initial credential setup view. */
function renderSetup() {
  shell(`<div class="auth-card">
    <div class="brand"><img src="/steamshine/images/logo-mark-64.png" alt="SteamShine"><div class="brand-text"><h1>Create shared credentials</h1><p>These credentials also work in the Sunshine Web UI.</p></div></div>
    <form id="setup">
      <label>Username<input name="username" maxlength="64" required autocomplete="username"></label>
      <label>Password<input name="password" type="password" required autocomplete="new-password"></label>
      <label>Confirm password<input name="confirm_password" type="password" required autocomplete="new-password"></label>
      <button class="btn-primary">Create credentials</button>
      <div class="notice"></div>
    </form></div>`);
  document.querySelector('#setup').onsubmit = async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try { await json(await api('/setup/credentials', { method: 'POST', body: JSON.stringify(Object.fromEntries(form)) })); navigate('/steamshine/login'); }
    catch (error) { backdrop.querySelector('.notice').textContent = error.message; }
  };
}

/** @brief Render the login view. */
function renderLogin() {
  shell(`<div class="auth-card">
    <div class="brand"><img src="/steamshine/images/logo-mark-64.png" alt="SteamShine"><div class="brand-text"><h1>Sign in</h1></div></div>
    <form id="login">
      <label>Username<input name="username" required autocomplete="username"></label>
      <label>Password<input name="password" type="password" required autocomplete="current-password"></label>
      <button class="btn-primary">Sign in</button>
      <div class="notice"></div>
    </form>
    <p class="auth-foot"><a href="/sunshine/">Open the Sunshine Web UI</a></p>
    </div>`);
  document.querySelector('#login').onsubmit = async (event) => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('button[type="submit"], button:not([type])');
    const notice = event.currentTarget.querySelector('.notice');
    button.disabled = true;
    notice.textContent = '';
    notice.className = 'notice';
    try {
      await json(await api('/auth/login', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))) }));
      window.location.assign(`/steamshine/${DEFAULT_PAGE}`);
    } catch (error) {
      notice.textContent = error.message;
      notice.className = 'notice error';
      button.disabled = false;
    }
  };
}

/** @brief Render an authenticated page for the current path. */
async function renderAuthenticated(session) {
  csrfToken = session.csrf_token;
  stopPolling();
  const page = location.pathname.split('/').filter(Boolean)[1] || DEFAULT_PAGE;
  const renderers = {
    pairing: renderClients,
    config: renderVirtualDisplayConfig,
    clients: renderClients,
    settings: renderSettings,
    monitor: renderMonitor,
    stream: renderStream,
    applications: renderApplications,
    gpu: renderGpu,
    addons: renderAddons,
    diagnostics: renderDiagnostics,
    terminal: renderTerminal,
  };
  return (renderers[page] || renderMonitor)(session);
}

/** @brief Render the PC monitor: CPU/RAM/GPU/VRAM metric tiles, core bars, GPU detail. */
async function renderMonitor() {
  const history = { cpu: [], ram: [], gpu: [], vram: [] };
  shell(`<div class="page-header"><div><h2>Monitor</h2><p>Live system telemetry, refreshed every 2 seconds.</p></div></div>
    <div id="monitor-root" class="stack"><div class="empty">Loading…</div></div>`, { authenticated: true, activeId: 'monitor' });

  const renderOnce = async () => {
    let m;
    try { m = await json(await api('/system/metrics')); } catch (error) { return; }
    const root = document.querySelector('#monitor-root');
    if (!root) return;
    history.cpu.push(m.cpu.percent); if (history.cpu.length > 60) history.cpu.shift();
    history.ram.push(m.memory.percent); if (history.ram.length > 60) history.ram.shift();
    history.gpu.push(m.gpu?.utilization_percent ?? null); if (history.gpu.length > 60) history.gpu.shift();
    const vramPct = m.gpu?.vram_used_bytes != null && m.gpu.vram_total_bytes ? (m.gpu.vram_used_bytes / m.gpu.vram_total_bytes) * 100 : null;
    history.vram.push(vramPct); if (history.vram.length > 60) history.vram.shift();

    const gb = (bytes) => (bytes / 1024 ** 3).toFixed(1);
    const tiles = [
      metricTile({ label: 'CPU', value: `${m.cpu.percent.toFixed(0)}%`, percent: m.cpu.percent, values: history.cpu, temp: m.cpu.temperature_c != null ? `${m.cpu.temperature_c.toFixed(0)}°C` : undefined }),
      metricTile({ label: 'RAM', value: `${m.memory.percent.toFixed(0)}%`, percent: m.memory.percent, values: history.ram, sub: `${gb(m.memory.used)} / ${gb(m.memory.total)} GB` }),
      metricTile({ label: 'GPU', value: m.gpu ? `${(m.gpu.utilization_percent ?? 0).toFixed(0)}%` : 'N/A', percent: m.gpu?.utilization_percent ?? null, values: history.gpu, temp: m.gpu?.temperature_c != null ? `${m.gpu.temperature_c.toFixed(0)}°C` : undefined, fan: m.gpu?.fan_rpm != null ? `${m.gpu.fan_rpm}` : undefined }),
      metricTile({ label: 'VRAM', value: vramPct != null ? `${vramPct.toFixed(0)}%` : 'N/A', percent: vramPct, values: history.vram, sub: vramPct != null ? `${gb(m.gpu.vram_used_bytes)} / ${gb(m.gpu.vram_total_bytes)} GB` : undefined }),
    ].join('');

    const coreBars = (m.cpu.per_cpu || []).map((p) => `<div class="core-bar${p >= 90 ? ' hot' : ''}" title="${p.toFixed(0)}%"><span style="height:${p}%"></span></div>`).join('');

    const selectedCapStatus = m.gpu?.selected_power_cap_watts != null
      ? `<div class="row"><span class="k">Selected profile limit</span><span class="v num">${m.gpu.selected_power_cap_watts.toFixed(0)} W <span class="badge ${m.gpu.selected_power_cap_applied ? 'badge-ok' : 'badge-warn'}">${m.gpu.selected_power_cap_applied === true ? 'applied' : m.gpu.selected_power_cap_applied === false ? 'NOT APPLIED' : 'reading unavailable'}</span></span></div>`
      : '';
    const gpuSection = m.gpu ? `<div class="section"><h3>GPU — ${escapeHtml(m.gpu.name)}</h3><div class="rows">
        <div class="row"><span class="k">Hotspot</span><span class="v num">${m.gpu.hotspot_c != null ? `${m.gpu.hotspot_c.toFixed(0)}°C` : 'N/A'}</span></div>
        <div class="row"><span class="k">Power draw / cap</span><span class="v num">${m.gpu.power_watts != null ? `${m.gpu.power_watts.toFixed(0)} W${m.gpu.power_cap_watts ? ` / ${m.gpu.power_cap_watts.toFixed(0)} W` : ''}` : 'N/A'}</span></div>
        ${selectedCapStatus}
        <div class="row"><span class="k">Fan</span><span class="v num">${m.gpu.fan_rpm != null ? `${m.gpu.fan_rpm} RPM` : 'N/A'}</span></div>
      </div></div>` : '<div class="empty">No AMD GPU detected on this host.</div>';

    root.innerHTML = `<div class="grid">${tiles}</div>
      <div class="section"><h3>CPU cores</h3><div class="core-bars">${coreBars}</div>
        <div class="rows" style="margin-top:.7rem"><div class="row"><span class="k">Load average</span><span class="v num">${(m.cpu.load || []).map((l) => l.toFixed(2)).join(' / ')}</span></div><div class="row"><span class="k">Uptime</span><span class="v num">${formatUptime(m.uptime_seconds)}</span></div></div>
      </div>
      ${gpuSection}`;
  };
  await renderOnce();
  pollTimer = setInterval(renderOnce, 2000);
}

function formatUptime(seconds) {
  if (seconds == null) return '—';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** @brief Render structured startup, desktop, Gamescope, Moonlight, and Terminal diagnostics. */
async function renderDiagnostics() {
  let snapshot = null;
  let selectedSeverity = 'all';
  shell(`<div class="page-header"><div><h2>Diagnostics</h2><p>Bounded service, action, and connection evidence for troubleshooting or sharing with Codex.</p></div><div class="btn-row"><button id="reset-diagnostics" class="btn-danger">Reset history</button><button id="copy-diagnostics" class="btn-ghost">Copy JSON</button><button id="refresh-diagnostics" class="btn-primary">Refresh</button></div></div>
    <div id="diagnostics-root" class="stack"><div class="empty">Loading…</div></div>`, { authenticated: true, activeId: 'diagnostics' });

  const draw = () => {
    const root = document.querySelector('#diagnostics-root');
    if (!root || !snapshot) return;
    const counts = snapshot.log?.counts || {};
    const entries = (snapshot.log?.entries || []).filter((entry) => selectedSeverity === 'all' || entry.severity === selectedSeverity);
    const virtual = snapshot.status?.virtual_display || snapshot.status || {};
    const filters = ['all', 'fatal', 'error', 'warning', 'info'].map((severity) => `<button class="diagnostic-filter${severity === selectedSeverity ? ' active' : ''}" data-severity="${severity}">${severity === 'all' ? 'All' : `${severity} (${counts[severity] || 0})`}</button>`).join('');
    const rows = entries.slice().reverse().map((entry) => `<div class="diagnostic-entry severity-${escapeHtml(entry.severity)}">
      <div class="diagnostic-meta"><span class="badge">${escapeHtml(entry.severity)}</span><span>${escapeHtml(entry.component)}</span><time>${escapeHtml(entry.timestamp)}</time></div>
      <pre>${escapeHtml(entry.message)}</pre>
    </div>`).join('');
    const actionRows = (snapshot.actions || []).slice().reverse().map((action) => `<div class="diagnostic-action">
      <time>${escapeHtml(action.timestamp)}</time><span class="badge">${escapeHtml(action.method)}</span><code>${escapeHtml(action.path)}</code>
    </div>`).join('');
    const operationRows = (snapshot.operation_timeline || []).slice().reverse().map((operation) => `<div class="diagnostic-entry severity-${escapeHtml(operation.severity)}">
      <div class="diagnostic-meta"><span class="badge">${escapeHtml(operation.severity)}</span><span>${escapeHtml(operation.component)}</span><time>${escapeHtml(operation.timestamp)}</time></div>
      <pre>${escapeHtml(operation.message)}</pre>
    </div>`).join('');
    root.innerHTML = `<div class="grid diagnostics-summary">
        <div class="metric-tile tone-danger"><div class="metric-label">Errors</div><div class="metric-value num">${(counts.error || 0) + (counts.fatal || 0)}</div></div>
        <div class="metric-tile tone-warn"><div class="metric-label">Warnings</div><div class="metric-value num">${counts.warning || 0}</div></div>
        <div class="metric-tile"><div class="metric-label">Sessions retained</div><div class="metric-value num">${snapshot.recent_sessions?.length || 0}</div></div>
        <div class="metric-tile"><div class="metric-label">Virtual session</div><div class="metric-value diagnostic-state">${escapeHtml(virtual.state || virtual.virtual_display_state || snapshot.status?.virtual_display_state || 'Idle')}</div></div>
      </div>
      <div class="section"><div class="diagnostic-toolbar"><h3>Service log</h3><div class="diagnostic-filters">${filters}</div></div>
        <div class="diagnostic-list">${rows || '<div class="empty">No matching log entries.</div>'}</div>
      </div>
      <details class="section" ${actionRows ? 'open' : ''}><summary>Recent Web actions (${snapshot.actions?.length || 0})</summary>
        <div class="diagnostic-actions">${actionRows || '<div class="empty">No actions since the last reset.</div>'}</div>
      </details>
      <details class="section" ${operationRows ? 'open' : ''}><summary>Startup and display operation timeline (${snapshot.operation_timeline?.length || 0})</summary>
        <div class="diagnostic-list">${operationRows || '<div class="empty">No lifecycle operations recorded.</div>'}</div>
      </details>
      <details class="section"><summary>Raw bounded log</summary><pre class="diagnostic-raw">${escapeHtml(snapshot.log?.content || '')}</pre></details>`;
    root.querySelectorAll('[data-severity]').forEach((button) => button.addEventListener('click', () => {
      selectedSeverity = button.dataset.severity;
      draw();
    }));
  };

  const load = async () => {
    snapshot = await json(await api('/diagnostics'));
    draw();
  };
  document.querySelector('#refresh-diagnostics').onclick = () => load().catch((error) => toast(error.message, 'error'));
  document.querySelector('#reset-diagnostics').onclick = async () => {
    if (!await confirmDialog({ title: 'Reset diagnostic history', message: 'Hide prior service logs and permanently remove completed session reports?', confirmLabel: 'Reset history' })) return;
    try {
      await json(await api('/diagnostics/reset', { method: 'POST', body: '{}' }));
      selectedSeverity = 'all';
      await load();
      toast('Diagnostic history reset.', 'ok');
    } catch (error) { toast(error.message, 'error'); }
  };
  document.querySelector('#copy-diagnostics').onclick = async () => {
    if (!snapshot) return;
    try { await navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2)); toast('Diagnostic JSON copied.', 'ok'); }
    catch { toast('Clipboard access is unavailable.', 'error'); }
  };
  await load();
}

/** @brief Format a rational frame rate as a short decimal without trailing zeros. */
function formatRate(rate) {
  const numerator = Number(rate?.numerator) || 0;
  const denominator = Number(rate?.denominator) || 0;
  if (!numerator || !denominator) return null;
  const value = numerator / denominator;
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0$/, '');
}

/** @brief Format a geometry object as "1920 × 1080 @ 60". */
function formatGeometry(geometry) {
  const width = Number(geometry?.width) || 0;
  const height = Number(geometry?.height) || 0;
  if (!width || !height) return null;
  const rate = formatRate(geometry.frame_rate);
  return `${width} × ${height}${rate ? ` @ ${rate}` : ''}`;
}

/** @brief Format a bit rate given in bits per second as Mbps. */
function formatMbps(bitsPerSecond) {
  const value = Number(bitsPerSecond) || 0;
  if (value <= 0) return null;
  return `${(value / 1e6).toFixed(value < 1e7 ? 1 : 0)} Mbps`;
}

/** @brief Build one label/value row, dropping rows whose value is unknown. */
function specRow(label, value) {
  if (value == null || value === '') return '';
  return `<div class="row"><span class="k">${escapeHtml(label)}</span><span class="v num">${escapeHtml(value)}</span></div>`;
}

/** @brief Human wording for the capture source a stream is running on. */
const SOURCE_LABELS = {
  owned_private: 'SteamShine private session',
  existing_gamescope: 'Steam Game Mode session',
  physical: 'Attached display',
  retained_owned: 'Retained private session',
};

/** @brief Human wording for the adaptive-bitrate congestion state. */
const CONGESTION_LABELS = {
  clean: { text: 'Stable', tone: 'ok' },
  warning: { text: 'Easing off', tone: 'warn' },
  congested: { text: 'Congested', tone: 'danger' },
  recovering: { text: 'Recovering', tone: 'warn' },
  unknown: { text: 'Measuring', tone: 'idle' },
};

/** @brief Turn a stable snake_case diagnostics reason into readable prose. */
function humanizeReason(reason) {
  return String(reason || '').replaceAll('_', ' ').replace(/^./, (character) => character.toUpperCase());
}

/** @brief Format a byte count for recording capacity and completed-file rows. */
function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let scaled = value / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && scaled >= 1024; index += 1) { scaled /= 1024; unit = units[index]; }
  return `${scaled.toFixed(scaled >= 10 ? 1 : 2)} ${unit}`;
}

/** @brief Render the idle banner shown while no client is streaming. */
function streamIdleBanner(status) {
  const encoder = status?.encoder ? `${status.encoder} encoder ready` : 'Encoder ready';
  return `<div class="stream-banner idle">
    <span class="status-dot dot-idle"></span>
    <div class="stream-banner-text"><strong>No client is streaming</strong><span>${escapeHtml(encoder)} — start a stream from Moonlight and this page fills in.</span></div>
  </div>`;
}

/** @brief Render the live banner naming the geometry, codec, and link state. */
function streamLiveBanner(state, congestionState) {
  const geometry = formatGeometry(state.active?.encode_geometry) || formatGeometry(state.selected?.encode_geometry) || formatGeometry(state.requested?.stream_geometry);
  const codec = (state.active?.codec_name || state.selected?.codec_name || '').toUpperCase();
  const range = state.active?.color?.hdr_active ? 'HDR10' : 'SDR';
  const summary = [geometry, codec, range].filter(Boolean).join('  ·  ');
  const congestion = CONGESTION_LABELS[congestionState] || CONGESTION_LABELS.unknown;
  return `<div class="stream-banner live">
    <span class="status-dot dot-ok"></span>
    <div class="stream-banner-text"><strong>Streaming now</strong><span>${escapeHtml(summary || 'Negotiating…')}</span></div>
    <span class="badge${congestion.tone === 'idle' ? '' : ` badge-${congestion.tone}`}">${escapeHtml(congestion.text)}</span>
  </div>`;
}

/** @brief Render the four headline tiles for an active stream. */
function streamTiles(state, adaptive, history) {
  const observed = state.observed || {};
  const actualMbps = (Number(observed.actual_bitrate_bps) || 0) / 1e6;
  const targetMbps = (Number(observed.target_bitrate_bps) || 0) / 1e6;
  const encodeFps = Number(observed.encode_fps) || 0;
  const sourceFps = Number(observed.source_fps) || 0;
  const latency = Number(observed.network_age_p99_ms) || 0;
  const lost = Number(adaptive.lost_packets) || 0;

  const lossDelta = Math.max(0, lost - history.lastLost);
  history.lastLost = lost;
  history.bitrate.push(actualMbps);
  history.fps.push(encodeFps);
  history.latency.push(latency);
  history.loss.push(lossDelta);
  ['bitrate', 'fps', 'latency', 'loss'].forEach((name) => { if (history[name].length > 60) history[name].shift(); });

  const latencyTone = latency >= 60 ? 'danger' : latency >= 30 ? 'warn' : 'ok';
  const lossTone = lossDelta > 0 ? 'warn' : 'ok';

  return `<div class="grid">
    ${metricTile({
      label: 'Bitrate',
      value: formatMbps(observed.actual_bitrate_bps),
      values: history.bitrate,
      max: Math.max(targetMbps, ...history.bitrate, 1) * 1.15,
      sub: targetMbps ? `target ${targetMbps.toFixed(targetMbps < 10 ? 1 : 0)} Mbps` : undefined,
      tone: 'neutral',
    })}
    ${metricTile({
      label: 'Frame rate',
      value: encodeFps ? `${encodeFps.toFixed(0)} fps` : null,
      values: history.fps,
      max: Math.max(sourceFps, ...history.fps, 1) * 1.15,
      sub: sourceFps ? `source ${sourceFps.toFixed(0)} fps` : undefined,
      tone: 'neutral',
    })}
    ${metricTile({
      label: 'Network latency',
      value: latency ? `${latency.toFixed(0)} ms` : null,
      values: history.latency,
      max: Math.max(60, ...history.latency),
      sub: observed.encode_age_p99_ms ? `encode ${Number(observed.encode_age_p99_ms).toFixed(0)} ms p99` : undefined,
      tone: latencyTone,
    })}
    ${metricTile({
      label: 'Packets lost',
      value: String(lost),
      values: history.loss,
      max: Math.max(4, ...history.loss),
      sub: lossDelta > 0 ? `+${lossDelta} in the last 2 s` : 'none in the last 2 s',
      tone: lossTone,
    })}
  </div>`;
}

/** @brief Render what the client receives and how well the link is holding up. */
function streamDetailSections(state, adaptive) {
  const selected = state.selected || {};
  const active = state.active || {};
  const requested = state.requested || {};
  const observed = state.observed || {};
  const color = active.color || selected.color || {};
  const codec = (active.codec_name || selected.codec_name || '').toUpperCase();
  const profile = active.profile || selected.profile || '';
  const encoder = active.backend || selected.backend || '';
  const requestedGeometry = formatGeometry(requested.stream_geometry);
  const deliveredGeometry = formatGeometry(active.encode_geometry) || formatGeometry(selected.encode_geometry);

  const delivering = [
    specRow('Client', requested.client_id),
    specRow('Delivered', deliveredGeometry),
    requestedGeometry && requestedGeometry !== deliveredGeometry ? specRow('Client asked for', requestedGeometry) : '',
    specRow('Codec', codec ? `${codec}${profile ? ` · ${profile}` : ''}` : null),
    specRow('Dynamic range', color.hdr_active ? 'HDR10' : color.hdr_selected ? 'HDR10 selected, not active' : 'SDR'),
    specRow('Colour', color.bit_depth ? `${color.bit_depth}-bit${color.colorspace ? ` · ${color.colorspace}` : ''}` : null),
    specRow('Captured from', SOURCE_LABELS[selected.source_origin] || selected.source_origin),
    specRow('Encoder', encoder ? `${encoder}${active.render_node ? ` · ${active.render_node}` : ''}` : null),
  ].join('');

  const congestion = CONGESTION_LABELS[adaptive.state] || CONGESTION_LABELS.unknown;
  const mbps = (kbps) => (Number(kbps) ? `${(Number(kbps) / 1000).toFixed(1)} Mbps` : null);
  const quality = [
    specRow('Link', congestion.text),
    specRow('Bitrate target', mbps(adaptive.target_kbps) || formatMbps(observed.target_bitrate_bps)),
    specRow('Bitrate ceiling', mbps(adaptive.maximum_kbps)),
    specRow('Learned for next session', mbps(adaptive.learned_next_kbps)),
    specRow('Bitrate adjustments', adaptive.enabled ? `${Number(adaptive.updates_applied) || 0} applied` : 'Adaptive bitrate off'),
    specRow('Frames waiting', `${Number(observed.capture_queue_frames) || 0} capture · ${Number(observed.encoder_queue_frames) || 0} encode · ${Number(observed.network_queue_frames) || 0} network`),
    specRow('Capture age p99', observed.capture_age_p99_ms ? `${Number(observed.capture_age_p99_ms).toFixed(0)} ms` : null),
  ].join('');

  return `<div class="grid-2">
    <div class="section"><h3>Delivering to Moonlight</h3><div class="rows">${delivering || '<div class="empty">Not negotiated yet.</div>'}</div></div>
    <div class="section"><h3>Connection quality</h3><div class="rows">${quality || '<div class="empty">No measurements yet.</div>'}</div></div>
  </div>`;
}

/** @brief Render why the delivered stream differs from the client request. */
function streamAdjustments(state, adaptive) {
  const reasons = [...(state.fallback_reasons || [])];
  const outputReason = state.observed?.output_status_reason;
  if (outputReason && outputReason !== 'ok') reasons.push(outputReason);
  if (adaptive.reason && adaptive.state && !['clean', 'unknown'].includes(adaptive.state)) reasons.push(adaptive.reason);
  const unique = [...new Set(reasons.filter(Boolean))];
  if (!unique.length) return '';
  return `<div class="section"><h3>Adjustments</h3>
    <p class="field-hint">Why the delivered stream differs from what the client asked for.</p>
    <div class="reason-list">${unique.map((reason) => `<span class="badge badge-warn">${escapeHtml(humanizeReason(reason))}</span>`).join('')}</div></div>`;
}

/** @brief Render the live stream page: headline tiles, delivered settings, quality, and recording. */
async function renderStream() {
  const history = { bitrate: [], fps: [], latency: [], loss: [], lastLost: 0 };
  let connectedClientId = '';
  shell(`<div class="page-header">
      <div><h2>Stream</h2><p>What SteamShine is sending to Moonlight right now, refreshed every 2 seconds.</p></div>
      <div class="btn-row">
        <button id="open-stream-profiles" class="icon-btn" type="button" aria-label="Client profiles" title="Client profiles">${icon('gear')}</button>
        <a class="btn-ghost btn-sm" href="/sunshine/config">Sunshine settings</a>
      </div>
    </div>
    <div id="stream-live" class="stack"><div class="empty">Loading stream state…</div></div>
    <div class="section stack">
      <div class="metric-tile-head"><div><h3 style="margin:0">Recording</h3><p class="field-hint">Saves the exact encoded video already being sent to the client. No second encoder, no audio.</p></div><button id="recording-toggle" class="btn-primary" type="button">Loading…</button></div>
      <div id="recording-status" class="status-line">Loading recording state…</div>
      <form id="recording-capacity-form" class="btn-row">
        <label style="max-width:16rem">Storage limit (MB)<input name="capacity_mb" type="number" min="1" max="102400" value="500" required></label>
        <button class="btn-ghost" type="submit">Save limit</button>
      </form>
      <video id="recording-player" class="recording-player" controls preload="metadata" hidden></video>
      <div id="recordings-list"><div class="empty">Loading recordings…</div></div>
    </div>`, { authenticated: true, activeId: 'stream' });

  let recordingState = null;
  const renderRecordings = (state) => {
    recordingState = state;
    const status = document.querySelector('#recording-status');
    const toggle = document.querySelector('#recording-toggle');
    const input = document.querySelector('#recording-capacity-form input');
    const root = document.querySelector('#recordings-list');
    if (!status || !toggle || !input || !root) return;
    toggle.disabled = state.state === 'finalizing';
    toggle.textContent = state.enabled ? 'Stop recording' : 'Start recording';
    toggle.className = state.enabled ? 'btn-danger' : 'btn-primary';
    status.innerHTML = `<span class="status-dot ${state.state === 'recording' ? 'dot-ok' : state.state === 'error' ? 'dot-danger' : 'dot-idle'}"></span>${escapeHtml(state.state)} · ${formatBytes(state.used_bytes)} / ${formatBytes(state.capacity_bytes)}${state.last_error ? ` · ${escapeHtml(state.last_error)}` : ''}`;
    if (document.activeElement !== input) input.value = state.capacity_mb;
    const recordings = state.recordings || [];
    root.innerHTML = recordings.length ? `<table><thead><tr><th>Recorded</th><th>Video</th><th>Size</th><th></th></tr></thead><tbody>${recordings.map((item) => `<tr><td>${escapeHtml(new Date(item.created_at_unix_ms || 0).toLocaleString())}</td><td>${escapeHtml(item.codec || 'video')} · ${escapeHtml(item.width || '—')}×${escapeHtml(item.height || '—')} · ${escapeHtml(item.fps || '—')} fps${item.hdr ? ' · HDR' : ''}</td><td class="num">${formatBytes(item.size_bytes)}</td><td style="text-align:right"><div class="btn-row"><button class="btn-sm" type="button" data-watch-recording="${escapeHtml(item.id)}">Watch</button><a class="btn-sm btn-ghost" href="/api/steamshine/v1/stream/recordings/${encodeURIComponent(item.id)}/download">Download</a><button class="btn-sm btn-danger" type="button" data-delete-recording="${escapeHtml(item.id)}">Delete</button></div></td></tr>`).join('')}</tbody></table>` : '<div class="empty">No completed recordings.</div>';
    root.querySelectorAll('[data-watch-recording]').forEach((button) => button.onclick = () => {
      const player = document.querySelector('#recording-player');
      player.src = `/api/steamshine/v1/stream/recordings/${encodeURIComponent(button.dataset.watchRecording)}/video`;
      player.hidden = false;
      player.play().catch(() => {});
    });
    root.querySelectorAll('[data-delete-recording]').forEach((button) => button.onclick = async () => {
      if (!await confirmDialog({ title: 'Delete recording', message: 'Delete this completed recording permanently?' })) return;
      try {
        const result = await json(await api(`/stream/recordings/${encodeURIComponent(button.dataset.deleteRecording)}`, { method: 'DELETE' }));
        toast(result.message, 'ok');
        await loadRecordings();
      } catch (error) { toast(error.message, 'error'); }
    });
  };

  const loadRecordings = async () => renderRecordings(await json(await api('/stream/recordings')));

  document.querySelector('#recording-toggle').onclick = async () => {
    try {
      const result = await json(await api('/stream/recordings/toggle', { method: 'POST', body: JSON.stringify({ enabled: !recordingState?.enabled }) }));
      toast(result.message, 'ok');
      await loadRecordings();
    } catch (error) { toast(error.message, 'error'); }
  };
  document.querySelector('#recording-capacity-form').onsubmit = async (event) => {
    event.preventDefault();
    try {
      const capacity = Number(event.currentTarget.elements.capacity_mb.value);
      const result = await json(await api('/stream/recordings/settings', { method: 'POST', body: JSON.stringify({ capacity_mb: capacity }) }));
      toast(result.message, 'ok');
      await loadRecordings();
    } catch (error) { toast(error.message, 'error'); }
  };

  document.querySelector('#open-stream-profiles').onclick = () => openStreamProfiles(connectedClientId);

  const renderLive = async () => {
    let status;
    try { status = await json(await api('/status')); } catch (error) { return; }
    const root = document.querySelector('#stream-live');
    if (!root) return;
    const state = status.stream_negotiation || {};
    const adaptive = status.adaptive_bitrate || {};
    connectedClientId = state.requested?.client_id || '';
    root.innerHTML = state.available
      ? streamLiveBanner(state, adaptive.state) + streamTiles(state, adaptive, history) + streamDetailSections(state, adaptive) + streamAdjustments(state, adaptive)
      : streamIdleBanner(status);
  };

  const refreshLiveState = async () => Promise.all([renderLive(), loadRecordings().catch(() => {})]);
  await refreshLiveState();
  pollTimer = setInterval(refreshLiveState, 2000);
}

/** @brief Build the policy form for one automatically recorded client profile. */
function streamProfileEditor(profile) {
  const options = (name, entries, current) => `<select name="${name}">${entries.map(([value, text]) => `<option value="${value}"${current === value ? ' selected' : ''}>${escapeHtml(text)}</option>`).join('')}</select>`;
  return `<form id="profile-policy" class="stack">
    <h4>${escapeHtml(profile.client_id)}</h4>
    <div class="form-grid">
      <label>Network<input name="network_class" maxlength="32" required value="${escapeHtml(profile.network_class)}" placeholder="default, lan, wifi, vpn"></label>
      <label>Resolution${options('geometry_policy', [['fit', 'Fit (recommended)'], ['exact', 'Exact match'], ['virtual_fallback', 'Virtual fallback']], profile.geometry_policy)}</label>
      <label>Frame rate${options('fps_policy', [['auto', 'Automatic'], ['custom', 'Cap it']], profile.fps_policy)}</label>
      <label>Frame rate cap (0 = automatic)<input name="fps_ceiling" type="number" min="0" max="240" value="${Number(profile.fps_ceiling) || 0}"></label>
      <label>Codec${options('codec_policy', [['auto', 'Automatic'], ['h264', 'H.264'], ['hevc', 'HEVC'], ['av1', 'AV1']], profile.codec_policy)}</label>
      <label>HDR${options('hdr_policy', [['auto', 'Automatic'], ['off', 'Never'], ['require', 'Require']], profile.hdr_policy)}</label>
      <label>Bitrate cap (Kbps, 0 = automatic)<input name="bitrate_ceiling_kbps" type="number" min="0" max="200000" value="${Number(profile.bitrate_ceiling_kbps) || 0}"></label>
      <label>Priority${options('quality_preset', [['balanced', 'Balanced'], ['low_latency', 'Low latency'], ['quality', 'Quality']], profile.quality_preset)}</label>
      <label>Orientation${options('orientation', [['auto', 'Automatic'], ['landscape', 'Landscape'], ['portrait', 'Portrait']], profile.orientation)}</label>
      <label>Safe area (%)<input name="safe_area_percent" type="number" min="0" max="25" value="${Number(profile.safe_area_percent) || 0}"></label>
      <label><span>Use on the next connection</span><input name="active" type="checkbox"${profile.active ? ' checked' : ''}></label>
    </div>
    <div class="btn-row"><button class="btn-primary">Save</button><button type="button" class="btn-ghost" data-a="cancel-edit">Cancel</button><button type="button" class="btn-danger" data-a="forget">Forget this client</button></div>
    <div class="notice"></div>
  </form>`;
}

/** @brief Open the floating editor for clients recorded automatically on first connection. */
async function openStreamProfiles(connectedClientId = '') {
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `<div class="modal modal-wide" role="dialog" aria-label="Client profiles">
    <div class="modal-head"><h3>Client profiles</h3><button class="icon-btn" type="button" data-a="close" aria-label="Close">${icon('close')}</button></div>
    <p class="field-hint">Paired clients are recorded automatically the first time they start a stream, and everything stays automatic until you change it here.</p>
    <div id="profile-list" class="stack"><div class="empty">Loading recorded clients…</div></div>
    <div id="profile-editor"></div>
  </div>`;
  document.body.appendChild(backdrop);
  const close = () => backdrop.remove();
  backdrop.addEventListener('mousedown', (event) => { if (event.target === backdrop) close(); });
  backdrop.querySelector('[data-a="close"]').onclick = close;

  const list = backdrop.querySelector('#profile-list');
  const editor = backdrop.querySelector('#profile-editor');
  const keyOf = (profile) => `${profile.client_id}|${profile.network_class}`;

  const openEditor = (profile) => {
    editor.innerHTML = streamProfileEditor(profile);
    editor.querySelector('[data-a="cancel-edit"]').onclick = () => { editor.innerHTML = ''; };
    editor.querySelector('[data-a="forget"]').onclick = async () => {
      if (!await confirmDialog({ title: 'Forget client', message: `Forget the saved profile for ${profile.client_id}? It is recorded again the next time that client connects.` })) return;
      try {
        const result = await json(await api('/stream/profiles/reset', { method: 'POST', body: JSON.stringify({ client_id: profile.client_id, network_class: profile.network_class }) }));
        toast(result.message, 'ok');
        editor.innerHTML = '';
        await loadProfiles();
      } catch (error) { toast(error.message, 'error'); }
    };
    editor.querySelector('#profile-policy').onsubmit = async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const data = Object.fromEntries(new FormData(form));
      const notice = form.querySelector('.notice');
      const payload = {
        ...data,
        client_id: profile.client_id,
        capability_signature: profile.capability_signature,
        active: form.elements.active.checked,
        fps_ceiling: Number(data.fps_ceiling),
        bitrate_ceiling_kbps: Number(data.bitrate_ceiling_kbps),
        safe_area_percent: Number(data.safe_area_percent),
        learned_start_kbps: Number(profile.learned_start_kbps) || 0,
      };
      try {
        const result = await json(await api('/stream/profiles', { method: 'POST', body: JSON.stringify(payload) }));
        notice.textContent = result.message;
        notice.className = 'notice ok';
        await loadProfiles(`${payload.client_id}|${payload.network_class}`);
      } catch (error) {
        notice.textContent = error.message;
        notice.className = 'notice error';
      }
    };
  };

  const renderList = (profiles, selectedKey) => {
    if (!profiles.length) {
      list.innerHTML = '<div class="empty">No clients recorded yet. A profile appears here the first time a paired client starts a stream.</div>';
      editor.innerHTML = '';
      return;
    }
    list.innerHTML = `<div class="profile-rows">${profiles.map((profile, index) => {
      const custom = profile.geometry_policy !== 'fit' || profile.fps_policy !== 'auto' || profile.codec_policy !== 'auto' || profile.hdr_policy !== 'auto' || Number(profile.bitrate_ceiling_kbps) > 0;
      const learned = Number(profile.learned_start_kbps) ? ` · learned ${(profile.learned_start_kbps / 1000).toFixed(1)} Mbps` : '';
      return `<button type="button" class="profile-row${keyOf(profile) === selectedKey ? ' selected' : ''}" data-index="${index}">
        <span class="profile-row-main"><strong>${escapeHtml(profile.client_id)}</strong><span class="field-hint">${escapeHtml(profile.network_class)}${escapeHtml(learned)}</span></span>
        <span class="profile-row-tags">${profile.client_id === connectedClientId ? '<span class="badge badge-ok">connected</span>' : ''}<span class="badge">${custom ? 'custom' : 'automatic'}</span></span>
      </button>`;
    }).join('')}</div>`;
    list.querySelectorAll('[data-index]').forEach((button) => button.onclick = () => {
      const profile = profiles[Number(button.dataset.index)];
      if (!profile) return;
      renderList(profiles, keyOf(profile));
      openEditor(profile);
    });
  };

  const loadProfiles = async (selectedKey = '') => {
    try { renderList((await json(await api('/stream/profiles'))).profiles || [], selectedKey); }
    catch (error) { list.innerHTML = `<div class="notice error">${escapeHtml(error.message)}</div>`; }
  };
  await loadProfiles();
}

/** @brief Render the applications list: card grid + add/edit form + close-running control. */
async function renderApplications() {
  shell(`<div class="page-header"><div><h2>Applications</h2><p>Manage the app list Moonlight clients can launch. Launching itself happens from the Moonlight/Steam client — this page manages the registered list and can stop the currently running app.</p></div><button id="add-app" class="btn-primary">Add application</button></div>
    <div id="apps-root" class="grid-2"><div class="empty">Loading…</div></div>`, { authenticated: true, activeId: 'applications' });

  const load = async () => {
    const data = await json(await api('/apps'));
    const root = document.querySelector('#apps-root');
    const apps = data.apps || [];
    if (apps.length === 0) { root.innerHTML = '<div class="empty">No applications registered yet.</div>'; return; }
    root.innerHTML = apps.map((a) => `<div class="card">
        <div class="metric-tile-head"><h3 style="margin:0">${escapeHtml(a.name)}</h3>${a.running ? '<span class="status-line"><span class="status-dot dot-ok"></span>Running</span>' : '<span class="status-line"><span class="status-dot dot-idle"></span>Stopped</span>'}</div>
        <p class="field-hint num" style="margin:.4rem 0 .8rem">${escapeHtml(a.cmd || '(no command — Steam/detached app)')}</p>
        <div class="btn-row">
          <button class="btn-sm" data-edit="${a.index}">Edit</button>
          ${a.running ? `<button class="btn-sm btn-danger" data-close="${a.index}">Stop</button>` : ''}
          <button class="btn-sm btn-danger" data-delete="${a.index}">Delete</button>
        </div>
      </div>`).join('');
    root.querySelectorAll('[data-edit]').forEach((b) => b.onclick = () => openAppForm(apps[Number(b.dataset.edit)], Number(b.dataset.edit)));
    root.querySelectorAll('[data-close]').forEach((b) => b.onclick = async () => { try { await json(await api(`/apps/${b.dataset.close}/close`, { method: 'POST', body: '{}' })); toast('Stop requested', 'ok'); load(); } catch (e) { toast(e.message, 'error'); } });
    root.querySelectorAll('[data-delete]').forEach((b) => b.onclick = async () => {
      if (!await confirmDialog({ title: 'Delete application', message: `Remove "${escapeHtml(apps[Number(b.dataset.delete)].name)}" from the list?` })) return;
      try { await json(await api(`/apps/${b.dataset.delete}`, { method: 'DELETE' })); toast('Deleted', 'ok'); load(); } catch (e) { toast(e.message, 'error'); }
    });
  };

  const openAppForm = (existing, index) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `<div class="modal" style="width:min(480px,100%)">
      <h3>${existing ? 'Edit' : 'Add'} application</h3>
      <form id="app-form">
        <label>Name<input name="name" required value="${escapeHtml(existing?.name || '')}"></label>
        <label>Command<input name="cmd" placeholder="/path/to/game or empty for Steam Big Picture" value="${escapeHtml(existing?.cmd || '')}"></label>
        <label>Image path<input name="image-path" value="${escapeHtml(existing?.['image-path'] || '')}"></label>
        <div class="checkbox-row"><label style="flex-direction:row-reverse;justify-content:flex-end">Elevated<input type="checkbox" name="elevated" ${existing?.elevated ? 'checked' : ''}></label></div>
        <div class="btn-row"><button type="button" class="btn-ghost" data-a="cancel">Cancel</button><button class="btn-primary">Save</button></div>
        <div class="notice"></div>
      </form>
      <p class="field-hint">For image upload, multiple prep-commands, or detached-command lists, use the <a href="/apps">full application editor</a>.</p>
    </div>`;
    document.body.appendChild(backdrop);
    backdrop.querySelector('[data-a="cancel"]').onclick = () => backdrop.remove();
    backdrop.querySelector('#app-form').onsubmit = async (event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const payload = { name: form.get('name'), cmd: form.get('cmd') || '', 'image-path': form.get('image-path') || '', elevated: form.get('elevated') === 'on', index: index ?? -1 };
      try { await json(await api('/apps', { method: 'POST', body: JSON.stringify(payload) })); backdrop.remove(); toast('Saved', 'ok'); load(); }
      catch (error) { backdrop.querySelector('.notice').textContent = error.message; }
    };
  };

  document.querySelector('#add-app').onclick = () => openAppForm(null, -1);
  await load();
}

/** @brief AMD GPU performance profile page: presets + custom profile management. */
async function renderGpu() {
  const [caps, profiles, metrics] = await Promise.all([
    json(await api('/gpu/capabilities')),
    json(await api('/gpu/profiles')),
    json(await api('/system/metrics')),
  ]);
  const root = document.createElement('div');
  shell(`<div class="page-header"><div><h2>GPU performance</h2><p>${caps.gpu_name ? `Detected: ${escapeHtml(caps.gpu_name)}` : 'No AMD GPU detected — profile controls are disabled.'}</p></div><button id="add-profile" class="btn-primary" ${caps.gpu_name ? '' : 'disabled'}>New profile</button></div>
    <div id="gpu-root"></div>`, { authenticated: true, activeId: 'gpu' });
  document.querySelector('#gpu-root').replaceWith(renderGpuBody(caps, profiles.profiles || [], profiles.active || '', metrics.gpu));
  wireGpuHandlers(caps, profiles.profiles || []);
  document.querySelector('#add-profile')?.addEventListener('click', () => openProfileForm(caps, null));
}

/** @brief Render existing cache locations and safe configuration controls for registered libraries. */
function steamCacheCard(cache) {
  const rows = (cache.libraries || []).map((library) => {
    const shader = library.shadercache;
    const labels = { internal: 'Internal storage', library: 'Game library', unavailable: 'Unavailable library', broken_link: 'Unavailable link', custom_link: 'Custom location', invalid: 'Needs attention' };
    return `<div class="section cache-library"><h4>${escapeHtml(library.path)}</h4><div class="rows">
      <div class="row"><span class="k">Shader cache</span><span class="v"><span class="badge ${shader.configured ? 'badge-ok' : 'badge-warn'}">${escapeHtml(labels[shader.state] || shader.state)}</span></span></div>
      <div class="row"><span class="k">Cache location</span><span class="v storage-path">${escapeHtml(shader.target)}</span></div>
      <div class="row"><span class="k">Proton data</span><span class="v storage-path">${escapeHtml(library.compatdata.target)}</span></div>
      </div><p class="field-hint">${escapeHtml(shader.reason)}</p>
      ${shader.configured ? '' : `<button class="btn-primary btn-sm" data-cache-library="${escapeHtml(library.id)}" ${shader.can_configure ? '' : 'disabled'}>Use internal storage</button>`}</div>`;
  }).join('');
  return `<div class="section stack storage-settings-card"><h3>Steam shader cache</h3><p>Check where each library stores its cache. Internal storage free: ${formatBytes(cache.home_free_bytes || 0)}.</p><p class="field-hint">Changing the location requires Steam and games to be closed. Existing shader data is copied and the original is retained as a backup. Proton data, including saves, is left unchanged.</p>${cache.message ? `<p class="notice">${escapeHtml(cache.message)}</p>` : ''}${rows || '<div class="empty">No Steam libraries found.</div>'}<div id="cache-result" class="notice" role="status"></div></div>`;
}

/** @brief Render saved mount mappings without offering formatting or arbitrary mount paths. */
function storageRecoveryCard(storage) {
  const rows = (storage.volumes || []).map((volume) => `<div class="section storage-volume"><h4>${escapeHtml(volume.label || volume.uuid)} · ${formatBytes(volume.size_bytes || 0)}</h4><div class="rows">
    <div class="row"><span class="k">State</span><span class="v"><span class="badge ${volume.mounted && volume.persistent ? 'badge-ok' : 'badge-warn'}">${volume.mounted ? (volume.persistent ? 'Mounted · automatic mount enabled' : 'Mounted · settings need saving') : (volume.connected ? 'Not mounted' : 'Disconnected')}</span></span></div>
    <div class="row"><span class="k">Saved mount path</span><span class="v storage-path">${escapeHtml(volume.target)}</span></div>
    <div class="row"><span class="k">Filesystem UUID</span><span class="v storage-path">${escapeHtml(volume.uuid)}</span></div>
    <div class="row"><span class="k">Settings source</span><span class="v storage-path">${escapeHtml(volume.origin)}</span></div>
    </div><p class="field-hint">${escapeHtml(volume.reason)}</p>${volume.mounted && volume.persistent ? '' : `<button class="btn-primary btn-sm" data-restore-volume="${escapeHtml(volume.uuid)}" ${volume.can_restore ? '' : 'disabled'}>Restore saved mount</button>`}</div>`).join('');
  return `<div class="section stack storage-settings-card"><h3>Storage recovery</h3><p>Save data-volume mount settings so they can be recovered after an OS update. Recovery matches the filesystem UUID and checks an unmounted filesystem without modifying it before restoring the saved path.</p><p class="field-hint">Automatic recovery supports previously registered ext4 data volumes. It does not format disks, repair filesystem errors, or overwrite files at a mount location.</p>${storage.message ? `<p class="notice">${escapeHtml(storage.message)}</p>` : ''}${rows || '<div class="empty">No saved data-volume mounts found.</div>'}<div class="btn-row"><button class="btn-primary" id="save-mount-settings" ${(storage.volumes || []).length ? '' : 'disabled'}>Save mount settings</button><span class="field-hint">${storage.saved_settings ? 'A recovery copy is saved.' : 'Save a recovery copy for future updates.'}</span></div></div>`;
}

/** @brief Human-readable labels for controller-shortcut keys. */
const SHORTCUT_KEY_LABELS = {
  HOME: 'Home', START: 'Start', BACK: 'Back / Select', A: 'A', B: 'B', X: 'X', Y: 'Y', LB: 'LB', RB: 'RB', LT: 'LT', RT: 'RT',
  LS: 'L3 (left stick)', RS: 'R3 (right stick)', UP: 'D-pad ↑', DOWN: 'D-pad ↓', LEFT: 'D-pad ←', RIGHT: 'D-pad →',
};

/** @brief Output presets offered when creating or editing a shortcut. */
const SHORTCUT_PRESETS = [
  { label: 'Home', output: ['HOME'] },
  { label: 'Quick Access (Home + A)', output: ['HOME', 'A'] },
];

let shortcutsData = null;
let shortcutDraft = null;

/** @brief Format keys for display. */
function shortcutKeys(keys) {
  return keys.map((name) => SHORTCUT_KEY_LABELS[name] || name);
}

/** @brief Describe one controller shortcut in one sentence. */
function shortcutSummary(shortcut) {
  if (!shortcut.inputs.length || !shortcut.output.length) return 'Choose buttons to hold and keys to send.';
  return `Hold ${shortcutKeys(shortcut.inputs).join(' + ')} for ${(shortcut.hold_ms / 1000).toFixed(1)} s to send ${shortcutKeys(shortcut.output).join(', then ')}.`;
}

/** @brief Render the shortcut editor for a new or existing shortcut. */
function shortcutEditorHtml(data, draft) {
  const held = new Set(draft.inputs);
  const inputChips = data.available_inputs.map((name) => `<button type="button" class="combo-chip" data-editor-input="${escapeHtml(name)}" aria-pressed="${held.has(name)}">${escapeHtml(SHORTCUT_KEY_LABELS[name] || name)}</button>`).join('');
  const outputChips = data.available_outputs.map((name) => {
    const order = draft.output.indexOf(name);
    return `<button type="button" class="combo-chip" data-editor-output="${escapeHtml(name)}" aria-pressed="${order >= 0}">${order >= 0 ? `<span class="combo-order">${order + 1}</span>` : ''}${escapeHtml(SHORTCUT_KEY_LABELS[name] || name)}</button>`;
  }).join('');
  const presets = SHORTCUT_PRESETS.map((preset, index) => `<button type="button" class="btn-ghost btn-sm" data-editor-preset="${index}">${escapeHtml(preset.label)}</button>`).join('');
  return `<div class="section stack" id="shortcut-editor"><h4>${draft.id ? 'Edit shortcut' : 'New shortcut'}</h4>
    <label>Name (optional)<input type="text" id="shortcut-name" maxlength="${data.max_name_length}" value="${escapeHtml(draft.name)}" placeholder="${escapeHtml(shortcutKeys(draft.output).join(' + ') || 'Shortcut')}"></label>
    <div class="stack"><span class="field-label">Buttons to hold</span><div class="combo-chips" role="group" aria-label="Buttons to hold">${inputChips}</div></div>
    <label>Hold time (seconds)<input type="number" id="shortcut-hold" min="${data.min_hold_ms / 1000}" max="${data.max_hold_ms / 1000}" step="0.1" value="${(draft.hold_ms / 1000).toFixed(1)}"></label>
    <div class="stack"><span class="field-label">Keys to send</span><div class="btn-row">${presets}</div><div class="combo-chips" role="group" aria-label="Keys to send">${outputChips}</div><p class="field-hint">Keys are pressed in the numbered order and released in reverse.</p></div>
    <label class="checkbox-row">Enabled<input type="checkbox" id="shortcut-enabled" ${draft.enabled ? 'checked' : ''}></label>
    <p class="field-hint" id="shortcut-summary" role="status"></p>
    <div class="btn-row"><button type="button" class="btn-primary" id="shortcut-save">Save shortcut</button><button type="button" class="btn-ghost" id="shortcut-cancel">Cancel</button></div></div>`;
}

/** @brief Render the controller-shortcut list and, when open, its editor. */
function shortcutsCard(data) {
  if (data.message) return `<div class="section stack addons-card" id="controller-shortcuts"><h3>Controller shortcuts</h3><p class="notice">${escapeHtml(data.message)}</p></div>`;
  const rows = data.shortcuts.map((shortcut) => `<div class="section shortcut-row" data-shortcut-id="${escapeHtml(shortcut.id)}">
      <div class="shortcut-head"><h4>${escapeHtml(shortcut.name || shortcutKeys(shortcut.output).join(' + '))}</h4>
        <label class="checkbox-row">Enabled<input type="checkbox" data-shortcut-toggle ${shortcut.enabled ? 'checked' : ''}></label></div>
      <p class="field-hint">${escapeHtml(shortcutSummary(shortcut))}</p>
      <div class="btn-row"><button type="button" class="btn-ghost btn-sm" data-shortcut-edit>Edit</button><button type="button" class="btn-danger btn-sm" data-shortcut-delete>Delete</button></div></div>`).join('');
  const full = data.shortcuts.length >= data.max_shortcuts;
  return `<div class="section stack addons-card" id="controller-shortcuts"><h3>Controller shortcuts</h3>
    <p>Touch controls in mobile Moonlight have no Home button. A shortcut sends keys such as Home, or Home + A for Steam’s Quick Access menu where Decky Loader lives, when you hold a button combination. The held buttons are released for the game before the keys are sent.</p>
    ${rows || '<div class="empty">No shortcuts yet.</div>'}
    ${shortcutDraft ? shortcutEditorHtml(data, shortcutDraft) : `<div class="btn-row"><button type="button" class="btn-primary" id="shortcut-add" ${full ? 'disabled' : ''}>Add shortcut</button>${full ? `<span class="field-hint">Up to ${data.max_shortcuts} shortcuts.</span>` : ''}</div>`}
    <p class="field-hint">Up to ${data.max_inputs} buttons and ${data.max_inputs} keys each. If one shortcut’s buttons include all of another’s, holding the larger set runs only the larger one. Changes apply immediately; no restart is needed.</p></div>`;
}

/** @brief Replace the shortcut card in place and wire its controls. */
function renderShortcutsCard() {
  const card = document.querySelector('#controller-shortcuts');
  if (!card || !shortcutsData) return;
  card.outerHTML = shortcutsCard(shortcutsData);
  wireShortcuts();
}

/** @brief Send one shortcut to the server and refresh the card from its response. */
async function saveShortcut(shortcut) {
  const saved = await json(await api('/input/shortcuts', { method: 'POST', body: JSON.stringify(shortcut) }));
  shortcutsData = saved;
  return saved.saved;
}

/** @brief Wire list actions and the editor for the controller-shortcut card. */
function wireShortcuts() {
  const card = document.querySelector('#controller-shortcuts');
  if (!card || shortcutsData?.message) return;
  const data = shortcutsData;
  card.querySelector('#shortcut-add')?.addEventListener('click', () => {
    shortcutDraft = { id: '', name: '', inputs: [], hold_ms: 1000, output: ['HOME'], enabled: true };
    renderShortcutsCard();
  });
  card.querySelectorAll('[data-shortcut-id]').forEach((row) => {
    const shortcut = data.shortcuts.find((item) => item.id === row.dataset.shortcutId);
    row.querySelector('[data-shortcut-toggle]').addEventListener('change', async (event) => {
      event.target.disabled = true;
      try {
        await saveShortcut({ ...shortcut, enabled: event.target.checked });
        toast(event.target.checked ? 'Shortcut enabled.' : 'Shortcut disabled.', 'ok');
      } catch (error) { toast(error.message, 'error'); }
      renderShortcutsCard();
    });
    row.querySelector('[data-shortcut-edit]').addEventListener('click', () => {
      shortcutDraft = { ...shortcut, inputs: [...shortcut.inputs], output: [...shortcut.output] };
      renderShortcutsCard();
    });
    row.querySelector('[data-shortcut-delete]').addEventListener('click', async () => {
      if (!await confirmDialog({ title: 'Delete shortcut', message: `Delete “${shortcut.name || shortcutKeys(shortcut.output).join(' + ')}”?`, confirmLabel: 'Delete' })) return;
      try {
        shortcutsData = await json(await api(`/input/shortcuts/${encodeURIComponent(shortcut.id)}`, { method: 'DELETE' }));
        if (shortcutDraft?.id === shortcut.id) shortcutDraft = null;
        toast('Shortcut deleted.', 'ok');
      } catch (error) { toast(error.message, 'error'); }
      renderShortcutsCard();
    });
  });

  const editor = card.querySelector('#shortcut-editor');
  if (!editor) return;
  const draft = shortcutDraft;
  const hold = editor.querySelector('#shortcut-hold');
  const refresh = () => {
    draft.name = editor.querySelector('#shortcut-name').value;
    draft.hold_ms = Math.round(Number(hold.value) * 1000);
    draft.enabled = editor.querySelector('#shortcut-enabled').checked;
    editor.querySelectorAll('[data-editor-input]').forEach((chip) => {
      chip.disabled = chip.getAttribute('aria-pressed') !== 'true' && draft.inputs.length >= data.max_inputs;
    });
    editor.querySelectorAll('[data-editor-output]').forEach((chip) => {
      chip.disabled = chip.getAttribute('aria-pressed') !== 'true' && draft.output.length >= data.max_inputs;
    });
    const validHold = Number.isFinite(draft.hold_ms) && draft.hold_ms >= data.min_hold_ms && draft.hold_ms <= data.max_hold_ms;
    editor.querySelector('#shortcut-summary').textContent = validHold ? shortcutSummary(draft) : `Enter a hold time between ${data.min_hold_ms / 1000} and ${data.max_hold_ms / 1000} seconds.`;
    editor.querySelector('#shortcut-save').disabled = !validHold || !draft.inputs.length || !draft.output.length;
  };
  const redrawEditor = () => {
    draft.name = editor.querySelector('#shortcut-name').value;
    draft.hold_ms = Math.round(Number(hold.value) * 1000);
    draft.enabled = editor.querySelector('#shortcut-enabled').checked;
    renderShortcutsCard();
  };
  editor.querySelectorAll('[data-editor-input]').forEach((chip) => chip.addEventListener('click', () => {
    const name = chip.dataset.editorInput;
    draft.inputs = draft.inputs.includes(name) ? draft.inputs.filter((item) => item !== name) : [...draft.inputs, name];
    chip.setAttribute('aria-pressed', String(draft.inputs.includes(name)));
    refresh();
  }));
  editor.querySelectorAll('[data-editor-output]').forEach((chip) => chip.addEventListener('click', () => {
    const name = chip.dataset.editorOutput;
    draft.output = draft.output.includes(name) ? draft.output.filter((item) => item !== name) : [...draft.output, name];
    redrawEditor();
  }));
  editor.querySelectorAll('[data-editor-preset]').forEach((button) => button.addEventListener('click', () => {
    draft.output = [...SHORTCUT_PRESETS[Number(button.dataset.editorPreset)].output];
    redrawEditor();
  }));
  editor.querySelectorAll('#shortcut-name,#shortcut-hold,#shortcut-enabled').forEach((field) => field.addEventListener('input', refresh));
  editor.querySelector('#shortcut-cancel').addEventListener('click', () => {
    shortcutDraft = null;
    renderShortcutsCard();
  });
  editor.querySelector('#shortcut-save').addEventListener('click', async () => {
    refresh();
    editor.querySelectorAll('button').forEach((button) => { button.disabled = true; });
    try {
      const saved = await saveShortcut({ id: draft.id, name: draft.name.trim(), inputs: draft.inputs, hold_ms: draft.hold_ms, output: draft.output, enabled: draft.enabled });
      shortcutDraft = null;
      toast(shortcutSummary(saved), 'ok');
    } catch (error) { toast(error.message, 'error'); }
    renderShortcutsCard();
  });
  // Canonicalize held inputs so the chip order matches the server's order.
  draft.inputs = data.available_inputs.filter((name) => draft.inputs.includes(name));
  refresh();
}

/** @brief Render the controller turbo settings. */
function turboCard(turbo) {
  if (turbo.message) return `<div class="section stack addons-card" id="controller-turbo"><h3>Turbo</h3><p class="notice">${escapeHtml(turbo.message)}</p></div>`;
  const chips = turbo.available_buttons.map((name) => `<button type="button" class="combo-chip" data-turbo-modifier="${escapeHtml(name)}" aria-pressed="${name === turbo.modifier}">${escapeHtml(SHORTCUT_KEY_LABELS[name] || name)}</button>`).join('');
  return `<div class="section stack addons-card" id="controller-turbo"><div class="shortcut-head"><h3>Turbo</h3>
      <label class="checkbox-row">Enable turbo<input type="checkbox" id="turbo-enabled" ${turbo.enabled ? 'checked' : ''}></label></div>
    <p>Rapid fire for any button. Hold the combination button and press a button to turn its turbo on; from then on, holding that button repeats it. Press the same pair again to turn it off.</p>
    <div class="stack"><span class="field-label">Combination button</span><div class="combo-chips" role="group" aria-label="Combination button">${chips}</div></div>
    <label>Presses per second<input type="number" id="turbo-hz" min="${turbo.min_hz}" max="${turbo.max_hz}" step="1" value="${turbo.hz}"></label>
    <p class="field-hint" id="turbo-summary" role="status"></p>
    <div class="btn-row"><button type="button" class="btn-primary" id="turbo-save">Save</button></div>
    <p class="field-hint">The combination button still reaches the game when pressed. Turbo buttons are set per controller and reset when it reconnects.</p></div>`;
}

/** @brief Wire the enable toggle, combination button, and speed for the turbo card. */
function wireTurbo(turbo) {
  const card = document.querySelector('#controller-turbo');
  if (!card || turbo.message) return;
  const hz = card.querySelector('#turbo-hz');
  const toggle = card.querySelector('#turbo-enabled');
  const read = () => ({
    enabled: toggle.checked,
    modifier: card.querySelector('[data-turbo-modifier][aria-pressed="true"]')?.dataset.turboModifier || turbo.modifier,
    hz: Number(hz.value),
  });
  const valid = (settings) => Number.isInteger(settings.hz) && settings.hz >= turbo.min_hz && settings.hz <= turbo.max_hz;
  const refresh = () => {
    const settings = read();
    const label = SHORTCUT_KEY_LABELS[settings.modifier] || settings.modifier;
    card.querySelector('#turbo-summary').textContent = !valid(settings)
      ? `Enter ${turbo.min_hz}–${turbo.max_hz} presses per second.`
      : `${settings.enabled ? 'On' : 'Off'}: hold ${label} and press a button to toggle its turbo at ${settings.hz} presses per second.`;
    card.querySelector('#turbo-save').disabled = !valid(settings);
  };
  const save = async (settings) => {
    card.querySelectorAll('button,input').forEach((control) => { control.disabled = true; });
    try {
      const saved = await json(await api('/input/turbo', { method: 'POST', body: JSON.stringify(settings) }));
      Object.assign(turbo, saved);
      toast(saved.enabled ? `Turbo is on (${saved.hz} per second).` : 'Turbo is off.', 'ok');
    } catch (error) {
      toggle.checked = turbo.enabled;
      toast(error.message, 'error');
    }
    card.querySelectorAll('button,input').forEach((control) => { control.disabled = false; });
    refresh();
  };
  card.querySelectorAll('[data-turbo-modifier]').forEach((chip) => chip.addEventListener('click', () => {
    card.querySelectorAll('[data-turbo-modifier]').forEach((other) => other.setAttribute('aria-pressed', String(other === chip)));
    refresh();
  }));
  hz.addEventListener('input', refresh);
  // The switch applies at once; unsaved button or speed edits are only kept when valid.
  toggle.addEventListener('change', () => {
    const settings = read();
    save(valid(settings) ? settings : { ...settings, modifier: turbo.modifier, hz: turbo.hz });
  });
  card.querySelector('#turbo-save').addEventListener('click', () => save(read()));
  refresh();
}

/** @brief Labels for the standard X52's 34 Linux joystick buttons. */
const X52_BUTTONS = [
  'Trigger', 'Fire', 'A', 'B', 'C', 'Shift', 'D', 'E', 'T1 up', 'T1 down', 'T2 up', 'T2 down', 'T3 up', 'T3 down',
  'Second trigger', 'Stick hat up', 'Stick hat right', 'Stick hat down', 'Stick hat left', 'Throttle hat up',
  'Throttle hat right', 'Throttle hat down', 'Throttle hat left', 'Mode 1', 'Mode 2', 'Mode 3', 'Function',
  'Start / stop', 'Reset', 'Clutch', 'Mouse primary', 'Mouse secondary', 'Mouse wheel down', 'Mouse wheel up',
];

/** @brief Keyboard keys that can be sent alongside X52 joystick presses. */
const X52_KEYS = ['NONE', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ', ...'0123456789', 'SPACE', 'ENTER', 'ESC', 'TAB',
  'UP', 'DOWN', 'LEFT', 'RIGHT', ...Array.from({ length: 12 }, (_, index) => `F${index + 1}`), 'CTRL', 'ALT', 'SHIFT'];

/** @brief Keep the optional X52 settings open while an update redraws the card. */
let x52SettingsOpen = false;

/** @brief Render connection-gated controls for a standard X52 HOTAS. */
function x52Card(data) {
  if (data.message) return `<div class="section stack addons-card" id="x52-addon"><h3>X52 HOTAS</h3><p class="notice">${escapeHtml(data.message)}</p></div>`;
  const active = data.profiles.find((profile) => profile.name === data.active) || data.profiles[0];
  const disabled = data.connected ? '' : 'disabled';
  const profileOptions = data.profiles.map((profile) => `<option value="${escapeHtml(profile.name)}" ${profile.name === data.active ? 'selected' : ''}>${escapeHtml(profile.name)}</option>`).join('');
  const lines = active.display.lines.map((line, index) => `<label>MFD line ${index + 1}<input type="text" data-x52-line="${index}" maxlength="16" value="${escapeHtml(line)}" ${disabled}></label>`).join('');
  const buttonFields = X52_BUTTONS.map((label, index) => {
    const assigned = active.buttons?.[index] || 'NONE';
    const options = X52_KEYS.map((key) => `<option value="${key}" ${key === assigned ? 'selected' : ''}>${key === 'NONE' ? 'Joystick only' : key}</option>`).join('');
    return `<label>${escapeHtml(label)} (${index + 1})<select data-x52-button="${index}" ${disabled}>${options}</select></label>`;
  }).join('');
  return `<div class="section stack addons-card" id="x52-addon"><div class="shortcut-head"><h3>X52 HOTAS</h3>
    <span class="badge ${data.connected ? 'badge-ok' : 'badge-warn'}" id="x52-connection">${data.connected ? 'Connected' : 'Disconnected'}</span></div>
    <p>Settings are available only while the standard X52 is connected. The recommended profile is saved as the initial profile and can be copied.</p>
    <label class="checkbox-row">Enable addon<input type="checkbox" id="x52-enabled" ${active.enabled ? 'checked' : ''} ${disabled}></label>
    <label class="checkbox-row">Accept X52 input<input type="checkbox" id="x52-input-enabled" ${data.input_enabled !== false ? 'checked' : ''} ${disabled}></label>
    <label>Active profile<select id="x52-profile" ${disabled}>${profileOptions}</select></label>
    <label>Save as profile<input type="text" id="x52-name" maxlength="40" value="${active.name === 'Recommended' ? '' : escapeHtml(active.name)}" placeholder="Profile name" ${disabled}></label>
    <div class="btn-row"><button type="button" class="btn-primary" id="x52-save" ${disabled}>Save and activate</button>
      <button type="button" class="btn-danger" id="x52-delete" ${disabled || active.name === 'Recommended' ? 'disabled' : ''}>Delete profile</button></div>
    <details id="x52-settings" ${x52SettingsOpen ? 'open' : ''}><summary>Lighting, display, and button settings</summary><div class="stack">
    <h4>Lighting</h4><label>LED brightness (0–128)<input type="range" id="x52-led-brightness" min="0" max="128" value="${active.lighting.brightness}" ${disabled}></label>
    <label class="checkbox-row">Blink throttle and POV LEDs<input type="checkbox" id="x52-blink" ${active.lighting.blink ? 'checked' : ''} ${disabled}></label>
    <h4>MFD display</h4><label>Display brightness (0–128)<input type="range" id="x52-mfd-brightness" min="0" max="128" value="${active.display.brightness}" ${disabled}></label>
    ${lines}<label class="checkbox-row">Shift indicator<input type="checkbox" id="x52-shift" ${active.display.shift ? 'checked' : ''} ${disabled}></label>
    <label class="checkbox-row">24-hour clock<input type="checkbox" id="x52-24h" ${active.display.hours_24 ? 'checked' : ''} ${disabled}></label>
    <label>Date format<select id="x52-date-format" ${disabled}>${['DDMMYY', 'MMDDYY', 'YYMMDD'].map((format) => `<option ${format === active.display.date_format ? 'selected' : ''}>${format}</option>`).join('')}</select></label>
    <label>Clock 2 offset from local time (minutes)<input type="number" id="x52-clock2" min="-1023" max="1023" value="${active.display.clock_offsets_minutes[0]}" ${disabled}></label>
    <label>Clock 3 offset from local time (minutes)<input type="number" id="x52-clock3" min="-1023" max="1023" value="${active.display.clock_offsets_minutes[1]}" ${disabled}></label>
    <h4>Buttons</h4><p class="field-hint">An assigned key is sent with the joystick button. “Joystick only” preserves the original input.</p>
    <p class="field-hint" id="x52-last-button" role="status">${data.last_button >= 0 ? `Last pressed: ${escapeHtml(X52_BUTTONS[data.last_button] || `Button ${data.last_button + 1}`)} (${data.last_button + 1})` : 'Press a button to identify it here.'}</p>
    ${data.connected && !data.keyboard_ready ? '<p class="notice">Keyboard assignments need read access to the X52 event device and write access to /dev/uinput.</p>' : ''}
    <div class="x52-button-grid">${buttonFields}</div>
    <p class="field-hint">The standard X52 supports shared LED brightness and blinking. Individual LED colors are a Pro-only feature.</p></div></details></div>`;
}

/** @brief Wire profile storage and hardware connection checks for the X52 card. */
function wireX52(data) {
  const card = document.querySelector('#x52-addon');
  if (!card || data.message) return;
  card.querySelector('#x52-settings').addEventListener('toggle', (event) => { x52SettingsOpen = event.target.open; });
  const send = async (payload) => {
    const controls = [...card.querySelectorAll('button,input,select')];
    const disabledBefore = controls.map((control) => control.disabled);
    controls.forEach((control) => { control.disabled = true; });
    try {
      await json(await api('/addons/x52', { method: 'POST', body: JSON.stringify(payload) }));
      toast('X52 profile updated.', 'ok');
      await renderAddons();
    } catch (error) {
      toast(error.message, 'error');
      controls.forEach((control, index) => { control.disabled = disabledBefore[index]; });
    }
  };
  card.querySelector('#x52-profile').addEventListener('change', (event) => send({ action: 'activate', name: event.target.value }));
  card.querySelector('#x52-enabled').addEventListener('change', (event) => send({ action: 'enable', enabled: event.target.checked }));
  card.querySelector('#x52-input-enabled').addEventListener('change', (event) => send({ action: 'input', enabled: event.target.checked }));
  card.querySelector('#x52-save').addEventListener('click', () => {
    const name = card.querySelector('#x52-name').value.trim();
    if (!name || name === 'Recommended') { toast('Enter a custom profile name.', 'error'); return; }
    const lines = [...card.querySelectorAll('[data-x52-line]')].map((field) => field.value);
    const buttons = Object.fromEntries([...card.querySelectorAll('[data-x52-button]')]
      .filter((field) => field.value !== 'NONE').map((field) => [field.dataset.x52Button, field.value]));
    send({ action: 'save', profile: { name, enabled: card.querySelector('#x52-enabled').checked, buttons,
      lighting: { brightness: Number(card.querySelector('#x52-led-brightness').value), blink: card.querySelector('#x52-blink').checked },
      display: { brightness: Number(card.querySelector('#x52-mfd-brightness').value), lines, shift: card.querySelector('#x52-shift').checked,
        hours_24: card.querySelector('#x52-24h').checked, date_format: card.querySelector('#x52-date-format').value,
        clock_offsets_minutes: [Number(card.querySelector('#x52-clock2').value), Number(card.querySelector('#x52-clock3').value)] } } });
  });
  card.querySelector('#x52-delete').addEventListener('click', async () => {
    if (await confirmDialog({ title: 'Delete X52 profile', message: `Delete “${data.active}”?`, confirmLabel: 'Delete', danger: true })) {
      send({ action: 'delete', name: data.active });
    }
  });
  const poll = setInterval(async () => {
    if (document.querySelector('#x52-addon') !== card) { clearInterval(poll); return; }
    try {
      const latest = await json(await api('/addons/x52'));
      if (latest.connected !== data.connected) { clearInterval(poll); await renderAddons(); }
      else if (latest.last_button >= 0) card.querySelector('#x52-last-button').textContent = `Last pressed: ${X52_BUTTONS[latest.last_button] || `Button ${latest.last_button + 1}`} (${latest.last_button + 1})`;
    } catch { /* Keep the current form when a transient status request fails. */ }
  }, 3000);
}

/** @brief Render Decky management and controller input settings. */
async function renderAddons() {
  shortcutDraft = null;
  const [status, shortcuts, turbo, x52] = await Promise.all([
    api('/addons/decky').then(json),
    api('/input/shortcuts').then(json).catch((error) => ({ message: error.message })),
    api('/input/turbo').then(json).catch((error) => ({ message: error.message })),
    api('/addons/x52').then(json).catch((error) => ({ message: error.message })),
  ]);
  const installedLabel = status.installed ? (status.version || 'Installed') : 'Not installed';
  const serviceLabel = status.service_active ? 'Active' : (status.service_enabled ? 'Inactive (enabled)' : 'Inactive');
  const managementNotice = status.management_available
    ? '<div class="callout info">Decky management is ready.</div>'
    : '<div class="callout warn">Choose an operation to authenticate with this host’s administrator password. Management can be enabled here without running repair in a terminal.</div>';
  const managementDisabled = '';
  const controls = status.installed
    ? `<button type="button" class="btn-primary" data-decky-action="update" ${managementDisabled}>Update / repair stable</button><button type="button" class="btn-danger" data-decky-action="uninstall" ${managementDisabled}>Uninstall loader</button>`
    : `<button type="button" class="btn-primary" data-decky-action="install" ${managementDisabled}>Install stable</button>`;
  shell(`<div class="page-header"><div><h2>Addons</h2><p>Manage Decky Loader, controller shortcuts, turbo, and X52 HOTAS.</p></div><button id="refresh-addons" class="btn-ghost">Refresh</button></div>
    <div class="stack">
      <div class="section"><h3>Decky Loader</h3><div class="rows">
        <div class="row"><span class="k">Installation</span><span class="v">${escapeHtml(installedLabel)}</span></div>
        <div class="row"><span class="k">System service</span><span class="v"><span class="badge ${status.service_active ? 'badge-ok' : 'badge-warn'}">${escapeHtml(serviceLabel)}</span></span></div>
        <div class="row"><span class="k">Channel</span><span class="v">Latest stable release</span></div>
      </div><div class="btn-row">${controls}</div></div>
      ${managementNotice}
      <div class="field-hint">Install and update follow the official <a href="https://github.com/SteamDeckHomebrew/decky-installer" target="_blank" rel="noopener">SteamDeckHomebrew/decky-installer</a> stable-release scripts. Uninstall preserves plugin data, matching the official normal uninstall.</div>
      ${shortcutsCard(shortcuts)}
      ${turboCard(turbo)}
      ${x52Card(x52)}
    </div>`, { authenticated: true, activeId: 'addons' });

  document.querySelector('#refresh-addons').onclick = () => renderAddons();
  shortcutsData = shortcuts;
  wireShortcuts();
  wireTurbo(turbo);
  wireX52(x52);
  document.querySelectorAll('[data-decky-action]').forEach((button) => button.addEventListener('click', async () => {
    const action = button.dataset.deckyAction;
    const destructive = action === 'uninstall';
    if (!await confirmDialog({
      title: `${action[0].toUpperCase()}${action.slice(1)} Decky Loader`,
      message: destructive
        ? 'Uninstall Decky Loader? Installed plugins and their data are preserved, but the loader service and Steam CEF debugging marker are removed.'
        : `${action === 'install' ? 'Install' : 'Update or repair'} the latest stable Decky Loader release?`,
      confirmLabel: destructive ? 'Uninstall' : 'Continue',
      danger: destructive,
    })) return;
    document.querySelectorAll('[data-decky-action]').forEach((control) => { control.disabled = true; });
    try {
      const result = await json(await managedApi('/addons/decky/action', { method: 'POST', body: JSON.stringify({ action }) }));
      toast(result.message || 'Decky Loader operation completed.', 'ok');
      await renderAddons();
    } catch (error) {
      toast(error.message, 'error');
      await renderAddons();
    }
  }));
}

function renderGpuBody(caps, profiles, active, gpuMetrics) {
  const wrap = document.createElement('div');
  wrap.id = 'gpu-root';
  wrap.className = 'stack';
  const cards = profiles.map((p) => {
    const selected = p.name === active;
    const applied = selected && gpuMetrics?.selected_power_cap_applied === true;
    return `<div class="profile-card${applied ? ' active' : ''}" data-activate="${escapeHtml(p.name)}">
      ${selected ? `<span class="active-tag">${applied ? 'POWER APPLIED' : gpuMetrics?.selected_power_cap_applied === false ? 'SELECTED — NOT APPLIED' : 'SELECTED — POWER READING UNAVAILABLE'}</span>` : ''}
      <h4>${escapeHtml(p.name)}</h4>
      <p class="profile-desc">${escapeHtml(p.description || '')}</p>
      <div class="profile-meta"><span>${p.power_cap_watts}W</span><span>${escapeHtml(p.cpu_governor)}</span>${p.gpu_clock_offset_mhz ? `<span>+${p.gpu_clock_offset_mhz}MHz</span>` : ''}</div>
      ${!p.builtin ? `<div class="btn-row"><button class="btn-sm" data-edit="${escapeHtml(p.name)}">Edit</button><button class="btn-sm btn-danger" data-delete="${escapeHtml(p.name)}">Delete</button></div>` : ''}
    </div>`;
  }).join('');
  const capRow = (label, ok, detail) => `<div class="row"><span class="k">${escapeHtml(label)}</span><span class="v">${ok ? `<span class="badge badge-ok">supported</span>` : `<span class="badge badge-warn">unsupported</span>`}${detail ? ` <span class="field-hint">${escapeHtml(detail)}</span>` : ''}</span></div>`;
  wrap.innerHTML = `
    <div class="section"><h3>Profiles</h3><div class="profile-grid">${cards || '<div class="empty">No profiles.</div>'}</div></div>
    <div class="callout ${caps.runtime_write_authorized ? 'info' : 'warn'}">${caps.runtime_write_authorized ? 'Runtime writes are authorized through SteamShine’s root-owned, fixed-operation helper. Values are validated and the live power cap is verified after every apply.' : 'Runtime writes are not authorized. The selected profile cannot be applied; authenticate here to enable GPU controls.'}</div>
    ${caps.runtime_write_authorized ? '' : '<button id="authorize-gpu" class="btn-primary">Authorize GPU controls</button>'}
    <div class="section"><h3>Detected capabilities</h3><div class="rows">
      ${capRow('GPU power limit', caps.power_cap_supported, caps.power_cap_supported ? `${caps.power_cap_min_watts}–${caps.power_cap_max_watts} W` : undefined)}
      ${capRow('GPU performance level', caps.perf_level_supported)}
      ${capRow('GPU clock/voltage offset (overdrive)', caps.od_clk_voltage_supported, caps.od_clk_voltage_supported ? undefined : 'Not exposed by this GPU/driver — undervolt controls are disabled.')}
      ${capRow('CPU frequency scaling', caps.cpu_freq_supported, caps.cpu_freq_supported ? `${caps.cpu_min_freq_mhz}–${caps.cpu_max_freq_mhz} MHz, governors: ${(caps.cpu_governors || []).join(', ')}` : undefined)}
    </div></div>`;
  return wrap;
}

function wireGpuHandlers(caps, profiles) {
  const root = document.querySelector('#gpu-root');
  root.querySelector('#authorize-gpu')?.addEventListener('click', async () => { if (await authorizeManagement()) await renderGpu(); });
  root.querySelectorAll('[data-activate]').forEach((el) => el.addEventListener('click', async (e) => {
    if (e.target.closest('[data-edit],[data-delete]')) return;
    try { const r = await json(await managedApi(`/gpu/profiles/${encodeURIComponent(el.dataset.activate)}/activate`, { method: 'POST', body: '{}' })); toast(`Applied (${(r.applied || []).length} fields, ${(r.skipped || []).length} skipped)`, 'ok'); renderGpu(); }
    catch (error) { toast(error.message, 'error'); await renderGpu(); }
  }));
  root.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); openProfileForm(caps, profiles.find((p) => p.name === b.dataset.edit)); }));
  root.querySelectorAll('[data-delete]').forEach((b) => b.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!await confirmDialog({ title: 'Delete profile', message: `Delete profile "${b.dataset.delete}"?` })) return;
    try { await json(await api(`/gpu/profiles/${encodeURIComponent(b.dataset.delete)}`, { method: 'DELETE' })); toast('Deleted', 'ok'); renderGpu(); }
    catch (error) { toast(error.message, 'error'); }
  }));
}

/** @brief Edit supported fields while retaining unavailable values from a saved profile. */
function openProfileForm(caps, existing) {
  if (!existing && caps.gpu_present && !caps.power_cap_supported) {
    toast('GPU power limits are unavailable. Authorize GPU controls and refresh before creating a profile.', 'error');
    return;
  }
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const odDisabled = caps.od_clk_voltage_supported ? '' : 'disabled';
  backdrop.innerHTML = `<div class="modal" style="width:min(480px,100%)">
    <h3>${existing ? 'Edit' : 'New'} profile</h3>
    <form id="profile-form" class="stack">
      <label>Name<input name="name" required value="${escapeHtml(existing?.name || '')}" ${existing ? 'readonly' : ''}></label>
      <label>Description<input name="description" value="${escapeHtml(existing?.description || '')}"></label>
      <div class="slider-row"><div class="slider-head"><span>Power limit</span><span class="v" id="pw-out">${existing?.power_cap_watts ?? caps.power_cap_default_watts} W</span></div>
        <input type="range" name="power_cap_watts" min="${caps.power_cap_min_watts || 0}" max="${caps.power_cap_max_watts || 0}" value="${existing?.power_cap_watts ?? (caps.power_cap_default_watts || 0)}" ${caps.power_cap_supported ? '' : 'disabled'}></div>
      <label>CPU governor<select name="cpu_governor">${(caps.cpu_governors || []).map((g) => `<option value="${g}" ${existing?.cpu_governor === g ? 'selected' : ''}>${g}</option>`).join('')}</select></label>
      <div class="slider-row"><div class="slider-head"><span>CPU max clock</span><span class="v" id="cpu-out">${existing?.cpu_max_freq_mhz ?? caps.cpu_max_freq_mhz} MHz</span></div>
        <input type="range" name="cpu_max_freq_mhz" min="${caps.cpu_min_freq_mhz || 0}" max="${caps.cpu_max_freq_mhz || 0}" value="${existing?.cpu_max_freq_mhz ?? (caps.cpu_max_freq_mhz || 0)}" ${caps.cpu_freq_supported ? '' : 'disabled'}></div>
      <div class="slider-row ${odDisabled ? 'unsupported' : ''}"><div class="slider-head"><span>GPU clock offset</span><span class="v" id="clk-out">${existing?.gpu_clock_offset_mhz ?? 0} MHz</span></div>
        <input type="range" name="gpu_clock_offset_mhz" min="-100" max="200" value="${existing?.gpu_clock_offset_mhz ?? 0}" ${odDisabled}></div>
      <div class="slider-row ${odDisabled ? 'unsupported' : ''}"><div class="slider-head"><span>GPU undervolt</span><span class="v" id="v-out">${existing?.gpu_voltage_offset_mv ?? 0} mV</span></div>
        <input type="range" name="gpu_voltage_offset_mv" min="-150" max="0" value="${existing?.gpu_voltage_offset_mv ?? 0}" ${odDisabled}></div>
      <div class="btn-row"><button type="button" class="btn-ghost" data-a="cancel">Cancel</button><button class="btn-primary">Save</button></div>
      <div class="notice"></div>
    </form></div>`;
  document.body.appendChild(backdrop);
  backdrop.querySelectorAll('input[type="range"]').forEach((r) => r.addEventListener('input', () => {
    const out = { power_cap_watts: 'pw-out', cpu_max_freq_mhz: 'cpu-out', gpu_clock_offset_mhz: 'clk-out', gpu_voltage_offset_mv: 'v-out' }[r.name];
    const unit = r.name === 'power_cap_watts' ? 'W' : r.name === 'cpu_max_freq_mhz' ? 'MHz' : r.name === 'gpu_clock_offset_mhz' ? 'MHz' : 'mV';
    if (out) backdrop.querySelector(`#${out}`).textContent = `${r.value} ${unit}`;
  }));
  backdrop.querySelector('[data-a="cancel"]').onclick = () => backdrop.remove();
  backdrop.querySelector('#profile-form').onsubmit = async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    // Disabled controls are absent from FormData; they must not erase saved values.
    const numberField = (name) => form.has(name) ? Number(form.get(name)) : (existing?.[name] ?? 0);
    const payload = {
      name: form.get('name'), description: form.get('description') || '',
      power_cap_watts: numberField('power_cap_watts'), cpu_governor: form.get('cpu_governor') || existing?.cpu_governor || '',
      cpu_max_freq_mhz: numberField('cpu_max_freq_mhz'), gpu_clock_offset_mhz: numberField('gpu_clock_offset_mhz'),
      gpu_voltage_offset_mv: numberField('gpu_voltage_offset_mv'),
    };
    try { await json(await api('/gpu/profiles', { method: 'POST', body: JSON.stringify(payload) })); backdrop.remove(); toast('Saved', 'ok'); renderGpu(); }
    catch (error) { backdrop.querySelector('.notice').textContent = error.message; }
  };
}

/** @brief Render the restart-required SteamOS virtual-display policy form. */
async function renderVirtualDisplayConfig() {
  const config = await json(await api('/config/virtual-display'));
  const candidates = await json(await api('/config/virtual-display/sources')).catch(() => ({ sources: [] }));
  const enabled = config.steamos_virtual_display_enabled === 'enabled';
  const sourceOptions = (candidates.sources || []).map((source) => `<option value="${escapeHtml(source.pid)}">PID ${escapeHtml(source.pid)} — ${escapeHtml(source.description || 'Gamescope')} (${escapeHtml(source.render_node || 'unknown GPU')})</option>`).join('');
  shell(`<div class="page-header"><div><h2>Virtual display</h2><p>Every Moonlight app launch stops stock Game Mode if present and starts a client-sized SteamShine-owned Gamescope. These settings control startup probing and how that owned display is presented. Saving requires a restart.</p></div><a class="btn-ghost btn-sm" href="/sunshine/config">Sunshine settings</a></div>
    <form id="virtual-display-config" class="section stack">
      <div class="field-hint">Invariant: a real Moonlight launch never attaches to stock Gamescope. If stock Game Mode is not running, that absence is treated as normal and the owned session starts directly.</div>
      <div class="checkbox-row"><label style="flex-direction:row-reverse;justify-content:flex-end">Enable custom startup display policy<input name="enabled" type="checkbox" ${enabled ? 'checked' : ''}></label></div>
      <p class="field-hint">Unchecked: startup probing uses the safe automatic default. Moonlight launches still use the owned-session invariant above.</p>
      <label>Startup probe mode<select name="mode"><option value="off" ${config.steamos_virtual_display_mode === 'off' ? 'selected' : ''}>Off — do not create a display during startup probing</option><option value="auto" ${config.steamos_virtual_display_mode === 'auto' ? 'selected' : ''}>Auto — use a verified available source for startup probing</option><option value="force" ${config.steamos_virtual_display_mode === 'force' ? 'selected' : ''}>Force — require an owned display for startup probing</option></select></label>
      <label>Startup Gamescope source<select name="session_source"><option value="auto" ${config.steamos_session_source === 'auto' ? 'selected' : ''}>Auto — verified stock first, then owned</option><option value="existing_gamescope" ${config.steamos_session_source === 'existing_gamescope' ? 'selected' : ''}>Verified stock Game Mode only</option><option value="owned_private" ${config.steamos_session_source === 'owned_private' ? 'selected' : ''}>SteamShine-owned only</option></select></label>
      <p class="field-hint">This source choice is used for startup encoder probing only. A Moonlight app always replaces stock with an owned Gamescope.</p>
      <label>Owned-session local presentation<select name="local_presentation"><option value="auto" ${config.steamos_local_presentation === 'auto' ? 'selected' : ''}>Auto — mirror through KWin when a verified physical output exists; otherwise remote only</option><option value="off" ${config.steamos_local_presentation === 'off' ? 'selected' : ''}>Off — remote only</option><option value="mirror" ${config.steamos_local_presentation === 'mirror' ? 'selected' : ''}>Mirror — require verified KWin and a physical output</option></select></label>
      <label>Startup stock Gamescope PID (0 = automatic)<input name="existing_gamescope_pid" type="number" min="0" step="1" list="gamescope-source-pids" value="${escapeHtml(config.steamos_existing_gamescope_pid || '0')}"></label>
      <datalist id="gamescope-source-pids">${sourceOptions}</datalist>
      <p class="field-hint">${sourceOptions ? 'Verified resident Game Mode candidates are listed above.' : 'No verified resident Game Mode candidate is currently available.'}</p>
      <label>Desktop Steam migration<select name="steam_migration"><option value="auto_idle" ${config.steamos_steam_migration === 'auto_idle' ? 'selected' : ''}>Auto — migrate only a uniquely verified idle Desktop Steam</option><option value="reject" ${config.steamos_steam_migration === 'reject' ? 'selected' : ''}>Reject — do not stop Desktop Steam automatically</option></select></label>
      <p class="field-hint">This applies only to a separate Desktop-mode Steam process. Stock Game Mode handoff is unconditional for a Moonlight launch.</p>
      <div class="checkbox-row"><label style="flex-direction:row-reverse;justify-content:flex-end">Keep the owned Gamescope after Moonlight disconnect<input name="keep_session_alive" type="checkbox" ${config.steamos_keep_session_alive !== 'disabled' ? 'checked' : ''}></label></div>
      <div class="btn-row"><button class="btn-primary">Save policy</button></div>
      <div class="notice"></div>
    </form>`, { authenticated: true, activeId: 'config' });
  document.querySelector('#virtual-display-config').onsubmit = async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      const result = await json(await api('/config/virtual-display', { method: 'POST', body: JSON.stringify({ enabled: form.elements.enabled.checked, mode: form.elements.mode.value, session_source: form.elements.session_source.value, local_presentation: form.elements.local_presentation.value, steam_migration: form.elements.steam_migration.value, stock_session_handoff: config.steamos_stock_session_handoff || 'attach', keep_session_alive: form.elements.keep_session_alive.checked, existing_gamescope_pid: Number(form.elements.existing_gamescope_pid.value) }) }));
      form.querySelector('.notice').textContent = result.message; form.querySelector('.notice').className = 'notice ok';
    } catch (error) { form.querySelector('.notice').textContent = error.message; form.querySelector('.notice').className = 'notice error'; }
  };
}

/** @brief Bind the PIN form inside the client management page. */
async function bindPairingForm() {
  /** @brief Refresh pending approvals without losing the selected request. */
  const loadPairings = async () => {
    const form = document.querySelector('#pairing');
    if (!form) return;
    try {
      const { pairings = [] } = await json(await api('/pairing/pin'));
      if (!form.isConnected) return;
      const select = form.elements.pairing_id;
      const selected = select.value;
      select.innerHTML = '<option value="">Select a pending request</option>' + pairings.map((pairing) => `<option value="${escapeHtml(pairing.id)}">${escapeHtml(pairing.name)} — ${escapeHtml(pairing.address)}</option>`).join('');
      select.value = pairings.some((pairing) => pairing.id === selected) ? selected : pairings.length === 1 ? pairings[0].id : '';
      form.querySelector('.notice').textContent = pairings.length ? '' : 'Start pairing in Moonlight, then refresh requests.';
    } catch (error) {
      form.querySelector('.notice').textContent = error.message;
    }
  };
  document.querySelector('#refresh-pairings').onclick = loadPairings;
  await loadPairings();
  if (!document.querySelector('#pairing')) return;
  document.querySelector('#pairing').onsubmit = async (event) => {
    event.preventDefault();
    try { const data = await json(await api('/pairing/pin', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))) })); event.currentTarget.querySelector('.notice').textContent = data.message; event.currentTarget.querySelector('.notice').className = 'notice ok'; }
    catch (error) { event.currentTarget.querySelector('.notice').textContent = error.message; event.currentTarget.querySelector('.notice').className = 'notice error'; }
  };
}


/** @brief Render paired clients and their revoke actions. */
async function renderClients() {
  const data = await json(await api('/clients'));
  const clients = data.named_certs || [];
  shell(`<div class="page-header"><div><h2>Clients & PIN</h2><p>Pair Moonlight clients and manage their access.</p></div></div>
    <h3>Pair a client</h3>
    <form id="pairing" class="section stack" style="max-width:26rem">
      <label>Pending request<select name="pairing_id" required><option value="">Loading requests…</option></select></label>
      <button type="button" class="btn-sm" id="refresh-pairings">Refresh requests</button>
      <label>Client name<input name="name" maxlength="128" required></label>
      <label>Four digit PIN<input name="pin" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" minlength="4" required></label>
      <button class="btn-primary">Submit PIN</button>
      <div class="notice"></div>
    </form>
    <h3>Paired clients</h3>
    <div class="section"><table><thead><tr><th>Name</th><th></th></tr></thead><tbody>${clients.map((client) => `<tr><td>${escapeHtml(client.name || client.uuid || 'Unknown client')}</td><td style="text-align:right"><button class="btn-sm btn-danger" data-client="${escapeHtml(client.uuid || '')}">Revoke</button></td></tr>`).join('') || '<tr><td colspan="2" class="empty">No paired clients</td></tr>'}</tbody></table></div>`,
  { authenticated: true, activeId: 'clients' });
  await bindPairingForm();
  document.querySelectorAll('[data-client]').forEach((button) => button.addEventListener('click', async () => {
    if (!await confirmDialog({ title: 'Revoke client', message: `Revoke pairing for "${button.closest('tr').querySelector('td').textContent}"?` })) return;
    try { await json(await api(`/clients/${encodeURIComponent(button.dataset.client)}`, { method: 'DELETE' })); renderClients(); } catch (error) { showError(error); }
  }));
}


/** @brief Wire shader-cache setup and saved-volume recovery on Settings. */
function wireStorageSettings(storage) {
  document.querySelectorAll('[data-cache-library]').forEach((button) => button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = 'Copying cache…';
    try {
      const result = await json(await api('/addons/steam-cache/configure', { method: 'POST', body: JSON.stringify({ library_id: button.dataset.cacheLibrary }) }));
      await renderSettings();
      document.querySelector('#cache-result').textContent = result.message + (result.backup_path ? ` Backup: ${result.backup_path}` : '');
    } catch (error) { toast(error.message, 'error'); await renderSettings(); }
  }));
  const storageAction = async (payload) => {
    document.querySelectorAll('[data-restore-volume],#save-mount-settings').forEach((button) => { button.disabled = true; });
    try {
      const result = await json(await managedApi('/addons/storage/action', { method: 'POST', body: JSON.stringify(payload) }));
      toast(result.message, 'ok');
    } catch (error) { toast(error.message, 'error'); }
    await renderSettings();
  };
  document.querySelector('#save-mount-settings').onclick = () => storageAction({ action: 'remember' });
  document.querySelectorAll('[data-restore-volume]').forEach((button) => button.addEventListener('click', async () => {
    const volume = storage.volumes.find((item) => item.uuid === button.dataset.restoreVolume);
    if (!await confirmDialog({ title: 'Restore saved mount', message: `Restore ${volume.label || volume.uuid} at ${volume.target}? A filesystem check will run without repairs. Existing files will be preserved.`, confirmLabel: 'Restore mount', danger: false })) return;
    button.textContent = 'Checking and restoring…';
    await storageAction({ action: 'restore', uuid: volume.uuid });
  }));
}

/** @brief Render release update and storage controls. */
async function renderSettings() {
  const [cache, storage] = await Promise.all([
    api('/addons/steam-cache').then(json).catch((error) => ({ message: error.message })),
    api('/addons/storage').then(json).catch((error) => ({ message: error.message })),
  ]);
  shell(`<div class="page-header"><div><h2>Settings</h2><p>Manage SteamShine on this PC.</p></div></div>
    <div class="stack">
    <div class="section stack"><h3>Release update</h3><p>Download the latest GitHub release, verify its checksum, install it, and restart SteamShine.</p>
    <button id="update-release" class="btn-primary">Update from GitHub release</button><div id="update-notice" class="notice"></div></div>
    ${steamCacheCard(cache)}
    ${storageRecoveryCard(storage)}
    </div>`, { authenticated: true, activeId: 'settings' });
  wireStorageSettings(storage);
  let updateStarted = false;
  const refreshUpdate = async () => {
    if (!document.querySelector('#update-notice')) return;
    try {
      const { state } = await json(await api('/system/update/status'));
      const notice = document.querySelector('#update-notice');
      const button = document.querySelector('#update-release');
      if (!notice || !button) return;
      if (state === 'running' || state === 'pending') {
        notice.textContent = 'Downloading and installing the latest release. Active streams will disconnect when SteamShine restarts.';
        notice.className = 'notice';
        button.disabled = true;
      } else if (state === 'failed') {
        notice.textContent = 'Update failed. Check the steamshine-web-update user unit logs for details.';
        notice.className = 'notice error';
        button.disabled = false;
      } else if (state === 'success') {
        notice.textContent = 'Update completed successfully.';
        notice.className = 'notice ok';
        button.disabled = false;
        if (updateStarted) { updateStarted = false; window.location.reload(); }
      }
    } catch {
      // The service can disappear briefly while the update restarts it.
    }
  };
  await refreshUpdate();
  clearInterval(pollTimer);
  pollTimer = setInterval(refreshUpdate, 2000);
  document.querySelector('#update-release').onclick = async () => {
    if (!await confirmDialog({ title: 'Update SteamShine', message: 'Install the latest GitHub release now? Active streams disconnect when the service restarts.', confirmLabel: 'Update' })) return;
    const button = document.querySelector('#update-release');
    const notice = document.querySelector('#update-notice');
    button.disabled = true;
    try {
      await json(await api('/system/update', { method: 'POST', body: '{}' }));
      updateStarted = true;
      notice.textContent = 'Update job started.';
      notice.className = 'notice ok';
    } catch (error) {
      notice.textContent = error.message; notice.className = 'notice error'; button.disabled = false;
    }
  };
}

const TERMINAL_ACTIVE_SESSION_KEY = 'steamshine:terminal:active-session';

/** @brief Create a PTY session and make it the active browser tab. */
async function createTerminalSession() {
  const result = await json(await api('/terminal/start', { method: 'POST', body: '{}' }));
  sessionStorage.setItem(TERMINAL_ACTIVE_SESSION_KEY, result.id);
  return result.id;
}

/** @brief Stop one PTY session after confirming the destructive action. */
async function stopTerminalSession(session) {
  if (!await confirmDialog({ title: 'End terminal session', message: 'This stops the shell and every process started from it.', confirmLabel: 'End session' })) return false;
  await json(await api('/terminal/stop', {
    method: 'POST',
    body: JSON.stringify({ session_id: session.id, explicit_end_token: session.explicit_end_token, intent: 'explicit_user_end' }),
  }));
  if (sessionStorage.getItem(TERMINAL_ACTIVE_SESSION_KEY) === session.id) sessionStorage.removeItem(TERMINAL_ACTIVE_SESSION_KEY);
  return true;
}

/** @brief Format a retained terminal session for a compact tab label. */
function terminalSessionLabel(session) {
  const suffix = String(session.id).replace(/^terminal-/, '');
  return session.persistent ? `Shell ${suffix} · OS managed` : (session.name || `Shell ${suffix}`);
}

/**
 * @brief Install a frame-coalesced touch scroller for an xterm viewport.
 *
 * Mobile browsers can deliver several moves per frame, so coalescing their
 * pixel deltas keeps the terminal attached to the finger without repeatedly
 * rendering stale intermediate positions. Scrolling is applied through
 * xterm's buffer API instead of mutating the viewport DOM, which xterm can
 * overwrite on mobile render cycles. A short decaying glide preserves
 * native-like momentum after the finger is released. Touch gestures always
 * operate the local history viewport, including when tmux advertises mouse
 * tracking; otherwise tmux mouse mode and `touch-action: none` leave mobile
 * users with no way to reach scrollback.
 *
 * @param host Element containing the opened xterm instance.
 * @param terminal Open xterm terminal controlled by the viewport.
 * @param scrollRemote Callback that returns true after forwarding lines to a
 * remote history owner such as tmux, or false to use xterm's local buffer.
 * @return Cleanup callback that removes listeners and pending animation frames.
 */
function installTerminalTouchScroller(host, terminal, scrollRemote) {
  const viewport = host.querySelector('.xterm-viewport');
  if (!viewport) return () => {};

  const dragGain = 1.55;
  const maximumVelocity = 3;

  let touchId = null;
  let lastY = 0;
  let lastTime = 0;
  let pendingPixels = 0;
  let velocity = 0;
  let moved = false;
  let scrollFrame = 0;
  let momentumFrame = 0;
  let momentumTime = 0;

  /** @brief Find the tracked finger in one TouchList-compatible collection. */
  const findTouch = (touches) => Array.from(touches || []).find((touch) => touch.identifier === touchId);

  /** @brief Apply all input received during the current display frame at once. */
  const flushScroll = () => {
    scrollFrame = 0;
    const row = host.querySelector('.xterm-rows > div');
    const lineHeight = row?.getBoundingClientRect().height || 16;
    const lines = pendingPixels < 0 ? Math.ceil(pendingPixels / lineHeight) : Math.floor(pendingPixels / lineHeight);
    if (!lines) return;
    pendingPixels -= lines * lineHeight;
    if (scrollRemote(lines)) return;
    const before = terminal.buffer.active.viewportY;
    terminal.scrollLines(lines);
    if (terminal.buffer.active.viewportY === before) {
      pendingPixels = 0;
      velocity = 0;
    }
  };

  /** @brief Queue one viewport update without forcing layout for every touchmove. */
  const queueScroll = (pixels) => {
    pendingPixels += pixels;
    if (!scrollFrame) scrollFrame = requestAnimationFrame(flushScroll);
  };

  /** @brief Continue a released swipe with native-like mobile momentum. */
  const glide = (time) => {
    const elapsed = Math.min(32, time - momentumTime);
    momentumTime = time;
    queueScroll(velocity * elapsed);
    velocity *= Math.pow(0.95, elapsed / (1000 / 60));
    if (Math.abs(velocity) >= 0.02) momentumFrame = requestAnimationFrame(glide);
    else momentumFrame = 0;
  };

  /** @brief Begin tracking a single-finger terminal gesture. */
  const onTouchStart = (event) => {
    if (event.touches.length !== 1) return;
    cancelAnimationFrame(momentumFrame);
    momentumFrame = 0;
    const touch = event.touches[0];
    touchId = touch.identifier;
    lastY = touch.clientY;
    lastTime = performance.now();
    velocity = 0;
    moved = false;
    event.stopImmediatePropagation();
  };

  /** @brief Accumulate a touch delta and render it at most once per frame. */
  const onTouchMove = (event) => {
    if (touchId === null) return;
    const touch = findTouch(event.touches);
    if (!touch) return;
    const now = performance.now();
    const delta = lastY - touch.clientY;
    const elapsed = Math.max(1, now - lastTime);
    lastY = touch.clientY;
    lastTime = now;
    if (delta) {
      moved = true;
      const amplifiedDelta = delta * dragGain;
      const instantaneous = Math.max(-maximumVelocity, Math.min(maximumVelocity, amplifiedDelta / elapsed));
      velocity = velocity * 0.25 + instantaneous * 0.75;
      queueScroll(amplifiedDelta);
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  /** @brief Finish a touch gesture, focusing taps and gliding swipes. */
  const onTouchEnd = (event) => {
    if (touchId === null || (event.type !== 'touchcancel' && !findTouch(event.changedTouches))) return;
    if (!moved) terminal.focus();
    else if (event.type !== 'touchcancel' && Math.abs(velocity) >= 0.02) {
      momentumTime = performance.now();
      momentumFrame = requestAnimationFrame(glide);
    }
    touchId = null;
    event.stopImmediatePropagation();
  };

  const options = { capture: true, passive: false };
  host.addEventListener('touchstart', onTouchStart, options);
  host.addEventListener('touchmove', onTouchMove, options);
  host.addEventListener('touchend', onTouchEnd, options);
  host.addEventListener('touchcancel', onTouchEnd, options);
  return () => {
    cancelAnimationFrame(scrollFrame);
    cancelAnimationFrame(momentumFrame);
    host.removeEventListener('touchstart', onTouchStart, options);
    host.removeEventListener('touchmove', onTouchMove, options);
    host.removeEventListener('touchend', onTouchEnd, options);
    host.removeEventListener('touchcancel', onTouchEnd, options);
  };
}

// BEGIN terminal-layout (pure helpers; tests/web/terminal-layout.test.mjs evaluates this block)
/** Rows a full-screen CLI needs for dialogs such as the Claude Code workspace-trust screen. */
const TERMINAL_MIN_ROWS = 24;
const TERMINAL_FONT_MIN = 8;
const TERMINAL_FONT_MAX = 20;
const TERMINAL_MAX_LEVEL = 5;
const TERMINAL_PREFS_KEY = 'steamshine:terminal:prefs';

/** @brief Clamp a terminal font size to the supported range. */
function clampTerminalFont(size) {
  const value = Math.round(Number(size));
  if (!Number.isFinite(value)) return 12;
  return Math.min(TERMINAL_FONT_MAX, Math.max(TERMINAL_FONT_MIN, value));
}

/** @brief Normalize stored terminal view preferences (unknown or corrupt input yields defaults). */
function normalizeTerminalPrefs(raw, defaultFont) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    fontSize: clampTerminalFont(source.fontSize ?? defaultFont),
    keysHidden: source.keysHidden === true,
    autoRows: source.autoRows !== false,
    fullscreen: false, // Always reopen with the page navigation visible.
  };
}

/**
 * @brief Describe the terminal chrome at a density level.
 *
 * Level 0 is the user's own choice. Each higher level gives up one more piece of
 * chrome (font, tab row, key bar, action buttons, smallest font) so a narrow
 * phone screen can still show TERMINAL_MIN_ROWS rows to full-screen CLIs.
 */
function terminalLayoutForLevel(level, prefs) {
  const layout = { fontSize: clampTerminalFont(prefs.fontSize), hideTabs: false, hideKeys: Boolean(prefs.keysHidden), minimalHeader: false };
  if (level >= 1) layout.fontSize = Math.min(layout.fontSize, 10);
  if (level >= 2) layout.hideTabs = true;
  if (level >= 3) layout.hideKeys = true;
  if (level >= 4) layout.minimalHeader = true;
  if (level >= 5) layout.fontSize = TERMINAL_FONT_MIN;
  return layout;
}

/**
 * @brief Pick the lightest density level that yields enough rows.
 *
 * @param rowsAtLevel Callback that applies a level and returns the row count it would allow.
 * @param minRows Rows wanted.
 * @return The first sufficient level, or the maximum level when none is.
 */
function pickTerminalLevel(rowsAtLevel, minRows) {
  for (let level = 0; level < TERMINAL_MAX_LEVEL; level += 1) {
    if (rowsAtLevel(level) >= minRows) return level;
  }
  rowsAtLevel(TERMINAL_MAX_LEVEL);
  return TERMINAL_MAX_LEVEL;
}
// END terminal-layout

/** @brief Render a ControlDeck-style multi-session PTY terminal. */
async function renderTerminal() {
  let status = await json(await api('/terminal/status'));
  let sessions = Array.isArray(status.sessions) ? status.sessions : [];
  if (sessions.length === 0) {
    try {
      await createTerminalSession();
      status = await json(await api('/terminal/status'));
      sessions = Array.isArray(status.sessions) ? status.sessions : [];
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  const rememberedId = sessionStorage.getItem(TERMINAL_ACTIVE_SESSION_KEY);
  let active = sessions.find((session) => session.id === rememberedId && session.running);
  if (!active) active = sessions.find((session) => session.running);
  if (active) sessionStorage.setItem(TERMINAL_ACTIVE_SESSION_KEY, active.id);

  const tabs = sessions.map((session) => `<div class="terminal-tab${active?.id === session.id ? ' active' : ''}${session.running ? '' : ' exited'}">
      <button type="button" class="terminal-tab-main" data-terminal-session="${escapeHtml(session.id)}" ${session.running ? '' : 'disabled'}>
        <span class="terminal-session-dot"></span><span>${escapeHtml(terminalSessionLabel(session))}</span>
      </button>
      <button type="button" class="terminal-tab-close" data-terminal-close="${escapeHtml(session.id)}" aria-label="End ${escapeHtml(terminalSessionLabel(session))}">×</button>
    </div>`).join('');

  shell(`<div class="terminal-root" id="terminal-root">
      <div class="terminal-header">
        <h2 class="terminal-title">Terminal</h2>
        <div class="terminal-tabs" id="terminal-tabs">${tabs}</div>
        <div class="terminal-actions">
          <span class="terminal-connection" id="term-connection"><span></span>${active ? 'Connecting…' : 'No active session'}</span>
          <a id="term-trust" class="btn btn-ghost btn-sm" href="https://${escapeHtml(location.hostname)}:${Number(status.ws_port)}/" target="_blank" rel="noopener" hidden>Trust connection</a>
          <span class="terminal-view" role="group" aria-label="Terminal view">
            <button type="button" id="term-font-down" class="btn-ghost btn-sm" aria-label="Smaller text" title="Smaller text (more rows)" ${active ? '' : 'disabled'}>A&minus;</button>
            <button type="button" id="term-font-up" class="btn-ghost btn-sm" aria-label="Larger text" title="Larger text" ${active ? '' : 'disabled'}>A+</button>
            <button type="button" id="term-keys" class="btn-ghost btn-sm" aria-pressed="true" title="Show or hide the key bar" ${active ? '' : 'disabled'}>Keys</button>
            <button type="button" id="term-auto" class="btn-ghost btn-sm" aria-pressed="true" title="Automatically make room for ${TERMINAL_MIN_ROWS} rows" ${active ? '' : 'disabled'}>Rows</button>
            <button type="button" id="term-full" class="btn-ghost btn-sm" aria-pressed="false" title="Full screen" ${active ? '' : 'disabled'}>Full</button>
          </span>
          <button type="button" id="term-copy" class="btn-ghost btn-sm" ${active ? '' : 'disabled'}>Copy</button>
          <button type="button" id="term-paste" class="btn-ghost btn-sm" ${active ? '' : 'disabled'}>Paste</button>
          <button type="button" id="term-new" class="btn-primary btn-sm">+ New</button>
          <button type="button" id="term-end" class="btn-danger btn-sm" ${active ? '' : 'disabled'}>End</button>
        </div>
      </div>
      ${active ? `<div class="terminal-stage">
        <div id="term-host" class="terminal-host" data-terminal-host></div>
        <div class="terminal-keybar" data-terminal-helper>
          <button type="button" data-key="Escape">Esc</button><button type="button" data-key="Tab">Tab</button><button type="button" data-key="ControlLeft">Ctrl</button>
          <button type="button" data-key="ArrowUp">↑</button><button type="button" data-key="ArrowDown">↓</button><button type="button" data-key="ArrowLeft">←</button><button type="button" data-key="ArrowRight">→</button>
          <button type="button" data-seq="enter">Enter</button><button type="button" data-seq="interrupt">^C</button><button type="button" data-seq="eof">^D</button>
          <button type="button" data-seq="suspend">^Z</button><button type="button" data-seq="clear">^L</button>
        </div>
      </div>` : '<div class="terminal-empty"><p>No running terminal session.</p><button type="button" class="btn-primary" data-terminal-create>Start a session</button></div>'}
    </div>
    <link rel="stylesheet" href="/steamshine/vendor/xterm/xterm.css">`, { authenticated: true, activeId: 'terminal' });

  const rerender = () => render().catch(showError);
  const startSession = async () => {
    try { await createTerminalSession(); rerender(); } catch (error) { toast(error.message, 'error'); }
  };
  document.querySelector('#term-new').onclick = startSession;
  document.querySelector('[data-terminal-create]')?.addEventListener('click', startSession);
  document.querySelectorAll('[data-terminal-session]').forEach((button) => button.addEventListener('click', () => {
    sessionStorage.setItem(TERMINAL_ACTIVE_SESSION_KEY, button.dataset.terminalSession);
    rerender();
  }));
  document.querySelectorAll('[data-terminal-close]').forEach((button) => button.addEventListener('click', async () => {
    const session = sessions.find((candidate) => candidate.id === button.dataset.terminalClose);
    try { if (session && await stopTerminalSession(session)) rerender(); } catch (error) { toast(error.message, 'error'); }
  }));

  if (!active) return;
  document.querySelector('#term-end').onclick = async () => {
    try { if (await stopTerminalSession(active)) rerender(); } catch (error) { toast(error.message, 'error'); }
  };

  await loadScriptOnce('/steamshine/vendor/xterm/xterm.js');
  await loadScriptOnce('/steamshine/vendor/xterm/addon-fit.js');
  const root = document.querySelector('#terminal-root');
  const host = document.querySelector('#term-host');
  const connection = document.querySelector('#term-connection');
  const trustConnection = document.querySelector('#term-trust');
  const ctrlButton = document.querySelector('[data-key="ControlLeft"]');
  const defaultFont = matchMedia('(max-width: 600px)').matches ? 12 : 13;
  let storedPrefs = null;
  try { storedPrefs = JSON.parse(localStorage.getItem(TERMINAL_PREFS_KEY) || 'null'); } catch { storedPrefs = null; }
  const terminalPrefs = normalizeTerminalPrefs(storedPrefs, defaultFont);
  const savePrefs = () => { try { localStorage.setItem(TERMINAL_PREFS_KEY, JSON.stringify(terminalPrefs)); } catch { /* private mode */ } };
  const fitAddon = new window.FitAddon.FitAddon();
  terminalInstance = new window.Terminal({
    convertEol: true,
    cursorBlink: true,
    cursorStyle: 'bar',
    fontFamily: '"Cascadia Mono", "SFMono-Regular", Consolas, "Liberation Mono", monospace',
    fontSize: terminalPrefs.fontSize,
    lineHeight: 1.15,
    scrollback: 10000,
    scrollOnUserInput: true,
    theme: { background: '#050506', foreground: '#f2f3f5', cursor: '#f2f3f5', selectionBackground: '#64748b80' },
  });
  terminalInstance.loadAddon(fitAddon);
  terminalInstance.open(host);
  const disposeTouchScroller = installTerminalTouchScroller(host, terminalInstance, (lines) => {
    if (!active.persistent || !terminalInputReady || terminalSocket?.readyState !== WebSocket.OPEN) return false;
    terminalSocket.send(JSON.stringify({ type: 'scroll', lines }));
    return true;
  });

  let disposed = false;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let fitFrame = 0;
  let ctrlActive = false;
  let composing = false;
  let sessionRunning = active.running;
  let socketGeneration = 0;
  let terminalInputReady = false;

  const terminalStreamPath = '/api/steamshine/v1/terminal/stream';
  const directTerminalUrl = `wss://${location.hostname}:${status.ws_port}${terminalStreamPath}`;
  const standardHttpsOrigin = location.protocol === 'https:' && (!location.port || location.port === '443');
  const terminalSocketUrls = standardHttpsOrigin
    ? [`wss://${location.host}${terminalStreamPath}`, directTerminalUrl]
    : [directTerminalUrl];
  let terminalSocketUrlIndex = 0;

  /**
   * @brief Update the compact connection badge without moving terminal geometry.
   *
   * @param label User-facing connection state.
   * @param state Machine-readable badge state.
   * @param offerTrust Whether to show the legacy direct-port certificate link.
   */
  const setConnectionState = (label, state, offerTrust = false) => {
    connection.lastChild.textContent = label;
    connection.dataset.state = state;
    trustConnection.hidden = !offerTrust;
  };

  const keysButton = document.querySelector('#term-keys');
  const autoButton = document.querySelector('#term-auto');
  const fullButton = document.querySelector('#term-full');
  const keybar = document.querySelector('.terminal-keybar');

  /** @brief Apply one density layout to the chrome and xterm font (no fit). */
  const applyLayout = (layout) => {
    root.dataset.hideTabs = String(layout.hideTabs);
    root.dataset.minimalHeader = String(layout.minimalHeader);
    if (keybar) keybar.hidden = layout.hideKeys;
    if (terminalInstance.options.fontSize !== layout.fontSize) terminalInstance.options.fontSize = layout.fontSize;
  };

  /** @brief Reflect the stored preferences on the toggle buttons and the root. */
  const syncViewControls = () => {
    keysButton.setAttribute('aria-pressed', String(!terminalPrefs.keysHidden));
    autoButton.setAttribute('aria-pressed', String(terminalPrefs.autoRows));
    fullButton.setAttribute('aria-pressed', String(terminalPrefs.fullscreen));
    root.classList.toggle('terminal-fullscreen', terminalPrefs.fullscreen);
    document.documentElement.classList.toggle('terminal-fullscreen-active', terminalPrefs.fullscreen);
  };
  syncViewControls();

  /**
   * @brief Apply the visible viewport height, then fit xterm on the next frame.
   *
   * When automatic rows are on, give up chrome step by step (see
   * terminalLayoutForLevel) until the PTY has at least TERMINAL_MIN_ROWS rows.
   * xterm's resize event reports the final size to the PTY.
   */
  const scheduleFit = () => {
    if (disposed || composing || fitFrame) return;
    fitFrame = requestAnimationFrame(() => {
      fitFrame = 0;
      if (disposed || composing || !host.isConnected) return;
      const viewport = window.visualViewport;
      const visibleBottom = (viewport?.offsetTop || 0) + (viewport?.height || innerHeight);
      if (terminalPrefs.fullscreen) {
        root.style.top = `${viewport?.offsetTop || 0}px`;
        root.style.height = `${Math.max(120, viewport?.height || innerHeight)}px`;
      } else {
        root.style.top = '';
        const bottomChrome = matchMedia('(max-width: 860px)').matches ? 68 : 16;
        root.style.height = `${Math.max(260, visibleBottom - root.getBoundingClientRect().top - bottomChrome)}px`;
      }
      const rowsAtLevel = (level) => {
        applyLayout(terminalLayoutForLevel(level, terminalPrefs));
        return fitAddon.proposeDimensions()?.rows || 0;
      };
      const level = terminalPrefs.autoRows ? pickTerminalLevel(rowsAtLevel, TERMINAL_MIN_ROWS) : (rowsAtLevel(0), 0);
      // Measure every candidate first so the PTY only sees the final size.
      fitAddon.fit();
      root.dataset.densityLevel = String(level);
      connection.title = `${terminalInstance.cols} columns x ${terminalInstance.rows} rows`;
    });
  };

  /**
   * @brief Send interactive input after retained terminal output has replayed.
   *
   * xterm.js answers terminal capability queries while parsing output. Retained
   * tmux history can contain queries that are no longer current, so forwarding
   * xterm's primary or secondary Device Attributes replies would inject strings
   * such as `0;276;0c` at the shell prompt. These protocol replies are never
   * interactive user input and are removed regardless of callback timing.
   */
  const sendInput = (data) => {
    if (!data || !terminalInputReady) return;
    data = data.replace(/\x1b\[(?:\?|>)[0-9;]*c/g, '');
    if (!data) return;
    if (ctrlActive && data.length === 1) {
      const code = data.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) data = String.fromCharCode(code & 31);
      ctrlActive = false;
      ctrlButton.classList.remove('active');
    }
    if (terminalSocket?.readyState === WebSocket.OPEN) terminalSocket.send(JSON.stringify({ type: 'input', data }));
  };

  /**
   * @brief Report this viewer's fitted geometry and request a full repaint.
   *
   * xterm only emits resize events when its own size changes, so a reconnect
   * at an unchanged size would otherwise leave tmux drawing for the geometry
   * of an earlier viewer. The repaint replaces replayed output entirely.
   */
  const synchronizeGeometry = () => {
    if (disposed || terminalSocket?.readyState !== WebSocket.OPEN) return;
    if (!composing && host.isConnected) fitAddon.fit();
    const { cols, rows } = terminalInstance;
    terminalSocket.send(JSON.stringify({ type: 'resize', cols, rows, redraw: Boolean(active.persistent) }));
  };

  terminalInstance.onData(sendInput);
  terminalInstance.onResize(({ cols, rows }) => {
    if (terminalSocket?.readyState === WebSocket.OPEN) terminalSocket.send(JSON.stringify({ type: 'resize', cols, rows }));
  });

  document.querySelectorAll('.terminal-keybar button').forEach((button) => {
    const keepFocus = (event) => event.preventDefault();
    button.addEventListener('pointerdown', keepFocus);
    button.addEventListener('mousedown', keepFocus);
  });
  document.querySelectorAll('.terminal-keybar [data-key]').forEach((button) => button.addEventListener('click', () => {
    if (button.dataset.key === 'ControlLeft') {
      ctrlActive = !ctrlActive;
      button.classList.toggle('active', ctrlActive);
      return;
    }
    const keyMap = { Escape: '\x1b', Tab: '\t', ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowLeft: '\x1b[D', ArrowRight: '\x1b[C' };
    sendInput(keyMap[button.dataset.key] || '');
  }));
  const helperSequences = { enter: '\r', interrupt: '\x03', eof: '\x04', suspend: '\x1a', clear: '\x0c' };
  document.querySelectorAll('.terminal-keybar [data-seq]').forEach((button) => button.addEventListener('click', () => sendInput(helperSequences[button.dataset.seq] || '')));

  const changeView = (mutate) => { mutate(); savePrefs(); syncViewControls(); scheduleFit(); };
  document.querySelector('#term-font-down').onclick = () => changeView(() => { terminalPrefs.fontSize = clampTerminalFont(terminalPrefs.fontSize - 1); });
  document.querySelector('#term-font-up').onclick = () => changeView(() => { terminalPrefs.fontSize = clampTerminalFont(terminalPrefs.fontSize + 1); });
  keysButton.onclick = () => changeView(() => { terminalPrefs.keysHidden = !terminalPrefs.keysHidden; });
  autoButton.onclick = () => changeView(() => { terminalPrefs.autoRows = !terminalPrefs.autoRows; });
  fullButton.onclick = () => changeView(() => { terminalPrefs.fullscreen = !terminalPrefs.fullscreen; });
  document.querySelectorAll('.terminal-view button').forEach((button) => {
    button.addEventListener('pointerdown', (event) => event.preventDefault());
    button.addEventListener('mousedown', (event) => event.preventDefault());
  });

  document.querySelector('#term-copy').onclick = async () => {
    const selected = terminalInstance.getSelection();
    if (!selected) { toast('Select terminal text first.'); return; }
    try { await navigator.clipboard.writeText(selected); terminalInstance.clearSelection(); toast('Copied.', 'ok'); }
    catch { toast('Clipboard access is unavailable. Use the browser copy command.', 'error'); }
  };
  document.querySelector('#term-paste').onclick = async () => {
    try {
      let text = await navigator.clipboard.readText();
      text = text.replace(/\r?\n/g, '\r');
      if (text.includes('\r')) text = `\x1b[200~${text}\x1b[201~`;
      sendInput(text);
      terminalInstance.focus();
    } catch {
      terminalInstance.focus();
      toast('Clipboard access is unavailable. Use the keyboard paste command.', 'error');
    }
  };

  /** @brief Open a generation-guarded WebSocket and replay its session history. */
  const connect = () => {
    if (disposed || !sessionRunning) return;
    const previous = terminalSocket;
    terminalSocket = null;
    if (previous) previous.close();
    const generation = ++socketGeneration;
    const socketUrlIndex = terminalSocketUrlIndex;
    const socketUrl = terminalSocketUrls[socketUrlIndex];
    const directSocket = socketUrl === directTerminalUrl;
    const socket = new WebSocket(socketUrl);
    let connectionErrored = false;
    socket.binaryType = 'arraybuffer';
    terminalSocket = socket;
    terminalInputReady = false;
    host.classList.add('replaying');
    terminalInstance.reset();
    setConnectionState(reconnectAttempt ? 'Reconnecting…' : 'Connecting…', 'connecting');
    socket.onopen = () => {
      if (disposed || generation !== socketGeneration || socket !== terminalSocket) return;
      reconnectAttempt = 0;
      socket.send(JSON.stringify({ type: 'auth', csrf_token: csrfToken, session_id: active.id }));
      scheduleFit();
    };
    socket.onmessage = (event) => {
      if (disposed || generation !== socketGeneration || socket !== terminalSocket) return;
      if (typeof event.data === 'string') {
        let control;
        try { control = JSON.parse(event.data); } catch { return; }
        if (control.type === 'ready') {
          terminalInstance.write('', () => {
            if (disposed || generation !== socketGeneration) return;
            host.classList.remove('replaying');
            terminalInputReady = true;
            setConnectionState('Connected', 'open');
            synchronizeGeometry();
          });
        }
        return;
      }
      terminalInstance.write(new Uint8Array(event.data));
    };
    socket.onclose = () => {
      if (disposed || generation !== socketGeneration || socket !== terminalSocket) return;
      terminalSocket = null;
      terminalInputReady = false;
      reconnectAttempt += 1;
      if (connectionErrored && terminalSocketUrls.length > 1) {
        terminalSocketUrlIndex = (socketUrlIndex + 1) % terminalSocketUrls.length;
      }
      const trustRequired = connectionErrored && directSocket;
      setConnectionState(
        trustRequired ? 'Direct terminal connection was rejected; retrying the secure route…' : 'Reconnecting through secure Web access…',
        connectionErrored ? 'error' : 'connecting',
        trustRequired,
      );
      const delay = Math.min(5000, 250 * (2 ** Math.min(reconnectAttempt - 1, 5)));
      reconnectTimer = setTimeout(connect, delay);
    };
    socket.onerror = () => {
      connectionErrored = true;
      if (generation === socketGeneration) {
        setConnectionState(
          directSocket ? 'Direct terminal connection was rejected; retrying the secure route…' : 'Secure terminal route unavailable; trying the direct fallback…',
          'error',
          directSocket,
        );
      }
    };
  };

  const resizeObserver = new ResizeObserver(scheduleFit);
  resizeObserver.observe(root);
  resizeObserver.observe(host);
  const onViewportChange = () => scheduleFit();
  const onVisibilityChange = () => {
    if (document.visibilityState !== 'visible' || disposed) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    connect();
  };
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('online', onVisibilityChange);
  window.visualViewport?.addEventListener('resize', onViewportChange);
  window.visualViewport?.addEventListener('scroll', onViewportChange);
  document.addEventListener('visibilitychange', onVisibilityChange);
  const textarea = host.querySelector('.xterm-helper-textarea');
  const onCompositionStart = () => { composing = true; };
  const onCompositionEnd = () => {
    composing = false;
    requestAnimationFrame(() => requestAnimationFrame(scheduleFit));
  };
  textarea?.addEventListener('compositionstart', onCompositionStart);
  textarea?.addEventListener('compositionend', onCompositionEnd);

  terminalCleanup = () => {
    disposed = true;
    socketGeneration += 1;
    clearTimeout(reconnectTimer);
    cancelAnimationFrame(fitFrame);
    resizeObserver.disconnect();
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('online', onVisibilityChange);
    window.visualViewport?.removeEventListener('resize', onViewportChange);
    window.visualViewport?.removeEventListener('scroll', onViewportChange);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    textarea?.removeEventListener('compositionstart', onCompositionStart);
    textarea?.removeEventListener('compositionend', onCompositionEnd);
    disposeTouchScroller();
    if (terminalSocket) terminalSocket.close();
    terminalSocket = null;
    terminalInstance?.dispose();
    terminalInstance = null;
    document.documentElement.classList.remove('terminal-fullscreen-active');
  };

  scheduleFit();
  connect();
  pollTimer = setInterval(async () => {
    try {
      const current = await json(await api('/terminal/status'));
      const session = current.sessions?.find((candidate) => candidate.id === active.id);
      if (!session?.running) {
        sessionRunning = false;
        setConnectionState('Session exited', 'error');
        terminalSocket?.close();
      }
    } catch {
      // WebSocket reconnect state already communicates temporary outages.
    }
  }, 4000);
}

const loadedScripts = new Set();
function loadScriptOnce(src) {
  if (loadedScripts.has(src)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src;
    el.onload = () => { loadedScripts.add(src); resolve(); };
    el.onerror = reject;
    document.body.appendChild(el);
  });
}

/** @brief Invalidate the current session and return to login. */
async function logout() {
  stopPolling();
  if (terminalSocket) { terminalSocket.close(); terminalSocket = null; }
  try { await json(await api('/auth/logout', { method: 'POST', body: '{}' })); } finally { csrfToken = ''; navigate('/steamshine/login'); }
}

/** @brief Poll for a rejected PC shutdown while the management server is still available. */
async function monitorHostShutdown() {
  for (let attempt = 0; attempt < 15; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      const result = await json(await api('/system/shutdown/status'));
      if (result.state === 'failed') {
        toast('PC shutdown was refused. Check the SteamShine logs and try again.', 'error');
        await render();
        return;
      }
      if (result.state === 'accepted') return;
    } catch {
      // The service may have already stopped as the PC powers off.
      return;
    }
  }
  toast('The PC did not confirm shutdown. Check the SteamShine logs.', 'error');
}

/** @brief Confirm and request an application restart or PC shutdown. */
async function lifecycleAction(action) {
  const restarting = action === 'restart';
  const label = restarting ? 'Restart SteamShine' : 'Shut down PC';
  const confirmed = await confirmDialog({
    title: label,
    message: restarting
      ? 'Restart SteamShine now? Active streams disconnect. The Game Mode handoff is reset before reconnecting.'
      : 'Shut down this PC now? Active streams and terminal sessions will end.',
    confirmLabel: restarting ? 'Restart' : 'Shut down PC',
  });
  if (!confirmed) return;
  try {
    await json(await api(`/system/${action}`, { method: 'POST', body: '{}' }));
    stopPolling();
    shell(`<div class="auth-card"><div class="brand"><img src="/steamshine/images/logo-mark-64.png" alt="SteamShine"><div class="brand-text"><h1>${escapeHtml(restarting ? 'SteamShine is restarting' : 'PC shutdown requested')}</h1></div></div><p>${escapeHtml(restarting ? 'Resetting the Game Mode handoff and reconnecting.' : 'Waiting for the PC to shut down.')}</p></div>`);
    if (restarting) setTimeout(() => window.location.reload(), 8000);
    else monitorHostShutdown().catch((error) => toast(error.message, 'error'));
  } catch (error) {
    toast(error.message, 'error');
  }
}

/** @brief Choose a setup, login, or authenticated view from the shared facade state. */
async function render() {
  const setup = await json(await api('/setup/status'));
  if (!setup.configured) return renderSetup();
  const sessionResponse = await api('/session');
  if (sessionResponse.status === 401) return renderLogin();
  await renderAuthenticated(await json(sessionResponse));
}

window.addEventListener('popstate', () => render().catch(showError));
render().catch(showError);
