/**
 * ZenBot Encrypted PC Companion Bridge (Laptop Daemon)
 *
 * Runs silently on Lance's Windows laptop (auto-started at login).
 * Opens ZERO inbound ports — initiates an outbound WebSocket to the 24/7 Cloud Brain,
 * authenticates with HMAC-SHA256 challenge-response (PC_BRIDGE_SECRET), pushes
 * Win32 GetLastInputInfo hardware idle telemetry, and handles strictly read-only
 * Personal Vault requests after local multi-factor security.env verification.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const config = require('../src/config');
const WorkspaceService = require('../src/services/workspaceService');
const OwnerAvailabilityService = require('../src/services/ownerAvailability');
const logger = require('../src/utils/logger');

const ALLOWED_LOCAL_OPS = new Set([
    'list_directory',
    'find_files',
    'search_files',
    'read_file',
    'fetch_file_bytes'
]);

const bridgeUrl = config.deployment.bridgeUrl;
const bridgeSecret = config.deployment.bridgeSecret;

if (!bridgeUrl) {
    logger.error('PC Companion Bridge Error: PC_BRIDGE_URL is not configured in security.env / zen.env.');
    process.exit(1);
}
if (!bridgeSecret || bridgeSecret.length < 24) {
    logger.error('PC Companion Bridge Error: PC_BRIDGE_SECRET must be at least 24 characters.');
    process.exit(1);
}

const workspaceService = new WorkspaceService({
    rootDir: config.paths.root,
    vaultDirs: config.paths.vaultPaths
});
const availabilityService = new OwnerAvailabilityService({ config, client: null });

let ws = null;
let telemetryTimer = null;
let reconnectAttempt = 0;
let shuttingDown = false;

async function executeBridgeRpc(msg) {
    const { op, args = {}, auth = {} } = msg;

    if (!ALLOWED_LOCAL_OPS.has(op)) {
        throw new Error(`Security Block: Operation "${op}" is not permitted on the PC Companion.`);
    }

    // Defense-in-depth: independently re-verify exact ID, Username, and DM lock against local security.env
    const access = config.security.verifyFileAccess({
        userId: auth.userId,
        username: auth.username,
        isDM: Boolean(auth.isDM)
    });
    if (!access.allowed) {
        logger.warn(`[PC-BRIDGE SECURITY BLOCK] Rejected remote ${op}: ${access.reason}`);
        throw new Error(`High-Security Vault Lock: ${access.reason}`);
    }

    switch (op) {
        case 'list_directory':
            return await workspaceService.listDirectory(args.dirPath || args.path || '.', args.depth || 1);
        case 'find_files':
            return await workspaceService.findFilesByName(args.query, args.location || 'all', 25);
        case 'search_files':
            return await workspaceService.searchFiles(args.query, args.dirPath || args.path || '.', 20);
        case 'read_file':
            return await workspaceService.readFile(args.filePath, args.maxLines, args.offset);
        case 'fetch_file_bytes': {
            const fullPath = workspaceService.resolveReadPath(args.filePath);
            if (!fs.existsSync(fullPath)) {
                throw new Error(`File not found: "${args.filePath}".`);
            }
            const stat = fs.statSync(fullPath);
            if (!stat.isFile()) {
                throw new Error(`"${args.filePath}" is a directory, not a file.`);
            }
            const maxBytes = 25 * 1024 * 1024;
            if (stat.size > maxBytes) {
                throw new Error(`File "${path.basename(fullPath)}" is ${(stat.size / (1024 * 1024)).toFixed(2)} MB (exceeds Discord 25 MB limit).`);
            }
            const dataBuf = fs.readFileSync(fullPath);
            return {
                fileName: path.basename(fullPath),
                sizeBytes: stat.size,
                base64: dataBuf.toString('base64')
            };
        }
        default:
            throw new Error(`Unsupported bridge operation: ${op}`);
    }
}

function sendTelemetry() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    availabilityService.queryHardwareIdleMs().then((idleMs) => {
        if (typeof idleMs === 'number' && ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'telemetry', idleMs }));
        }
    }).catch(() => {});
}

function connect() {
    if (shuttingDown) return;

    logger.info(`PC Companion connecting to ${bridgeUrl}...`);
    ws = new WebSocket(bridgeUrl);

    ws.on('message', async (raw) => {
        let msg;
        try {
            msg = JSON.parse(raw.toString('utf8'));
        } catch (e) {
            return;
        }

        if (msg.type === 'auth_challenge' && msg.nonce) {
            const ts = Date.now();
            const hmac = crypto
                .createHmac('sha256', bridgeSecret)
                .update(`${msg.nonce}:${ts}`)
                .digest('hex');

            ws.send(JSON.stringify({
                type: 'auth_response',
                deviceName: os.hostname(),
                ts,
                hmac
            }));
            return;
        }

        if (msg.type === 'auth_ok') {
            reconnectAttempt = 0;
            logger.success(`PC Companion authenticated and online (${os.hostname()}).`);
            sendTelemetry();
            if (telemetryTimer) clearInterval(telemetryTimer);
            telemetryTimer = setInterval(sendTelemetry, 30 * 1000);
            if (typeof telemetryTimer.unref === 'function') telemetryTimer.unref();
            return;
        }

        if (msg.type === 'rpc_request' && msg.reqId) {
            try {
                const result = await executeBridgeRpc(msg);
                ws.send(JSON.stringify({ type: 'rpc_response', reqId: msg.reqId, result }));
            } catch (err) {
                ws.send(JSON.stringify({ type: 'rpc_response', reqId: msg.reqId, error: err.message }));
            }
        }
    });

    ws.on('close', (code, reason) => {
        if (telemetryTimer) {
            clearInterval(telemetryTimer);
            telemetryTimer = null;
        }
        if (shuttingDown) return;

        reconnectAttempt += 1;
        const delayMs = Math.min(60000, 3000 * Math.pow(1.5, Math.min(reconnectAttempt - 1, 6)));
        logger.warn(`PC Companion disconnected (${code} ${reason || ''}). Reconnecting in ${Math.round(delayMs / 1000)}s...`);
        setTimeout(connect, delayMs);
    });

    ws.on('error', (err) => {
        logger.warn(`PC Companion socket error: ${err.message}`);
    });
}

process.on('SIGINT', () => {
    shuttingDown = true;
    if (telemetryTimer) clearInterval(telemetryTimer);
    try { ws?.close(); } catch (e) {}
    process.exit(0);
});
process.on('SIGTERM', () => {
    shuttingDown = true;
    if (telemetryTimer) clearInterval(telemetryTimer);
    try { ws?.close(); } catch (e) {}
    process.exit(0);
});

connect();
