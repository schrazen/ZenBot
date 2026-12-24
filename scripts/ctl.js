const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const readline = require('readline');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const PID_FILE = path.join(DATA_DIR, 'zenbot.pid');
const LOG_FILE = path.join(DATA_DIR, 'zenbot.log');
const DECKS_FILE = path.join(DATA_DIR, 'study_decks.json');
const MEMORIES_FILE = path.join(DATA_DIR, 'memories.json');
const FACTS_FILE = path.join(DATA_DIR, 'facts.json');
const BOT_PROFILE_FILE = path.join(DATA_DIR, 'bot_profile.json');
const AUTOMATIONS_FILE = path.join(DATA_DIR, 'automations.json');
const PREFERENCES_FILE = path.join(DATA_DIR, 'preferences.json');
const MAINT_STATE_FILE = path.join(DATA_DIR, 'maintenance_state.json');
const CLOUD_PLACEHOLDER_FILE = path.join(DATA_DIR, 'cloud_placeholder.json');
const SQLITE_DB_FILE = path.join(DATA_DIR, 'zenbot_memory.sqlite');
const ENV_FILE = path.join(ROOT_DIR, 'zen.env');
const SECURITY_ENV_FILE = path.join(ROOT_DIR, 'security.env');
const CLOUD_GUIDE_FILE = path.join(ROOT_DIR, 'deploy', 'CLOUD_DEPLOY_GUIDE.md');
const AUTOSTART_SCRIPT = path.join(ROOT_DIR, 'deploy', 'install-windows-autostart.ps1');

// ANSI Color helper
const c = {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    green: '\x1b[32m',
    red: '\x1b[31m',
    yellow: '\x1b[33m',
    blue: '\x1b[34m',
    cyan: '\x1b[36m',
    magenta: '\x1b[35m',
    gray: '\x1b[90m'
};

function ensureDataDir() {
    if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
    }
}

let _procCache = { ts: 0, list: [] };
const PROC_CACHE_TTL_MS = 2500;

function invalidateProcCache() {
    _procCache = { ts: 0, list: [] };
}

/**
 * Finds Brave Browser executable ONLY (never falls back to Edge or Chrome).
 */
function findBraveExe() {
    const envPath = (process.env.BRAVE_PATH || '').trim();
    const candidates = [
        envPath,
        path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
        path.join(process.env['LOCALAPPDATA'] || '', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
    ].filter(Boolean);

    for (const p of candidates) {
        try {
            if (fs.existsSync(p)) return p;
        } catch (e) {}
    }

    const regKeys = [
        'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\brave.exe',
        'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\brave.exe'
    ];
    for (const key of regKeys) {
        try {
            const out = execFileSync('reg.exe', ['query', key, '/ve'], {
                encoding: 'utf8',
                windowsHide: true,
                timeout: 2000,
                stdio: ['ignore', 'pipe', 'ignore']
            });
            const m = out.match(/REG_(?:EXPAND_)?SZ\s+(.+)$/m);
            if (m && m[1]) {
                const regPath = m[1].trim().replace(/^"|"$/g, '');
                if (regPath && fs.existsSync(regPath)) return regPath;
            }
        } catch (e) {}
    }

    return null;
}

/**
 * Opens a URL strictly in Brave Browser (--app chromeless mode). Never uses Edge or cmd/start.
 */
function openInBrave(url, { appMode = true } = {}) {
    const braveExe = findBraveExe();
    if (!braveExe) {
        return {
            success: false,
            error: 'Brave Browser was not found. Install Brave or set BRAVE_PATH in environment.'
        };
    }
    const args = appMode ? [`--app=${url}`, '--window-size=1180,820'] : [url];
    const child = spawn(braveExe, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
    });
    child.unref();
    return { success: true, launchedWith: braveExe, mode: appMode ? 'brave-app' : 'brave-tab' };
}

/**
 * Lists running node.exe processes in ONE hidden PowerShell query (zero CMD flash).
 */
function listNodeProcesses({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && (now - _procCache.ts) < PROC_CACHE_TTL_MS) {
        return _procCache.list;
    }

    const list = [];
    try {
        const out = execFileSync(
            'powershell.exe',
            [
                '-NoProfile',
                '-NonInteractive',
                '-WindowStyle',
                'Hidden',
                '-Command',
                "Get-CimInstance Win32_Process -Filter \"name = 'node.exe'\" | Select-Object ProcessId,WorkingSetSize,CommandLine | ConvertTo-Json -Compress"
            ],
            {
                encoding: 'utf8',
                windowsHide: true,
                timeout: 4500,
                stdio: ['ignore', 'pipe', 'ignore']
            }
        ).trim();

        if (out) {
            const parsed = JSON.parse(out);
            const arr = Array.isArray(parsed) ? parsed : [parsed];
            for (const item of arr) {
                const pid = parseInt(item?.ProcessId, 10);
                if (isNaN(pid) || pid === process.pid) continue;
                const bytes = Number(item?.WorkingSetSize || 0);
                const memMB = bytes > 0 ? Math.round((bytes / (1024 * 1024)) * 10) / 10 : 0;
                list.push({
                    ProcessId: pid,
                    CommandLine: String(item?.CommandLine || ''),
                    MemoryMB: memMB
                });
            }
        }
    } catch (e) {}

    _procCache = { ts: now, list };
    return list;
}

function normalizePath(value) {
    return String(value || '').replace(/[\\/]+/g, '/').toLowerCase();
}

/** True when the command line names this repo's own copy of the script by absolute path. */
function runsRepoScript(commandLine, relScript) {
    const target = normalizePath(`${ROOT_DIR}/${relScript}`);
    const cmd = normalizePath(commandLine);
    const idx = cmd.indexOf(target);
    return idx !== -1 && /^(?:$|[\s"'])/.test(cmd.slice(idx + target.length));
}

function readRecordedPids() {
    const pids = new Set();
    try {
        pids.add(parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10));
    } catch (e) {}
    try {
        const state = JSON.parse(fs.readFileSync(MAINT_STATE_FILE, 'utf8'));
        if (state?.active) pids.add(Number(state.pid));
    } catch (e) {}
    return pids;
}

/**
 * PID reported by this repo's control pipe. Covers relative launches such as
 * `npm start` or `node index.js`, whose command line never mentions ROOT_DIR.
 * Queried in a child process because the callers here are synchronous.
 */
function getControlPipePid() {
    const script = "const c=require(process.argv[1]);c.queryLocalControl(c.PIPE_NAMES.BOT,'status').then(r=>process.stdout.write(JSON.stringify(r)))";
    try {
        const out = execFileSync(process.execPath, ['-e', script, path.join(ROOT_DIR, 'src', 'utils', 'localControl.js')], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: 2500,
            stdio: ['ignore', 'pipe', 'ignore']
        });
        const status = JSON.parse(out);
        return normalizePath(status?.repoRoot) === normalizePath(ROOT_DIR) ? status.pid : null;
    } catch (e) {
        return null;
    }
}

function classifyProcesses(procs) {
    const recordedPids = readRecordedPids();
    let pipePid;
    const belongsToRepo = (p, relScript) => {
        if (runsRepoScript(p.CommandLine, relScript) || recordedPids.has(p.ProcessId)) return true;
        if (pipePid === undefined) pipePid = getControlPipePid();
        return p.ProcessId === pipePid;
    };

    const mainProcs = [];
    const maintProcs = [];
    const appProcs = [];

    for (const p of procs) {
        const lower = (p.CommandLine || '').toLowerCase();
        if (lower.includes('ctl.js') || lower.includes('mcp')) continue;
        if (lower.includes('maintenance-mode.js')) {
            if (belongsToRepo(p, 'scripts/maintenance-mode.js')) maintProcs.push(p);
        } else if (lower.includes('desktop-app.js')) {
            // Never killed (status flag only), so the relative form used by ZenBot App.bat also counts
            const relative = /(?:^|[\s"'])(?:\.\/)?scripts\/desktop-app\.js/.test(normalizePath(p.CommandLine));
            if (relative || runsRepoScript(p.CommandLine, 'scripts/desktop-app.js')) appProcs.push(p);
        } else if (/(?:^|[\s"'\\\/])index\.js(?:$|[\s"'])/.test(lower)) {
            if (belongsToRepo(p, 'index.js')) mainProcs.push(p);
        }
    }
    return { mainProcs, maintProcs, appProcs };
}

function findZenProcesses(opts = {}) {
    return classifyProcesses(listNodeProcesses(opts)).mainProcs;
}

function findMaintenanceProcesses(opts = {}) {
    return classifyProcesses(listNodeProcesses(opts)).maintProcs;
}

function findDesktopAppProcesses(opts = {}) {
    return classifyProcesses(listNodeProcesses(opts)).appProcs;
}

function getMaintenanceState(maintProcsOverride = null) {
    const maintProcs = maintProcsOverride || findMaintenanceProcesses();
    let fileState = null;
    if (fs.existsSync(MAINT_STATE_FILE)) {
        try {
            fileState = JSON.parse(fs.readFileSync(MAINT_STATE_FILE, 'utf8'));
        } catch (e) {}
    }
    const active = maintProcs.length > 0;
    return {
        active,
        pids: maintProcs.map(p => p.ProcessId),
        reason: active ? (fileState?.reason || 'Upgrading systems & applying improvements') : null,
        startedAt: active ? (fileState?.startedAt || null) : null
    };
}

/**
 * Reads active AI model, deployment mode, and provider from zen.env without exposing secrets.
 */
function getEnvSummary() {
    let provider = 'groq';
    let model = 'openai/gpt-oss-120b';
    let geminiModel = 'gemini-3.5-flash-lite';
    let deploymentMode = 'local';
    let humorIntensity = 0;

    if (fs.existsSync(ENV_FILE)) {
        try {
            const raw = fs.readFileSync(ENV_FILE, 'utf8');
            const pMatch = raw.match(/^(?:DEFAULT_PROVIDER|LLM_PROVIDER)\s*=\s*(.+)$/m);
            const mMatch = raw.match(/^GROQ_MODEL\s*=\s*(.+)$/m);
            const gMatch = raw.match(/^GEMINI_MODEL\s*=\s*(.+)$/m);
            const dMatch = raw.match(/^DEPLOYMENT_MODE\s*=\s*(.+)$/m);
            const hMatch = raw.match(/^HUMOR_INTENSITY\s*=\s*(.+)$/m);
            if (pMatch) provider = pMatch[1].trim().toLowerCase();
            if (mMatch) model = mMatch[1].trim();
            if (gMatch) geminiModel = gMatch[1].trim();
            if (dMatch) deploymentMode = dMatch[1].trim().toLowerCase();
            if (hMatch) {
                const parsed = parseInt(hMatch[1].trim(), 10);
                if (!isNaN(parsed)) humorIntensity = parsed;
            }
        } catch (e) {}
    }
    return { provider, model, geminiModel, deploymentMode, humorIntensity };
}

/**
 * Safely updates DEFAULT_PROVIDER in zen.env.
 */
function setDefaultProvider(nextProvider) {
    const clean = String(nextProvider || '').toLowerCase().trim();
    const allowed = ['groq', 'cloudflare', 'openrouter', 'cerebras', 'gemini', 'hermes'];
    if (!allowed.includes(clean)) {
        return { success: false, error: `Provider must be one of: ${allowed.join(', ')}.` };
    }
    try {
        if (!fs.existsSync(ENV_FILE)) {
            return { success: false, error: 'zen.env not found.' };
        }
        let raw = fs.readFileSync(ENV_FILE, 'utf8');
        if (/^DEFAULT_PROVIDER\s*=.*$/m.test(raw)) {
            raw = raw.replace(/^DEFAULT_PROVIDER\s*=.*$/m, `DEFAULT_PROVIDER=${clean}`);
        } else {
            raw = raw.trimEnd() + `\nDEFAULT_PROVIDER=${clean}\n`;
        }
        fs.writeFileSync(ENV_FILE, raw, 'utf8');
        return { success: true, provider: clean };
    } catch (e) {
        return { success: false, error: e.message };
    }
}

/**
 * Reads owner vault lock status from security.env / zen.env (no secrets).
 */
function getSecuritySummary() {
    let ownerId = '';
    let ownerUsername = '';
    let requireDmOnly = true;

    const readEnvFile = (filePath) => {
        if (!fs.existsSync(filePath)) return;
        try {
            const raw = fs.readFileSync(filePath, 'utf8');
            const idM = raw.match(/^VAULT_OWNER_DISCORD_ID\s*=\s*(.+)$/m) || raw.match(/^DISCORD_ALLOWED_USERS\s*=\s*(.+)$/m);
            const userM = raw.match(/^VAULT_OWNER_DISCORD_USERNAME\s*=\s*(.+)$/m);
            const dmM = raw.match(/^VAULT_REQUIRE_DM_ONLY\s*=\s*(.+)$/m);
            if (idM) ownerId = idM[1].split(',')[0].trim();
            if (userM) ownerUsername = userM[1].trim().replace(/^@/, '');
            if (dmM) requireDmOnly = dmM[1].trim().toLowerCase() !== 'false';
        } catch (e) {}
    };

    readEnvFile(ENV_FILE);
    readEnvFile(SECURITY_ENV_FILE);

    return {
        ownerId: ownerId || 'Not configured',
        ownerUsername: ownerUsername || 'Not configured',
        requireDmOnly,
        locked: Boolean(ownerId)
    };
}

/**
 * Reads flashcards, persistent facts, memory, automations, preferences, and SQLite size
 */
function getDataSummary() {
    let deckCount = 0;
    let cardCount = 0;
    let factCount = 0;
    let memoryCount = 0;
    let automationsCount = 0;
    let activeAutomationsCount = 0;
    let preferencesCount = 0;
    let sqliteSizeKB = 0;

    if (fs.existsSync(DECKS_FILE)) {
        try {
            const decks = JSON.parse(fs.readFileSync(DECKS_FILE, 'utf8'));
            const keys = Object.keys(decks).filter(k => !k.startsWith('_'));
            deckCount = keys.length;
            cardCount = keys.reduce((sum, k) => sum + (Array.isArray(decks[k]) ? decks[k].length : (decks[k]?.cards?.length || 0)), 0);
        } catch (e) {}
    }

    if (fs.existsSync(FACTS_FILE)) {
        try {
            const facts = JSON.parse(fs.readFileSync(FACTS_FILE, 'utf8'));
            factCount = Array.isArray(facts) ? facts.length : 0;
        } catch (e) {}
    }

    if (fs.existsSync(MEMORIES_FILE)) {
        try {
            const mem = JSON.parse(fs.readFileSync(MEMORIES_FILE, 'utf8'));
            if (Array.isArray(mem)) {
                memoryCount = mem.length;
            } else if (Array.isArray(mem?.facts) && factCount === 0) {
                factCount = mem.facts.length;
            }
        } catch (e) {}
    }

    if (fs.existsSync(AUTOMATIONS_FILE)) {
        try {
            const autos = JSON.parse(fs.readFileSync(AUTOMATIONS_FILE, 'utf8'));
            if (Array.isArray(autos)) {
                automationsCount = autos.length;
                activeAutomationsCount = autos.filter(a => a.active !== false).length;
            }
        } catch (e) {}
    }

    if (fs.existsSync(PREFERENCES_FILE)) {
        try {
            const prefs = JSON.parse(fs.readFileSync(PREFERENCES_FILE, 'utf8'));
            if (Array.isArray(prefs)) preferencesCount = prefs.length;
        } catch (e) {}
    }

    if (fs.existsSync(SQLITE_DB_FILE)) {
        try {
            sqliteSizeKB = Math.round(fs.statSync(SQLITE_DB_FILE).size / 1024);
        } catch (e) {}
    }

    return {
        deckCount,
        cardCount,
        factCount,
        memoryCount,
        automationsCount,
        activeAutomationsCount,
        preferencesCount,
        sqliteSizeKB
    };
}

function getAutomationsList() {
    if (!fs.existsSync(AUTOMATIONS_FILE)) return [];
    try {
        const list = JSON.parse(fs.readFileSync(AUTOMATIONS_FILE, 'utf8'));
        return Array.isArray(list) ? list : [];
    } catch (e) {
        return [];
    }
}

function getPreferencesList() {
    if (!fs.existsSync(PREFERENCES_FILE)) return [];
    try {
        const list = JSON.parse(fs.readFileSync(PREFERENCES_FILE, 'utf8'));
        return Array.isArray(list) ? list : [];
    } catch (e) {
        return [];
    }
}

/**
 * Cloud 24/7 Placeholder configuration (kept separate from live secrets until setup)
 */
function getCloudPlaceholderConfig() {
    const defaults = {
        placeholder: true,
        configured: false,
        provider: 'Oracle Cloud Always Free VM (Placeholder)',
        region: 'ap-singapore-1 (Placeholder)',
        vmHost: '',
        bridgeUrl: '',
        autoFailover: false,
        notes: 'Placeholder mode — follow deploy/CLOUD_DEPLOY_GUIDE.md when ready to provision a 24/7 VM.',
        updatedAt: null
    };
    if (fs.existsSync(CLOUD_PLACEHOLDER_FILE)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(CLOUD_PLACEHOLDER_FILE, 'utf8'));
            return { ...defaults, ...parsed, placeholder: true };
        } catch (e) {}
    }
    return defaults;
}

function saveCloudPlaceholderConfig(updates = {}) {
    ensureDataDir();
    const current = getCloudPlaceholderConfig();
    const merged = {
        ...current,
        ...updates,
        placeholder: true,
        updatedAt: Date.now()
    };
    fs.writeFileSync(CLOUD_PLACEHOLDER_FILE, JSON.stringify(merged, null, 2), 'utf8');
    return merged;
}

/**
 * Reads bot profile and presence configuration
 */
function getBotProfile() {
    if (fs.existsSync(BOT_PROFILE_FILE)) {
        try {
            return JSON.parse(fs.readFileSync(BOT_PROFILE_FILE, 'utf8'));
        } catch (e) {}
    }
    return {
        activity: 'trying my best | !help',
        activityType: 'Playing',
        presence: 'online',
        bio: ''
    };
}

/**
 * Saves bot profile and presence configuration
 */
function saveBotProfile(updates = {}) {
    try {
        const current = getBotProfile();
        const merged = { ...current, ...updates, updatedAt: Date.now() };
        ensureDataDir();
        fs.writeFileSync(BOT_PROFILE_FILE, JSON.stringify(merged, null, 2), 'utf8');
        return merged;
    } catch (e) {
        console.log(`${c.red}Failed to save bot_profile.json: ${e.message}${c.reset}`);
        return null;
    }
}

function readLogLines(limit = 60) {
    if (!fs.existsSync(LOG_FILE)) return [];
    try {
        const raw = fs.readFileSync(LOG_FILE, 'utf8');
        const lines = raw.trimEnd().split(/\r?\n/).filter(Boolean);
        return lines.slice(-limit);
    } catch (e) {
        return [];
    }
}

function getFullStatus({ fresh = false } = {}) {
    const procs = listNodeProcesses({ fresh });
    const { mainProcs, maintProcs, appProcs } = classifyProcesses(procs);
    const maintState = getMaintenanceState(maintProcs);
    const env = getEnvSummary();
    const security = getSecuritySummary();
    const data = getDataSummary();
    const profile = getBotProfile();
    const cloud = getCloudPlaceholderConfig();

    let mode = 'OFFLINE';
    if (mainProcs.length > 0) {
        mode = 'ONLINE';
    } else if (maintState.active) {
        mode = 'MAINTENANCE';
    }

    const activeProcs = mode === 'ONLINE' ? mainProcs : (mode === 'MAINTENANCE' ? maintProcs : []);
    const memoryMB = activeProcs.reduce((acc, p) => acc + (p.MemoryMB || 0), 0);

    return {
        mode,
        pids: activeProcs.map(p => p.ProcessId),
        memoryMB: Math.round(memoryMB * 10) / 10,
        mainProcs,
        maintState,
        appRunning: appProcs.length > 0,
        env,
        security,
        data,
        profile,
        cloud,
        directory: ROOT_DIR,
        logFile: LOG_FILE
    };
}

/**
 * Extracts Discord token from zen.env
 */
function getDiscordToken() {
    if (fs.existsSync(ENV_FILE)) {
        try {
            const raw = fs.readFileSync(ENV_FILE, 'utf8');
            const m = raw.match(/^DISCORD_TOKEN\s*=\s*(.+)$/m);
            if (m) return m[1].trim().replace(/^["']|["']$/g, '');
        } catch (e) {}
    }
    return process.env.DISCORD_TOKEN || '';
}

/**
 * Updates application bio description directly on Discord API via REST
 */
async function updateBioRemote(newBio) {
    const token = getDiscordToken();
    if (!token) {
        console.log(`\n${c.yellow}[!] DISCORD_TOKEN not found in zen.env. Saved to bot_profile.json only.${c.reset}`);
        return { success: false, error: 'DISCORD_TOKEN missing' };
    }

    try {
        const { REST, Routes } = require('discord.js');
        const rest = new REST({ version: '10' }).setToken(token);
        await rest.patch(Routes.currentApplication(), {
            body: { description: newBio }
        });
        console.log(`\n${c.green}✓ Bot "About Me" bio updated directly on Discord API!${c.reset}`);
        return { success: true };
    } catch (e) {
        console.log(`\n${c.red}✗ Failed to update Discord bio via REST: ${e.message}${c.reset}`);
        return { success: false, error: e.message };
    }
}

/**
 * Formats upgraded status dashboard output
 */
function printStatus() {
    const status = getFullStatus();

    let statusTag = `${c.red}${c.bold}○ OFFLINE${c.reset}`;
    if (status.mode === 'ONLINE') {
        statusTag = `${c.green}${c.bold}● ONLINE${c.reset} (PID: ${status.pids.join(', ')} | Mem: ${status.memoryMB.toFixed(1)} MB)`;
    } else if (status.mode === 'MAINTENANCE') {
        statusTag = `${c.yellow}${c.bold}🛠️ MAINTENANCE${c.reset} (PID: ${status.pids.join(', ')} | Reason: "${status.maintState.reason}")`;
    }

    const hostTag = status.env.deploymentMode === 'cloud'
        ? `${c.cyan}CLOUD 24/7${c.reset}`
        : `${c.green}LOCAL PC${c.reset}  (Cloud 24/7: ${c.yellow}Placeholder / Not Configured${c.reset})`;

    const secTag = status.security.locked
        ? `${c.green}LOCKED${c.reset} (@${status.security.ownerUsername} / ${status.security.ownerId}${status.security.requireDmOnly ? ' • DM-Only Vault' : ''})`
        : `${c.yellow}UNCONFIGURED${c.reset}`;

    const activeModel = status.env.provider === 'gemini' ? status.env.geminiModel : status.env.model;

    console.log(`\n${c.cyan}${c.bold}========================================================================${c.reset}`);
    console.log(`                   ${c.yellow}${c.bold}⚡ ZENBOT CONTROL CENTER v2.0 ⚡${c.reset}`);
    console.log(`${c.cyan}${c.bold}========================================================================${c.reset}`);
    console.log(`  Status:       ${statusTag}`);
    console.log(`  Host Mode:    ${hostTag}`);
    console.log(`  Security:     ${secTag}`);
    console.log(`  Presence:     ${c.yellow}${status.profile.activityType || 'Playing'}${c.reset} "${status.profile.activity || 'None'}" [${c.bold}${(status.profile.presence || 'online').toUpperCase()}${c.reset}]`);
    console.log(`  AI Engine:    ${c.bold}${status.env.provider.toUpperCase()}${c.reset} [${activeModel}] (Auto-Failover: active)`);
    console.log(`  Memory & DB:  ${c.magenta}${status.data.deckCount} deck(s)${c.reset} (${status.data.cardCount} cards) | ${c.blue}${status.data.factCount} fact(s)${c.reset} | ${c.cyan}${status.data.activeAutomationsCount}/${status.data.automationsCount} auto(s)${c.reset} | FTS5: ${status.data.sqliteSizeKB} KB`);
    console.log(`  Desktop App:  ${status.appRunning ? `${c.green}Running (http://127.0.0.1:4789)${c.reset}` : `${c.dim}Closed (run option [6] or ZenBot App.vbs)${c.reset}`}`);
    console.log(`  Directory:    ${c.dim}${ROOT_DIR}${c.reset}`);
    console.log(`${c.cyan}------------------------------------------------------------------------${c.reset}`);

    return status.mode === 'ONLINE';
}

function killPidList(procs, { silent = false } = {}) {
    for (const p of procs) {
        try {
            execFileSync('taskkill.exe', ['/pid', String(p.ProcessId), '/f', '/t'], {
                stdio: 'ignore',
                windowsHide: true
            });
            if (!silent) console.log(`  ${c.green}✓ Terminated PID ${p.ProcessId}${c.reset}`);
        } catch (e) {
            if (!silent) console.log(`  ${c.yellow}! PID ${p.ProcessId} already exited${c.reset}`);
        }
    }
    invalidateProcCache();
}

/**
 * Stops any running ZenBot main and/or maintenance processes
 */
function stopBot({ includeMaintenance = true, silent = false } = {}) {
    invalidateProcCache();
    const procs = listNodeProcesses({ fresh: true });
    const { mainProcs, maintProcs } = classifyProcesses(procs);
    const maintTargets = includeMaintenance ? maintProcs : [];
    const total = mainProcs.length + maintTargets.length;

    if (total === 0) {
        if (!silent) console.log(`\n${c.yellow}[*] ZenBot is already offline.${c.reset}`);
        if (fs.existsSync(PID_FILE)) try { fs.unlinkSync(PID_FILE); } catch (e) {}
        if (includeMaintenance && fs.existsSync(MAINT_STATE_FILE)) {
            try { fs.unlinkSync(MAINT_STATE_FILE); } catch (e) {}
        }
        return { success: true, stoppedCount: 0 };
    }

    if (!silent) console.log(`\n${c.yellow}[*] Stopping ${total} ZenBot process(es)...${c.reset}`);
    killPidList(mainProcs, { silent });
    killPidList(maintTargets, { silent });

    try {
        execFileSync('taskkill.exe', ['/fi', 'WINDOWTITLE eq ZenBot Live Console*', '/f', '/t'], {
            stdio: 'ignore',
            windowsHide: true
        });
    } catch (e) {}

    if (fs.existsSync(PID_FILE)) {
        try { fs.unlinkSync(PID_FILE); } catch (e) {}
    }
    if (includeMaintenance && fs.existsSync(MAINT_STATE_FILE)) {
        try { fs.unlinkSync(MAINT_STATE_FILE); } catch (e) {}
    }

    invalidateProcCache();
    if (!silent) console.log(`${c.green}${c.bold}[✓] ZenBot has been turned OFF.${c.reset}`);
    return { success: true, stoppedCount: total };
}

/**
 * Switches ZenBot into standalone Maintenance Mode responder.
 */
function startMaintenance(reason = 'Upgrading systems & applying improvements', { silent = false } = {}) {
    const cleanReason = String(reason || '').trim() || 'Upgrading systems & applying improvements';
    // Stop main bot and any stale maintenance responder cleanly
    stopBot({ includeMaintenance: true, silent: true });

    ensureDataDir();
    const child = spawn(process.execPath, [path.join(ROOT_DIR, 'scripts', 'maintenance-mode.js'), '--reason', cleanReason], {
        cwd: ROOT_DIR,
        detached: true,
        stdio: 'ignore',
        windowsHide: true
    });
    child.unref();
    invalidateProcCache();

    if (!silent) {
        console.log(`\n${c.yellow}${c.bold}[🛠️] ZenBot switched to MAINTENANCE MODE!${c.reset}`);
        console.log(`  PID:     ${child.pid}`);
        console.log(`  Status:  DND — "🛠️ Under Maintenance — Back soon!"`);
        console.log(`  Notice:  "${cleanReason}"`);
    }
    return { success: true, mode: 'MAINTENANCE', pid: child.pid, reason: cleanReason };
}

/**
 * Launches ZenBot in a dedicated Live Console window.
 */
function startLiveWindow({ silent = false } = {}) {
    const { mainProcs: procs, maintProcs } = classifyProcesses(listNodeProcesses({ fresh: true }));
    if (maintProcs.length > 0) {
        killPidList(maintProcs, { silent: true });
        if (fs.existsSync(MAINT_STATE_FILE)) try { fs.unlinkSync(MAINT_STATE_FILE); } catch (e) {}
    }

    if (procs.length > 0) {
        if (!silent) {
            console.log(`\n${c.yellow}[!] ZenBot is already running (PID: ${procs.map(p => p.ProcessId).join(', ')}).${c.reset}`);
        }
        return { success: true, alreadyRunning: true, pids: procs.map(p => p.ProcessId) };
    }

    if (!silent) console.log(`\n${c.green}[+] Opening ZenBot Live Console in a new window...${c.reset}`);
    const child = spawn('cmd.exe', [
        '/c', 'start', 'ZenBot Live Console', 'cmd.exe', '/k',
        'title ZenBot Live Console && echo [ZenBot Live Console] && echo Press Ctrl+C to stop or run "zen.bat off" in Control Center. && echo. && node index.js && echo. && echo ZenBot exited. Press any key to close... && pause >nul && exit'
    ], {
        cwd: ROOT_DIR,
        detached: true,
        stdio: 'ignore'
    });
    child.unref();
    invalidateProcCache();
    if (!silent) {
        console.log(`  ${c.green}✓ Live Console window launched!${c.reset}`);
    }
    return { success: true, mode: 'LIVE_WINDOW', pid: child.pid };
}

/**
 * Starts ZenBot directly in the current terminal window.
 */
function startForeground(callback = null) {
    const { mainProcs: procs, maintProcs } = classifyProcesses(listNodeProcesses({ fresh: true }));
    if (maintProcs.length > 0) {
        killPidList(maintProcs, { silent: true });
        if (fs.existsSync(MAINT_STATE_FILE)) try { fs.unlinkSync(MAINT_STATE_FILE); } catch (e) {}
    }

    if (procs.length > 0) {
        console.log(`\n${c.yellow}[!] ZenBot is already running (PID: ${procs.map(p => p.ProcessId).join(', ')}).${c.reset}`);
        if (callback) callback();
        return;
    }

    console.log(`\n${c.green}[+] Starting ZenBot in this terminal...${c.reset}`);
    console.log(`${c.dim}Press Ctrl+C to stop ZenBot and return to the menu.${c.reset}\n`);

    const child = spawn(process.execPath, [path.join(ROOT_DIR, 'index.js')], {
        cwd: ROOT_DIR,
        stdio: 'inherit'
    });

    child.on('exit', (code) => {
        console.log(`\n${c.yellow}[*] ZenBot process finished (exit code ${code}).${c.reset}`);
        if (callback) {
            setTimeout(callback, 1000);
        }
    });
}

/**
 * Starts ZenBot as a silent background daemon (logger.js tees directly to data/zenbot.log)
 */
function startBackground({ silent = false } = {}) {
    const { mainProcs: procs, maintProcs } = classifyProcesses(listNodeProcesses({ fresh: true }));
    if (maintProcs.length > 0) {
        killPidList(maintProcs, { silent: true });
        if (fs.existsSync(MAINT_STATE_FILE)) try { fs.unlinkSync(MAINT_STATE_FILE); } catch (e) {}
    }

    if (procs.length > 0) {
        if (!silent) {
            console.log(`\n${c.yellow}[!] ZenBot is already running (PID: ${procs.map(p => p.ProcessId).join(', ')}).${c.reset}`);
        }
        return { success: true, alreadyRunning: true, pids: procs.map(p => p.ProcessId) };
    }

    ensureDataDir();
    const child = spawn(process.execPath, [path.join(ROOT_DIR, 'index.js')], {
        cwd: ROOT_DIR,
        detached: true,
        stdio: 'ignore',
        windowsHide: true
    });
    child.unref();
    invalidateProcCache();

    try {
        fs.writeFileSync(PID_FILE, String(child.pid), 'utf8');
    } catch (e) {}

    if (!silent) {
        console.log(`\n${c.green}${c.bold}[✓] ZenBot launched in Background Daemon mode!${c.reset}`);
        console.log(`  PID:        ${child.pid}`);
        console.log(`  Log File:   ${c.cyan}${LOG_FILE}${c.reset}`);
        console.log(`  To stop:    Run 'zen.bat off' or switch to Maintenance Mode [3].`);
    }
    return { success: true, mode: 'BACKGROUND', pid: child.pid };
}

/**
 * Restarts ZenBot cleanly
 */
function restartBot(bg = true, { silent = false } = {}) {
    if (!silent) console.log(`\n${c.cyan}[*] Restarting ZenBot...${c.reset}`);
    stopBot({ includeMaintenance: true, silent });
    return new Promise((resolve) => {
        setTimeout(() => {
            const res = bg ? startBackground({ silent }) : startLiveWindow({ silent });
            resolve(res);
        }, 900);
    });
}

/**
 * Displays recent log entries
 */
function showLogs(count = 40) {
    const lines = readLogLines(count);
    if (lines.length === 0) {
        console.log(`\n${c.yellow}[!] No log entries yet in ${LOG_FILE}.${c.reset}`);
        return;
    }

    console.log(`\n${c.cyan}--- Last ${lines.length} lines of ${LOG_FILE} ---${c.reset}`);
    console.log(lines.join('\n'));
    console.log(`${c.cyan}--- End of logs ---${c.reset}\n`);
}

/**
 * Registers Discord slash commands
 */
function registerSlash({ quiet = false } = {}) {
    if (!quiet) console.log(`\n${c.cyan}[*] Synchronizing Discord Slash Commands...${c.reset}`);
    try {
        const out = execFileSync(
            process.execPath,
            ['-e', "require('./src/handlers/slashCommands').registerSlashCommands(require('./src/config'))"],
            {
                cwd: ROOT_DIR,
                encoding: 'utf8',
                windowsHide: true,
                stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit'
            }
        );
        if (!quiet) console.log(`\n${c.green}[✓] Slash command registration finished.${c.reset}`);
        return { success: true, output: out || 'Slash commands registered.' };
    } catch (e) {
        if (!quiet) console.log(`\n${c.red}[✗] Error registering slash commands: ${e.message}${c.reset}`);
        return { success: false, error: e.message };
    }
}

/**
 * Launches the Local Desktop Control Center App strictly in Brave Browser (zero CMD flash)
 */
function launchDesktopApp({ silent = false } = {}) {
    const existing = findDesktopAppProcesses({ fresh: true });
    if (existing.length > 0) {
        if (!silent) console.log(`\n${c.cyan}[*] ZenBot Desktop App server already running — opening Brave window...${c.reset}`);
        const braveRes = openInBrave('http://127.0.0.1:4789', { appMode: true });
        if (!braveRes.success) {
            if (!silent) console.log(`\n${c.red}[✗] ${braveRes.error}${c.reset}`);
            return { success: false, error: braveRes.error };
        }
        return { success: true, alreadyRunning: true, url: 'http://127.0.0.1:4789', launchedWith: braveRes.launchedWith };
    }

    if (!silent) console.log(`\n${c.green}[+] Launching ZenBot Local Desktop App in Brave...${c.reset}`);
    const child = spawn(process.execPath, [path.join(ROOT_DIR, 'scripts', 'desktop-app.js')], {
        cwd: ROOT_DIR,
        detached: true,
        stdio: 'ignore',
        windowsHide: true
    });
    child.unref();
    invalidateProcCache();
    return { success: true, pid: child.pid, url: 'http://127.0.0.1:4789' };
}

/**
 * Creates a Desktop shortcut for ZenBot App.vbs
 */
function createDesktopShortcut() {
    try {
        const vbsPath = path.join(ROOT_DIR, 'ZenBot App.vbs');
        if (!fs.existsSync(vbsPath)) {
            return { success: false, error: 'ZenBot App.vbs not found in workspace root.' };
        }
        const ps = [
            `$s = (New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Desktop') + '\\ZenBot Control Center.lnk');`,
            `$s.TargetPath = 'wscript.exe';`,
            `$s.Arguments = '"${vbsPath}"';`,
            `$s.WorkingDirectory = '${ROOT_DIR}';`,
            `$s.Description = 'Open ZenBot Local Control Center App';`,
            `$s.Save()`
        ].join(' ');
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], {
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        return { success: true, shortcutName: 'ZenBot Control Center.lnk' };
    } catch (e) {
        return { success: false, error: e.message };
    }
}

function toggleAutostart(install = true, mode = 'local') {
    if (!fs.existsSync(AUTOSTART_SCRIPT)) {
        return { success: false, error: 'deploy/install-windows-autostart.ps1 not found.' };
    }
    try {
        const args = install
            ? ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', AUTOSTART_SCRIPT, '-Mode', mode]
            : ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', AUTOSTART_SCRIPT, '-Uninstall'];
        const out = execFileSync('powershell.exe', args, {
            cwd: ROOT_DIR,
            encoding: 'utf8',
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        return { success: true, output: out.trim() };
    } catch (e) {
        return { success: false, error: e.message };
    }
}

/**
 * Sub-menu for Cloud 24/7 Placeholder setup
 */
function manageCloudPlaceholder(rl, backCallback) {
    const cloud = getCloudPlaceholderConfig();
    console.log(`\n${c.blue}${c.bold}========================================================================${c.reset}`);
    console.log(`           ${c.yellow}☁️  CLOUD 24/7 DEPLOYMENT (PLACEHOLDER — NOT CONFIGURED)  ☁️${c.reset}`);
    console.log(`${c.blue}${c.bold}========================================================================${c.reset}`);
    console.log(`  Status:       ${c.yellow}PLACEHOLDER ONLY (Local PC Mode Active)${c.reset}`);
    console.log(`  Provider:     ${cloud.provider}`);
    console.log(`  Region:       ${cloud.region}`);
    console.log(`  VM Host:      ${cloud.vmHost || '(not set yet)'}`);
    console.log(`  PC Bridge:    ${cloud.bridgeUrl || '(not set yet)'}`);
    console.log(`  Guide:        ${c.cyan}${CLOUD_GUIDE_FILE}${c.reset}`);
    console.log(`${c.blue}------------------------------------------------------------------------${c.reset}`);
    console.log(`  ${c.bold}[1]${c.reset} Edit Placeholder Cloud Provider / Region`);
    console.log(`  ${c.bold}[2]${c.reset} Set Placeholder VM Host / Bridge URL`);
    console.log(`  ${c.bold}[3]${c.reset} Open Cloud Deployment Guide (deploy/CLOUD_DEPLOY_GUIDE.md)`);
    console.log(`  ${c.bold}[0]${c.reset} Return to Main Menu`);
    console.log(`${c.blue}------------------------------------------------------------------------${c.reset}`);

    rl.question(`\n${c.bold}Cloud>${c.reset} `, (ans) => {
        const ch = ans.trim();
        if (ch === '1') {
            rl.question(`Placeholder Provider (e.g. Oracle Cloud Always Free): `, (prov) => {
                rl.question(`Placeholder Region (e.g. ap-singapore-1): `, (reg) => {
                    saveCloudPlaceholderConfig({
                        provider: prov.trim() || cloud.provider,
                        region: reg.trim() || cloud.region
                    });
                    console.log(`\n${c.green}✓ Saved placeholder Cloud metadata.${c.reset}`);
                    setTimeout(() => manageCloudPlaceholder(rl, backCallback), 900);
                });
            });
        } else if (ch === '2') {
            rl.question(`Placeholder VM Host / IP (optional): `, (host) => {
                rl.question(`Placeholder PC Bridge WSS URL (optional): `, (bridge) => {
                    saveCloudPlaceholderConfig({
                        vmHost: host.trim(),
                        bridgeUrl: bridge.trim()
                    });
                    console.log(`\n${c.green}✓ Saved placeholder Cloud endpoint preview.${c.reset}`);
                    setTimeout(() => manageCloudPlaceholder(rl, backCallback), 900);
                });
            });
        } else if (ch === '3') {
            try {
                spawn('explorer.exe', [CLOUD_GUIDE_FILE], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
                console.log(`\n${c.green}✓ Opened deploy/CLOUD_DEPLOY_GUIDE.md.${c.reset}`);
            } catch (e) {
                console.log(`\n${c.yellow}Guide located at: ${CLOUD_GUIDE_FILE}${c.reset}`);
            }
            setTimeout(() => manageCloudPlaceholder(rl, backCallback), 1000);
        } else if (ch === '0' || ch === 'back' || ch === 'exit') {
            backCallback();
        } else {
            setTimeout(() => manageCloudPlaceholder(rl, backCallback), 600);
        }
    });
}

/**
 * Sub-menu for managing bot profile, presence, and bio
 */
function manageBotProfile(rl, backCallback) {
    const prof = getBotProfile();
    console.log(`\n${c.magenta}${c.bold}========================================================================${c.reset}`);
    console.log(`                   ${c.yellow}🤖 BOT DISCORD PROFILE & PRESENCE 🤖${c.reset}`);
    console.log(`${c.magenta}${c.bold}========================================================================${c.reset}`);
    console.log(`  Current Activity: ${c.bold}${prof.activityType || 'Playing'}${c.reset} "${c.cyan}${prof.activity || 'None'}${c.reset}"`);
    console.log(`  Current Presence: ${c.green}${c.bold}${(prof.presence || 'online').toUpperCase()}${c.reset}`);
    console.log(`  Current Bio:      ${c.dim}${prof.bio ? prof.bio.slice(0, 100) : '(No bio set)'}${c.reset}`);
    console.log(`${c.magenta}------------------------------------------------------------------------${c.reset}`);
    console.log(`  ${c.bold}[1]${c.reset} Change Status / Activity Name`);
    console.log(`  ${c.bold}[2]${c.reset} Change Activity Type (Watching / Playing / Listening / Competing)`);
    console.log(`  ${c.bold}[3]${c.reset} Change Online Presence (Online / Idle / DND)`);
    console.log(`  ${c.bold}[4]${c.reset} Change Application Bio / About Me (Syncs to Discord)`);
    console.log(`  ${c.bold}[0]${c.reset} Return to Main Menu`);
    console.log(`${c.magenta}------------------------------------------------------------------------${c.reset}`);

    rl.question(`\n${c.bold}Profile>${c.reset} `, async (ans) => {
        const choice = ans.trim();
        switch (choice) {
            case '1':
                rl.question(`\nEnter new activity text (e.g. trying my best | !help): `, (text) => {
                    const clean = text.trim();
                    if (clean) {
                        saveBotProfile({ activity: clean });
                        console.log(`\n${c.green}✓ Status name updated to: "${clean}"${c.reset}`);
                    }
                    setTimeout(() => manageBotProfile(rl, backCallback), 900);
                });
                break;

            case '2':
                console.log(`\nSelect Activity Type:\n  [1] Watching  [2] Playing  [3] Listening to  [4] Competing in`);
                rl.question(`Choice (1-4): `, (typeChoice) => {
                    const map = { '1': 'Watching', '2': 'Playing', '3': 'Listening', '4': 'Competing' };
                    const selected = map[typeChoice.trim()];
                    if (selected) {
                        saveBotProfile({ activityType: selected });
                        console.log(`\n${c.green}✓ Activity type updated to: ${selected}${c.reset}`);
                    }
                    setTimeout(() => manageBotProfile(rl, backCallback), 900);
                });
                break;

            case '3':
                console.log(`\nSelect Presence Status:\n  [1] Online  [2] Idle  [3] Do Not Disturb`);
                rl.question(`Choice (1-3): `, (pChoice) => {
                    const map = { '1': 'online', '2': 'idle', '3': 'dnd' };
                    const selected = map[pChoice.trim()];
                    if (selected) {
                        saveBotProfile({ presence: selected });
                        console.log(`\n${c.green}✓ Presence updated to: ${selected.toUpperCase()}${c.reset}`);
                    }
                    setTimeout(() => manageBotProfile(rl, backCallback), 900);
                });
                break;

            case '4':
                rl.question(`\nEnter new "About Me" bio text: `, async (newBio) => {
                    const clean = newBio.trim();
                    if (clean) {
                        saveBotProfile({ bio: clean });
                        await updateBioRemote(clean);
                    }
                    setTimeout(() => manageBotProfile(rl, backCallback), 1200);
                });
                break;

            case '0':
            case 'back':
            case 'exit':
                backCallback();
                break;

            default:
                setTimeout(() => manageBotProfile(rl, backCallback), 800);
                break;
        }
    });
}

/**
 * Interactive Menu loop
 */
function runMenu() {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    function showPrompt() {
        printStatus();
        console.log(`  ${c.bold}[1]${c.reset} Turn ON  (Live Console Window)`);
        console.log(`  ${c.bold}[2]${c.reset} Turn ON  (Silent Background Daemon)`);
        console.log(`  ${c.bold}[3]${c.reset} Enter MAINTENANCE Mode (DND status + auto-reply to mentions/DMs)`);
        console.log(`  ${c.bold}[4]${c.reset} Turn OFF (Stop Bot & Maintenance Responder)`);
        console.log(`  ${c.bold}[5]${c.reset} Restart Bot`);
        console.log(`  ${c.bold}[6]${c.reset} ${c.cyan}${c.bold}Open Local Desktop App${c.reset} (Visual Control Center)`);
        console.log(`  ${c.bold}[7]${c.reset} Cloud 24/7 Control ${c.yellow}[Placeholder — Not Configured]${c.reset}`);
        console.log(`  ${c.bold}[8]${c.reset} View Recent Logs (${c.dim}data/zenbot.log${c.reset})`);
        console.log(`  ${c.bold}[9]${c.reset} Switch Default AI Provider (Groq <-> Gemini) or Sync Slash Commands`);
        console.log(`  ${c.bold}[P]${c.reset} Manage Discord Profile / Presence / Bio`);
        console.log(`  ${c.bold}[W]${c.reset} Desktop Shortcut / Windows Auto-Start`);
        console.log(`  ${c.bold}[R]${c.reset} Refresh Status   ${c.bold}[0]${c.reset} Exit`);
        console.log(`${c.cyan}------------------------------------------------------------------------${c.reset}`);

        rl.question(`\n${c.bold}ZenBot>${c.reset} `, async (answer) => {
            const cmd = answer.trim().toLowerCase();

            switch (cmd) {
                case '1':
                case 'on':
                case 'start':
                case 'win':
                    startLiveWindow();
                    setTimeout(showPrompt, 1200);
                    break;

                case '2':
                case 'bg':
                case 'background':
                case 'daemon':
                    startBackground();
                    setTimeout(showPrompt, 1200);
                    break;

                case '3':
                case 'maint':
                case 'maintenance':
                    rl.question(`Maintenance reason (Enter for default): `, (reason) => {
                        startMaintenance(reason);
                        setTimeout(showPrompt, 1400);
                    });
                    break;

                case '4':
                case 'off':
                case 'stop':
                    stopBot();
                    setTimeout(showPrompt, 1000);
                    break;

                case '5':
                case 'restart':
                    await restartBot(true);
                    setTimeout(showPrompt, 1200);
                    break;

                case '6':
                case 'app':
                case 'ui':
                    launchDesktopApp();
                    setTimeout(showPrompt, 1200);
                    break;

                case '7':
                case 'cloud':
                    manageCloudPlaceholder(rl, () => showPrompt());
                    break;

                case '8':
                case 'logs':
                case 'log':
                    showLogs();
                    setTimeout(showPrompt, 1200);
                    break;

                case '9':
                case 'provider':
                case 'slash':
                    rl.question(`Action — [g]roq, g[e]mini, or [s]ync slash commands: `, (sub) => {
                        const s = sub.trim().toLowerCase();
                        if (s === 'g' || s === 'groq') {
                            const res = setDefaultProvider('groq');
                            console.log(res.success ? `\n${c.green}✓ Default AI switched to GROQ (restart bot to apply).${c.reset}` : `\n${c.red}${res.error}${c.reset}`);
                        } else if (s === 'e' || s === 'gemini') {
                            const res = setDefaultProvider('gemini');
                            console.log(res.success ? `\n${c.green}✓ Default AI switched to GEMINI (restart bot to apply).${c.reset}` : `\n${c.red}${res.error}${c.reset}`);
                        } else if (s === 's' || s === 'slash') {
                            registerSlash();
                        }
                        setTimeout(showPrompt, 1200);
                    });
                    break;

                case 'p':
                case 'profile':
                case 'bot':
                    manageBotProfile(rl, () => showPrompt());
                    break;

                case 'w':
                case 'shortcut':
                case 'autostart':
                    rl.question(`[1] Create Desktop App Shortcut, [2] Install Windows Auto-Start, [3] Remove Auto-Start: `, (sub) => {
                        const s = sub.trim();
                        if (s === '1') {
                            const res = createDesktopShortcut();
                            console.log(res.success ? `\n${c.green}✓ Created Desktop shortcut: ${res.shortcutName}${c.reset}` : `\n${c.red}${res.error}${c.reset}`);
                        } else if (s === '2') {
                            const res = toggleAutostart(true, 'local');
                            console.log(res.success ? `\n${c.green}✓ Installed Windows Auto-Start (local mode).${c.reset}` : `\n${c.red}${res.error}${c.reset}`);
                        } else if (s === '3') {
                            const res = toggleAutostart(false);
                            console.log(res.success ? `\n${c.green}✓ Removed Windows Auto-Start task.${c.reset}` : `\n${c.red}${res.error}${c.reset}`);
                        }
                        setTimeout(showPrompt, 1200);
                    });
                    break;

                case 'r':
                case 'status':
                case 'refresh':
                    showPrompt();
                    break;

                case 'fg':
                    rl.close();
                    startForeground(() => runMenu());
                    break;

                case '0':
                case 'exit':
                case 'quit':
                case 'q':
                    console.log(`\n${c.green}Goodbye! ZenBot background processes remain active if running.${c.reset}\n`);
                    rl.close();
                    process.exit(0);
                    break;

                default:
                    console.log(`\n${c.yellow}Unknown option "${answer}".${c.reset}`);
                    setTimeout(showPrompt, 900);
                    break;
            }
        });
    }

    showPrompt();
}

if (require.main === module) {
    const arg = (process.argv[2] || '').toLowerCase();

    switch (arg) {
        case '1':
        case 'on':
        case 'start':
        case 'win':
            startLiveWindow();
            break;

        case '2':
        case 'bg':
        case 'background':
        case 'daemon':
            startBackground();
            break;

        case 'fg':
        case 'foreground':
            startForeground();
            break;

        case '3':
        case 'maint':
        case 'maintenance':
            startMaintenance(process.argv.slice(3).join(' '));
            break;

        case '4':
        case 'off':
        case 'stop':
            stopBot();
            break;

        case '5':
        case 'restart':
            restartBot(!process.argv.includes('--live'));
            break;

        case '6':
        case 'app':
        case 'ui':
            launchDesktopApp();
            break;

        case 'cloud':
            console.log(JSON.stringify(getCloudPlaceholderConfig(), null, 2));
            break;

        case 'status':
            printStatus();
            break;

        case 'register':
        case 'slash':
            registerSlash();
            break;

        case 'logs':
        case 'log':
            showLogs();
            break;

        case 'provider': {
            const next = process.argv[3];
            const res = setDefaultProvider(next);
            if (res.success) {
                console.log(`\n${c.green}[✓] Default AI provider updated to: ${res.provider.toUpperCase()}${c.reset}\n`);
            } else {
                console.log(`\n${c.red}[✗] ${res.error}${c.reset}\n`);
                process.exit(1);
            }
            break;
        }

        case 'shortcut': {
            const res = createDesktopShortcut();
            if (res.success) {
                console.log(`\n${c.green}[✓] Created Desktop shortcut: ${res.shortcutName}${c.reset}\n`);
            } else {
                console.log(`\n${c.red}[✗] ${res.error}${c.reset}\n`);
                process.exit(1);
            }
            break;
        }

        case 'autostart': {
            const sub = (process.argv[3] || 'on').toLowerCase();
            const res = toggleAutostart(sub !== 'off' && sub !== 'remove' && sub !== 'uninstall', 'local');
            console.log(res.success ? `\n${c.green}[✓] ${res.output || 'Autostart updated.'}${c.reset}\n` : `\n${c.red}[✗] ${res.error}${c.reset}\n`);
            break;
        }

        case 'bot':
        case 'profile':
        case 'bot-profile': {
            const prof = getBotProfile();
            console.log(`\n${c.magenta}========================================================================${c.reset}`);
            console.log(`                   ${c.yellow}🤖 BOT DISCORD PROFILE & PRESENCE 🤖${c.reset}`);
            console.log(`${c.magenta}========================================================================${c.reset}`);
            console.log(`  Status Name:   "${prof.activity || 'None'}"`);
            console.log(`  Activity Type: ${prof.activityType || 'Playing'}`);
            console.log(`  Presence:      ${(prof.presence || 'online').toUpperCase()}`);
            console.log(`  Bio/About Me:  ${prof.bio || '(None)'}`);
            console.log(`${c.magenta}========================================================================${c.reset}\n`);
            break;
        }

        case 'set-status':
        case 'status-set': {
            const text = process.argv.slice(3).join(' ').trim();
            if (!text) {
                console.log(`\nUsage: node scripts/ctl.js set-status "Your status text"`);
                process.exit(1);
            }
            saveBotProfile({ activity: text });
            console.log(`\n${c.green}[✓] Updated bot activity to: "${text}"${c.reset}\n`);
            break;
        }

        case 'set-bio':
        case 'bio-set': {
            const bio = process.argv.slice(3).join(' ').trim();
            if (!bio) {
                console.log(`\nUsage: node scripts/ctl.js set-bio "Your bio text"`);
                process.exit(1);
            }
            saveBotProfile({ bio });
            updateBioRemote(bio);
            break;
        }

        case 'set-presence': {
            const presence = (process.argv[3] || '').toLowerCase().trim();
            if (!['online', 'idle', 'dnd'].includes(presence)) {
                console.log(`\nUsage: node scripts/ctl.js set-presence [online|idle|dnd]`);
                process.exit(1);
            }
            saveBotProfile({ presence });
            console.log(`\n${c.green}[✓] Updated bot presence to: ${presence.toUpperCase()}${c.reset}\n`);
            break;
        }

        case 'menu':
        case '':
            runMenu();
            break;

        default:
            console.log(`\nUsage: node scripts/ctl.js [on|bg|fg|maintenance|off|restart|status|app|cloud|logs|slash|provider|shortcut|autostart|profile]`);
            process.exit(1);
    }
}

module.exports = {
    ROOT_DIR,
    DATA_DIR,
    LOG_FILE,
    CLOUD_GUIDE_FILE,
    findBraveExe,
    openInBrave,
    findZenProcesses,
    findMaintenanceProcesses,
    findDesktopAppProcesses,
    getMaintenanceState,
    getEnvSummary,
    setDefaultProvider,
    getSecuritySummary,
    getDataSummary,
    getAutomationsList,
    getPreferencesList,
    getCloudPlaceholderConfig,
    saveCloudPlaceholderConfig,
    getBotProfile,
    saveBotProfile,
    updateBioRemote,
    readLogLines,
    getFullStatus,
    startLiveWindow,
    startBackground,
    startMaintenance,
    stopBot,
    restartBot,
    registerSlash,
    launchDesktopApp,
    createDesktopShortcut,
    toggleAutostart
};
