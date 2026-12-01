/**
 * ZenBot Local Desktop Control Center App
 * Runs a strict localhost-only HTTP + SSE dashboard (127.0.0.1) protected by a per-session token,
 * and opens in Edge/Chrome chromeless App Mode so it looks and behaves like a native desktop app.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const ctl = require('./ctl');

const SESSION_TOKEN = crypto.randomBytes(32).toString('hex');

function findBrowserAppExe() {
    const candidates = [
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(process.env['LOCALAPPDATA'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(process.env['LOCALAPPDATA'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
    ];
    for (const p of candidates) {
        if (p && fs.existsSync(p)) return p;
    }
    return null;
}

function openAppWindow(url) {
    const browserExe = findBrowserAppExe();
    if (browserExe) {
        const child = spawn(browserExe, [`--app=${url}`, '--window-size=1180,820'], {
            detached: true,
            stdio: 'ignore'
        });
        child.unref();
        return { launchedWith: path.basename(browserExe), mode: 'app' };
    }
    const fallback = spawn('cmd.exe', ['/c', 'start', '""', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
    });
    fallback.unref();
    return { launchedWith: 'default-browser', mode: 'tab' };
}

function readJsonBody(req, maxBytes = 64 * 1024) {
    return new Promise((resolve, reject) => {
        let total = 0;
        const chunks = [];
        req.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
                reject(new Error('Request body too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            try {
                const raw = Buffer.concat(chunks).toString('utf8').trim();
                resolve(raw ? JSON.parse(raw) : {});
            } catch (e) {
                reject(new Error('Invalid JSON payload'));
            }
        });
        req.on('error', reject);
    });
}

function buildHtmlApp(token) {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>ZenBot Control Center</title>
<style>
  :root {
    --bg: #0b0f17;
    --panel: #121826;
    --panel-alt: #171f31;
    --border: #263147;
    --text: #e6edf7;
    --muted: #8b9bb4;
    --accent: #5865f2;
    --accent-hover: #4752c4;
    --green: #22c55e;
    --amber: #f59e0b;
    --red: #ef4444;
    --cyan: #06b6d4;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
    background: radial-gradient(circle at top right, #16213e 0%, var(--bg) 52%);
    color: var(--text);
    min-height: 100vh;
    display: flex;
    flex-direction: column;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 16px 24px;
    border-bottom: 1px solid var(--border);
    background: rgba(18, 24, 38, 0.9);
    backdrop-filter: blur(8px);
    gap: 16px;
    flex-wrap: wrap;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .logo {
    width: 38px;
    height: 38px;
    border-radius: 10px;
    background: linear-gradient(135deg, var(--accent), var(--cyan));
    display: grid;
    place-items: center;
    font-weight: 800;
    font-size: 18px;
    letter-spacing: -0.5px;
    box-shadow: 0 6px 20px rgba(88, 101, 242, 0.35);
  }
  .brand h1 { margin: 0; font-size: 18px; font-weight: 700; }
  .brand small { color: var(--muted); font-size: 12px; display: block; }
  .header-right {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    border: 1px solid var(--border);
    background: var(--panel-alt);
  }
  .dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: var(--red);
  }
  .pill.online .dot { background: var(--green); box-shadow: 0 0 8px var(--green); }
  .pill.maintenance .dot { background: var(--amber); box-shadow: 0 0 8px var(--amber); }
  .pill.offline .dot { background: var(--red); }
  .pill.security { color: #86efac; border-color: rgba(34, 197, 94, 0.35); }
  main {
    flex: 1;
    padding: 20px 24px;
    display: grid;
    grid-template-columns: 380px 1fr;
    gap: 20px;
    max-width: 1440px;
    width: 100%;
    margin: 0 auto;
  }
  @media (max-width: 960px) {
    main { grid-template-columns: 1fr; }
  }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 16px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
  }
  .stack { display: flex; flex-direction: column; gap: 16px; }
  .card h2 {
    margin: 0 0 12px 0;
    font-size: 13px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--muted);
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .btn-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  button {
    cursor: pointer;
    border: 1px solid var(--border);
    background: var(--panel-alt);
    color: var(--text);
    padding: 10px 12px;
    border-radius: 10px;
    font-size: 13px;
    font-weight: 600;
    transition: all 0.15s ease;
  }
  button:hover { border-color: #415275; background: #1e2940; }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.primary:hover { background: var(--accent-hover); }
  button.warn { background: rgba(245, 158, 11, 0.16); border-color: rgba(245, 158, 11, 0.45); color: #fcd34d; }
  button.warn:hover { background: rgba(245, 158, 11, 0.26); }
  button.danger { background: rgba(239, 68, 68, 0.15); border-color: rgba(239, 68, 68, 0.4); color: #fca5a5; }
  button.danger:hover { background: rgba(239, 68, 68, 0.25); }
  button.success { background: rgba(34, 197, 94, 0.16); border-color: rgba(34, 197, 94, 0.45); color: #86efac; }
  button.success:hover { background: rgba(34, 197, 94, 0.26); }
  input, textarea, select {
    width: 100%;
    background: #0d131f;
    border: 1px solid var(--border);
    border-radius: 8px;
    color: var(--text);
    padding: 8px 10px;
    font-size: 13px;
    font-family: inherit;
  }
  label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 4px; margin-top: 10px; }
  .tabs {
    display: flex;
    gap: 6px;
    border-bottom: 1px solid var(--border);
    padding-bottom: 10px;
    margin-bottom: 14px;
    flex-wrap: wrap;
  }
  .tab-btn {
    padding: 7px 12px;
    border-radius: 8px;
    font-size: 12px;
    background: transparent;
    border: 1px solid transparent;
    color: var(--muted);
  }
  .tab-btn.active {
    background: var(--panel-alt);
    border-color: var(--border);
    color: var(--text);
  }
  .stats-row {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 10px;
  }
  .stat-box {
    background: #0e1421;
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px;
  }
  .stat-box .val { font-size: 18px; font-weight: 700; }
  .stat-box .lbl { font-size: 11px; color: var(--muted); margin-top: 2px; }
  .log-box {
    background: #080b12;
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px;
    height: 390px;
    overflow-y: auto;
    font-family: 'Cascadia Code', Consolas, monospace;
    font-size: 12px;
    line-height: 1.5;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .log-line { margin-bottom: 2px; color: #cbd5e1; }
  .log-line.err { color: #f87171; }
  .log-line.warn { color: #fbbf24; }
  .log-line.ok { color: #4ade80; }
  .log-line.bot { color: #38bdf8; }
  .badge {
    font-size: 10px;
    padding: 2px 7px;
    border-radius: 999px;
    background: rgba(245, 158, 11, 0.18);
    color: #fcd34d;
    border: 1px solid rgba(245, 158, 11, 0.35);
  }
  .list-item {
    background: #0e1421;
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px 12px;
    margin-bottom: 8px;
    font-size: 12px;
  }
  .list-item strong { color: #fff; }
  .toast {
    position: fixed;
    right: 20px;
    bottom: 20px;
    background: #1a2438;
    border: 1px solid var(--accent);
    color: #fff;
    padding: 10px 16px;
    border-radius: 10px;
    font-size: 13px;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
    display: none;
    z-index: 99;
  }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <header>
    <div class="brand">
      <div class="logo">Z</div>
      <div>
        <h1>ZenBot Local Control Center</h1>
        <small id="dirLabel">Localhost-only App &bull; Loading...</small>
      </div>
    </div>
    <div class="header-right">
      <div id="statusPill" class="pill offline">
        <span class="dot"></span>
        <span id="statusText">CHECKING...</span>
      </div>
      <div id="securityPill" class="pill security">🔒 Security Lock</div>
    </div>
  </header>

  <main>
    <!-- Left Column: Power, Mode Switcher, AI & Profile -->
    <div class="stack">
      <section class="card">
        <h2>Host Mode <span id="hostBadge" class="badge">LOCAL PC</span></h2>
        <div class="tabs" style="margin-bottom:10px; padding-bottom:8px;">
          <button class="tab-btn active" id="modeLocalBtn" onclick="switchHostTab('local')">💻 Local PC (Active)</button>
          <button class="tab-btn" id="modeCloudBtn" onclick="switchHostTab('cloud')">☁️ Cloud 24/7 [Placeholder]</button>
        </div>

        <div id="localPanel">
          <div class="btn-grid">
            <button class="success" onclick="doAction('start-bg')">▶ Start Daemon</button>
            <button class="primary" onclick="doAction('start-live')">🪟 Live Console</button>
            <button class="warn" onclick="enterMaintenance()">🛠️ Maintenance</button>
            <button class="danger" onclick="doAction('stop')">⏹ Stop All</button>
            <button onclick="doAction('restart')">🔄 Restart Bot</button>
            <button onclick="doAction('slash')">⚡ Sync Slash</button>
          </div>
          <label for="maintReasonInput">Custom Maintenance Notice</label>
          <input id="maintReasonInput" type="text" value="Upgrading systems & applying improvements" placeholder="Reason shown to Discord users..." />
          <div class="btn-grid" style="margin-top:10px;">
            <button onclick="doAction('shortcut')">📌 Desktop Shortcut</button>
            <button onclick="doAction('autostart-on')">⚙ Enable Auto-Start</button>
          </div>
        </div>

        <div id="cloudPanel" class="hidden">
          <div class="list-item" style="border-color: rgba(245,158,11,0.45);">
            <strong>☁️ Cloud 24/7 Host — Placeholder Mode</strong><br />
            <span style="color:var(--muted);">Not configured yet. Save target Oracle/GCP settings here as a preview, or open the setup guide when you are ready to provision your always-on VM.</span>
          </div>
          <label>Cloud Provider (Placeholder)</label>
          <input id="cloudProvider" type="text" />
          <label>Region (Placeholder)</label>
          <input id="cloudRegion" type="text" />
          <label>VM Host / IP (Placeholder)</label>
          <input id="cloudHost" type="text" placeholder="e.g. 129.150.x.x (not set)" />
          <label>PC Companion Bridge WSS URL (Placeholder)</label>
          <input id="cloudBridgeUrl" type="text" placeholder="e.g. wss://bridge.example.com/bridge (not set)" />
          <label>Notes</label>
          <textarea id="cloudNotes" rows="2"></textarea>
          <div class="btn-grid" style="margin-top:10px;">
            <button class="primary" onclick="saveCloudPlaceholder()">💾 Save Placeholder</button>
            <button onclick="doAction('open-guide')">📖 Open Cloud Guide</button>
          </div>
        </div>
      </section>

      <section class="card">
        <h2>AI Engine & Discord Profile</h2>
        <div class="btn-grid">
          <button id="btnGroq" onclick="switchProvider('groq')">Groq Primary</button>
          <button id="btnGemini" onclick="switchProvider('gemini')">Gemini Primary</button>
        </div>
        <label>Status Activity Text</label>
        <input id="profActivity" type="text" />
        <div class="btn-grid">
          <div>
            <label>Type</label>
            <select id="profType">
              <option value="Playing">Playing</option>
              <option value="Watching">Watching</option>
              <option value="Listening">Listening</option>
              <option value="Competing">Competing</option>
            </select>
          </div>
          <div>
            <label>Presence</label>
            <select id="profPresence">
              <option value="online">Online</option>
              <option value="idle">Idle</option>
              <option value="dnd">Do Not Disturb</option>
            </select>
          </div>
        </div>
        <button style="margin-top:10px; width:100%;" onclick="saveProfile()">Save Discord Presence</button>
      </section>
    </div>

    <!-- Right Column: Metrics, Live Console Logs, Automations & Preferences -->
    <div class="stack">
      <section class="card">
        <div class="stats-row">
          <div class="stat-box">
            <div class="val" id="statRam">0 MB</div>
            <div class="lbl">Process RAM</div>
          </div>
          <div class="stat-box">
            <div class="val" id="statDecks">0 / 0</div>
            <div class="lbl">Decks / Cards</div>
          </div>
          <div class="stat-box">
            <div class="val" id="statAutos">0 / 0</div>
            <div class="lbl">Active Watchers</div>
          </div>
          <div class="stat-box">
            <div class="val" id="statSqlite">0 KB</div>
            <div class="lbl">SQLite FTS5 DB</div>
          </div>
        </div>
      </section>

      <section class="card" style="flex:1; display:flex; flex-direction:column;">
        <div class="tabs">
          <button class="tab-btn active" id="tabLogsBtn" onclick="switchRightTab('logs')">📜 Live Console Logs</button>
          <button class="tab-btn" id="tabAutosBtn" onclick="switchRightTab('autos')">⏱ Automations (<span id="autosCountTab">0</span>)</button>
          <button class="tab-btn" id="tabPrefsBtn" onclick="switchRightTab('prefs')">🧠 Learned Rules (<span id="prefsCountTab">0</span>)</button>
        </div>

        <div id="rightLogs">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; gap:8px;">
            <input id="logFilter" type="text" placeholder="Filter logs (e.g. ERROR, ZENBOT, FAILOVER)..." style="max-width:340px;" oninput="renderLogs()" />
            <label style="margin:0; display:flex; align-items:center; gap:6px; cursor:pointer;">
              <input id="autoScrollChk" type="checkbox" checked style="width:auto;" /> Auto-scroll
            </label>
          </div>
          <div id="logBox" class="log-box">Loading logs...</div>
        </div>

        <div id="rightAutos" class="hidden" style="max-height:430px; overflow-y:auto;"></div>
        <div id="rightPrefs" class="hidden" style="max-height:430px; overflow-y:auto;"></div>
      </section>
    </div>
  </main>

  <div id="toast" class="toast"></div>

<script>
  const TOKEN = ${JSON.stringify(token)};
  let cachedLogs = [];
  let cachedAutos = [];
  let cachedPrefs = [];

  function showToast(msg, isError = false) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.style.borderColor = isError ? 'var(--red)' : 'var(--accent)';
    el.style.display = 'block';
    clearTimeout(window.__toastTimer);
    window.__toastTimer = setTimeout(() => { el.style.display = 'none'; }, 3200);
  }

  function switchHostTab(tab) {
    document.getElementById('localPanel').classList.toggle('hidden', tab !== 'local');
    document.getElementById('cloudPanel').classList.toggle('hidden', tab !== 'cloud');
    document.getElementById('modeLocalBtn').classList.toggle('active', tab === 'local');
    document.getElementById('modeCloudBtn').classList.toggle('active', tab === 'cloud');
  }

  function switchRightTab(tab) {
    document.getElementById('rightLogs').classList.toggle('hidden', tab !== 'logs');
    document.getElementById('rightAutos').classList.toggle('hidden', tab !== 'autos');
    document.getElementById('rightPrefs').classList.toggle('hidden', tab !== 'prefs');
    document.getElementById('tabLogsBtn').classList.toggle('active', tab === 'logs');
    document.getElementById('tabAutosBtn').classList.toggle('active', tab === 'autos');
    document.getElementById('tabPrefsBtn').classList.toggle('active', tab === 'prefs');
  }

  async function apiPost(url, body = {}) {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Zen-Token': TOKEN
      },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(data.error || ('HTTP ' + res.status));
    }
    return data;
  }

  async function doAction(action, extra = {}) {
    try {
      const data = await apiPost('/api/action', { action, ...extra });
      showToast(data.message || ('Executed: ' + action));
      setTimeout(refreshStatus, 650);
    } catch (e) {
      showToast('Error: ' + e.message, true);
    }
  }

  function enterMaintenance() {
    const reason = document.getElementById('maintReasonInput').value.trim();
    doAction('maintenance', { reason });
  }

  function switchProvider(provider) {
    doAction('provider', { provider });
  }

  function saveProfile() {
    doAction('profile', {
      activity: document.getElementById('profActivity').value.trim(),
      activityType: document.getElementById('profType').value,
      presence: document.getElementById('profPresence').value
    });
  }

  async function saveCloudPlaceholder() {
    try {
      await apiPost('/api/cloud-placeholder', {
        provider: document.getElementById('cloudProvider').value.trim(),
        region: document.getElementById('cloudRegion').value.trim(),
        vmHost: document.getElementById('cloudHost').value.trim(),
        bridgeUrl: document.getElementById('cloudBridgeUrl').value.trim(),
        notes: document.getElementById('cloudNotes').value.trim()
      });
      showToast('Saved Cloud 24/7 placeholder settings.');
      refreshStatus();
    } catch (e) {
      showToast('Error: ' + e.message, true);
    }
  }

  function escapeHtml(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function renderLogs() {
    const filter = (document.getElementById('logFilter').value || '').toLowerCase();
    const box = document.getElementById('logBox');
    const filtered = filter ? cachedLogs.filter(l => l.toLowerCase().includes(filter)) : cachedLogs;
    if (filtered.length === 0) {
      box.innerHTML = '<div class="log-line" style="color:var(--muted);">No matching log lines yet.</div>';
      return;
    }
    box.innerHTML = filtered.map(line => {
      let cls = 'log-line';
      if (line.includes('[ERROR]')) cls += ' err';
      else if (line.includes('[WARN]')) cls += ' warn';
      else if (line.includes('[SUCCESS]')) cls += ' ok';
      else if (line.includes('[ZENBOT]')) cls += ' bot';
      return '<div class="' + cls + '">' + escapeHtml(line) + '</div>';
    }).join('');
    if (document.getElementById('autoScrollChk').checked) {
      box.scrollTop = box.scrollHeight;
    }
  }

  function renderLists() {
    const autosEl = document.getElementById('rightAutos');
    document.getElementById('autosCountTab').textContent = cachedAutos.length;
    autosEl.innerHTML = cachedAutos.length === 0
      ? '<div class="list-item">No background automations configured.</div>'
      : cachedAutos.map(a =>
          '<div class="list-item"><strong>' + escapeHtml(a.name || a.id) + '</strong> (' + (a.active !== false ? '🟢 Active' : '⏸ Paused') + ')<br>' +
          '<span style="color:var(--muted);">Every ' + (a.intervalMinutes || '?') + 'm &bull; Last status: ' + escapeHtml(a.lastStatus || 'pending') + '</span></div>'
        ).join('');

    const prefsEl = document.getElementById('rightPrefs');
    document.getElementById('prefsCountTab').textContent = cachedPrefs.length;
    prefsEl.innerHTML = cachedPrefs.length === 0
      ? '<div class="list-item">No persistent preferences saved yet.</div>'
      : cachedPrefs.map(p =>
          '<div class="list-item"><strong>' + escapeHtml(p.rule || '') + '</strong><br>' +
          '<span style="color:var(--muted);">Category: ' + escapeHtml(p.category || 'general') + '</span></div>'
        ).join('');
  }

  function applyStatus(status, fullRefresh = false) {
    const pill = document.getElementById('statusPill');
    const txt = document.getElementById('statusText');
    pill.className = 'pill ' + (status.mode === 'ONLINE' ? 'online' : (status.mode === 'MAINTENANCE' ? 'maintenance' : 'offline'));
    if (status.mode === 'ONLINE') {
      txt.textContent = 'ONLINE (PID ' + (status.pids || []).join(', ') + ')';
    } else if (status.mode === 'MAINTENANCE') {
      txt.textContent = 'MAINTENANCE (DND)';
    } else {
      txt.textContent = 'OFFLINE';
    }

    document.getElementById('dirLabel').textContent = '127.0.0.1 • ' + (status.directory || '');
    document.getElementById('securityPill').textContent = status.security?.locked
      ? '🔒 Locked: @' + status.security.ownerUsername + ' (' + status.security.ownerId + ')'
      : '⚠ Security Unconfigured';

    document.getElementById('statRam').textContent = (status.memoryMB || 0).toFixed(1) + ' MB';
    document.getElementById('statDecks').textContent = (status.data?.deckCount || 0) + ' / ' + (status.data?.cardCount || 0);
    document.getElementById('statAutos').textContent = (status.data?.activeAutomationsCount || 0) + ' / ' + (status.data?.automationsCount || 0);
    document.getElementById('statSqlite').textContent = (status.data?.sqliteSizeKB || 0) + ' KB';

    document.getElementById('btnGroq').classList.toggle('primary', status.env?.provider === 'groq');
    document.getElementById('btnGemini').classList.toggle('primary', status.env?.provider === 'gemini');

    if (fullRefresh && status.profile) {
      document.getElementById('profActivity').value = status.profile.activity || '';
      document.getElementById('profType').value = status.profile.activityType || 'Playing';
      document.getElementById('profPresence').value = status.profile.presence || 'online';
    }
    if (fullRefresh && status.cloud) {
      document.getElementById('cloudProvider').value = status.cloud.provider || '';
      document.getElementById('cloudRegion').value = status.cloud.region || '';
      document.getElementById('cloudHost').value = status.cloud.vmHost || '';
      document.getElementById('cloudBridgeUrl').value = status.cloud.bridgeUrl || '';
      document.getElementById('cloudNotes').value = status.cloud.notes || '';
    }
  }

  async function refreshStatus() {
    try {
      const res = await fetch('/api/status');
      const data = await res.json();
      applyStatus(data, true);
      if (Array.isArray(data.logs)) { cachedLogs = data.logs; renderLogs(); }
      if (Array.isArray(data.automations)) cachedAutos = data.automations;
      if (Array.isArray(data.preferences)) cachedPrefs = data.preferences;
      renderLists();
    } catch (e) {}
  }

  function connectStream() {
    const es = new EventSource('/api/logs/stream');
    es.onmessage = (ev) => {
      try {
        const payload = JSON.parse(ev.data);
        if (payload.status) applyStatus(payload.status, false);
        if (Array.isArray(payload.logs)) {
          cachedLogs = payload.logs;
          renderLogs();
        }
      } catch (e) {}
    };
  }

  refreshStatus().then(connectStream);
</script>
</body>
</html>`;
}

async function handleAction(body = {}) {
    const action = String(body.action || '').toLowerCase().trim();
    switch (action) {
        case 'start-bg': {
            const res = ctl.startBackground({ silent: true });
            return { ok: true, message: res.alreadyRunning ? 'ZenBot is already online.' : `Started ZenBot daemon (PID ${res.pid}).`, result: res };
        }
        case 'start-live': {
            const res = ctl.startLiveWindow({ silent: true });
            return { ok: true, message: res.alreadyRunning ? 'ZenBot is already online.' : 'Opened ZenBot Live Console window.', result: res };
        }
        case 'maintenance': {
            const res = ctl.startMaintenance(body.reason || 'Upgrading systems & applying improvements', { silent: true });
            return { ok: true, message: `Maintenance Mode ON (${res.reason}).`, result: res };
        }
        case 'stop': {
            const res = ctl.stopBot({ includeMaintenance: true, silent: true });
            return { ok: true, message: `Stopped ${res.stoppedCount} ZenBot process(es).`, result: res };
        }
        case 'restart': {
            const res = await ctl.restartBot(true, { silent: true });
            return { ok: true, message: 'ZenBot restarted cleanly in daemon mode.', result: res };
        }
        case 'slash': {
            const res = ctl.registerSlash({ quiet: true });
            if (!res.success) return { error: res.error || 'Failed to sync slash commands.' };
            return { ok: true, message: 'Discord slash commands synchronized.' };
        }
        case 'provider': {
            const res = ctl.setDefaultProvider(body.provider);
            if (!res.success) return { error: res.error };
            return { ok: true, message: `Default AI set to ${res.provider.toUpperCase()} (restart bot to apply).` };
        }
        case 'profile': {
            const saved = ctl.saveBotProfile({
                activity: body.activity || 'trying my best | !help',
                activityType: body.activityType || 'Playing',
                presence: body.presence || 'online'
            });
            if (!saved) return { error: 'Failed to save bot_profile.json' };
            return { ok: true, message: 'Saved Discord profile & presence.' };
        }
        case 'shortcut': {
            const res = ctl.createDesktopShortcut();
            if (!res.success) return { error: res.error };
            return { ok: true, message: `Created Desktop shortcut: ${res.shortcutName}` };
        }
        case 'autostart-on': {
            const res = ctl.toggleAutostart(true, 'local');
            if (!res.success) return { error: res.error };
            return { ok: true, message: 'Enabled Windows login auto-start (local mode).' };
        }
        case 'autostart-off': {
            const res = ctl.toggleAutostart(false);
            if (!res.success) return { error: res.error };
            return { ok: true, message: 'Removed Windows login auto-start.' };
        }
        case 'open-guide': {
            try {
                spawn('cmd.exe', ['/c', 'start', '""', ctl.CLOUD_GUIDE_FILE], {
                    detached: true,
                    stdio: 'ignore',
                    windowsHide: true
                }).unref();
            } catch (e) {}
            return { ok: true, message: 'Opened deploy/CLOUD_DEPLOY_GUIDE.md' };
        }
        default:
            return { error: `Unknown action "${action}"` };
    }
}

function createAppServer(token = SESSION_TOKEN) {
    return http.createServer(async (req, res) => {
        const urlPath = (req.url || '/').split('?')[0];

        if (req.method === 'GET' && urlPath === '/') {
            res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store'
            });
            res.end(buildHtmlApp(token));
            return;
        }

        if (req.method === 'GET' && urlPath === '/api/status') {
            const payload = {
                ...ctl.getFullStatus(),
                automations: ctl.getAutomationsList(),
                preferences: ctl.getPreferencesList(),
                logs: ctl.readLogLines(120)
            };
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(payload));
            return;
        }

        if (req.method === 'GET' && urlPath === '/api/logs') {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ lines: ctl.readLogLines(150) }));
            return;
        }

        if (req.method === 'GET' && urlPath === '/api/logs/stream') {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive'
            });
            const pushEvent = () => {
                try {
                    const data = JSON.stringify({
                        status: ctl.getFullStatus(),
                        logs: ctl.readLogLines(120)
                    });
                    res.write(`data: ${data}\n\n`);
                } catch (e) {}
            };
            pushEvent();
            const timer = setInterval(pushEvent, 1500);
            req.on('close', () => clearInterval(timer));
            return;
        }

        if (req.method === 'POST' && (urlPath === '/api/action' || urlPath === '/api/cloud-placeholder')) {
            const providedToken = req.headers['x-zen-token'];
            if (!providedToken || providedToken !== token) {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Forbidden: invalid session token.' }));
                return;
            }

            try {
                const body = await readJsonBody(req);
                if (urlPath === '/api/action') {
                    const out = await handleAction(body);
                    res.writeHead(out.error ? 400 : 200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(out));
                    return;
                }
                const saved = ctl.saveCloudPlaceholderConfig({
                    provider: body.provider,
                    region: body.region,
                    vmHost: body.vmHost,
                    bridgeUrl: body.bridgeUrl,
                    autoFailover: Boolean(body.autoFailover),
                    notes: body.notes
                });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, cloud: saved }));
                return;
            } catch (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
                return;
            }
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not Found' }));
    });
}

function listenWithFallback(server, startPort, maxTries = 10) {
    return new Promise((resolve, reject) => {
        let currentPort = startPort;
        const attempt = () => {
            const onError = (err) => {
                server.removeListener('listening', onListen);
                if (err.code === 'EADDRINUSE' && currentPort < startPort + maxTries) {
                    currentPort += 1;
                    attempt();
                } else {
                    reject(err);
                }
            };
            const onListen = () => {
                server.removeListener('error', onError);
                resolve(currentPort);
            };
            server.once('error', onError);
            server.once('listening', onListen);
            server.listen(currentPort, '127.0.0.1');
        };
        attempt();
    });
}

async function startDesktopApp({ port = 4789, noOpen = false, token = SESSION_TOKEN } = {}) {
    const server = createAppServer(token);
    const actualPort = await listenWithFallback(server, port);
    const url = `http://127.0.0.1:${actualPort}`;
    console.log(`[ZenBot Desktop App] Listening securely on ${url}`);
    if (!noOpen) {
        openAppWindow(url);
    }
    return { server, port: actualPort, url, token };
}

if (require.main === module) {
    const argv = process.argv.slice(2);
    const noOpen = argv.includes('--no-open');
    const portIdx = argv.indexOf('--port');
    const requestedPort = portIdx !== -1 && argv[portIdx + 1] ? parseInt(argv[portIdx + 1], 10) : 4789;
    startDesktopApp({ port: isNaN(requestedPort) ? 4789 : requestedPort, noOpen }).catch((err) => {
        console.error(`[ZenBot Desktop App] Failed to start: ${err.message}`);
        process.exit(1);
    });
}

module.exports = {
    SESSION_TOKEN,
    createAppServer,
    startDesktopApp
};
