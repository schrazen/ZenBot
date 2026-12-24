/**
 * ZenBot Encrypted PC Companion Bridge (Laptop Daemon)
 *
 * Runs silently on Lance's Windows laptop (auto-started at login).
 * Opens ZERO inbound ports — initiates an outbound WebSocket to the 24/7 Cloud Brain,
 * authenticates with HMAC-SHA256 challenge-response (PC_BRIDGE_SECRET), pushes
 * Win32 GetLastInputInfo hardware idle telemetry, and handles strictly read-only
 * Personal Vault requests after local multi-factor security.env verification.
 */

if (!process.env.ZENBOT_LOG_SOURCE) process.env.ZENBOT_LOG_SOURCE = 'bridge';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const config = require('../src/config');
const WorkspaceService = require('../src/services/workspaceService');
const OwnerAvailabilityService = require('../src/services/ownerAvailability');
const logger = require('../src/utils/logger');
const { startLocalControl, PIPE_NAMES } = require('../src/utils/localControl');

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

/** Plaintext transport is only allowed over loopback or Tailscale (100.64.0.0/10). */
function isAllowedBridgeUrl(rawUrl) {
    let url;
    try {
        url = new URL(rawUrl);
    } catch (e) {
        return false;
    }
    if (url.protocol === 'wss:' || url.protocol === 'https:') return true;
    if (url.protocol !== 'ws:' && url.protocol !== 'http:') return false;
    if (process.env.PC_BRIDGE_ALLOW_INSECURE_WS === 'true') return true;

    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return true;
    if (!net.isIPv4(host)) return false;
    const [first, second] = host.split('.').map(Number);
    return first === 100 && second >= 64 && second <= 127;
}

if (!isAllowedBridgeUrl(bridgeUrl)) {
    logger.error('PC Companion Bridge Error: PC_BRIDGE_URL must use wss:// (plaintext ws:// is allowed only for loopback or Tailscale, or with PC_BRIDGE_ALLOW_INSECURE_WS=true).');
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
let bridgeState = 'connecting';
let localControl = null;

/** Hostname and port only: paths, query strings and credentials may carry secrets. */
function safeHostFromUrl(rawUrl) {
    try {
        return new URL(rawUrl).host;
    } catch (e) {
        return '';
    }
}

async function executeBridgeRpc(msg) {
    const { op, args = {}, auth = {} } = msg;

    if (!ALLOWED_LOCAL_OPS.has(op)) {
        throw new Error(`Security Block: Operation "${op}" is not permitted on the PC Companion.`);
    }

    // Local policy: only the configured owner ID may run allowed operations
    const ownerId = config.security.ownerId;
    const isOwnerRequest = Boolean(
        auth?.userId && ownerId && String(auth.userId).trim() === String(ownerId).trim()
    );
    if (!isOwnerRequest || !ALLOWED_LOCAL_OPS.has(op)) {
        logger.warn(`[PC-BRIDGE SECURITY BLOCK] Rejected remote ${op}: requester is not the configured owner.`);
        throw new Error('High-Security Vault Lock: requester is not the configured owner.');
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

    bridgeState = 'connecting';
    logger.info(`PC Companion connecting to ${new URL(bridgeUrl).protocol}//${safeHostFromUrl(bridgeUrl)}...`);
    const socket = new WebSocket(bridgeUrl);
    ws = socket;

    // Per-connection handshake state: nothing is trusted until the server proves it holds the secret
    let handshake = null;
    let authenticated = false;

    socket.on('message', async (raw) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        let msg;
        try {
            msg = JSON.parse(raw.toString('utf8'));
        } catch (e) {
            return;
        }

        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'auth_challenge') {
            // Strict hex format (and a single challenge) stops a rogue server from using
            // this client to sign a string shaped like its own server proof
            if (handshake || typeof msg.nonce !== 'string' || !/^[0-9a-f]{64}$/i.test(msg.nonce)) {
                socket.close(4003, 'Invalid auth challenge');
                return;
            }
            const clientNonce = crypto.randomBytes(32).toString('hex');
            handshake = { clientNonce, challengeNonce: msg.nonce };
            const ts = Date.now();
            const hmac = crypto
                .createHmac('sha256', bridgeSecret)
                .update(`${msg.nonce}:${ts}`)
                .digest('hex');

            socket.send(JSON.stringify({
                type: 'auth_response',
                deviceName: os.hostname(),
                clientNonce,
                ts,
                hmac
            }));
            return;
        }

        if (msg.type === 'auth_ok') {
            let verified = false;
            if (handshake && typeof msg.serverHmac === 'string') {
                const expected = Buffer.from(crypto
                    .createHmac('sha256', bridgeSecret)
                    .update(`${handshake.clientNonce}:${handshake.challengeNonce}:${msg.ts}`)
                    .digest('hex'), 'utf8');
                const provided = Buffer.from(msg.serverHmac, 'utf8');
                verified = provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
            }
            if (!verified) {
                logger.error('PC Companion Bridge: Server failed mutual authentication; closing connection.');
                socket.close(4003, 'Server authentication failed');
                return;
            }
            authenticated = true;
            bridgeState = 'connected';
            reconnectAttempt = 0;
            logger.success(`PC Companion authenticated and online (${os.hostname()}).`);
            sendTelemetry();
            if (telemetryTimer) clearInterval(telemetryTimer);
            telemetryTimer = setInterval(sendTelemetry, 30 * 1000);
            if (typeof telemetryTimer.unref === 'function') telemetryTimer.unref();
            return;
        }

        if (msg.type === 'rpc_request' && msg.reqId) {
            if (!authenticated) {
                logger.warn('PC Companion Bridge: RPC received before server authentication; closing connection.');
                socket.close(4003, 'Server not authenticated');
                return;
            }
            try {
                const result = await executeBridgeRpc(msg);
                socket.send(JSON.stringify({ type: 'rpc_response', reqId: msg.reqId, result }));
            } catch (err) {
                socket.send(JSON.stringify({ type: 'rpc_response', reqId: msg.reqId, error: err.message }));
            }
        }
    });

    socket.on('close', (code, reason) => {
        if (telemetryTimer) {
            clearInterval(telemetryTimer);
            telemetryTimer = null;
        }
        if (shuttingDown) return;

        bridgeState = 'retrying';
        reconnectAttempt += 1;
        const delayMs = Math.min(60000, 3000 * Math.pow(1.5, Math.min(reconnectAttempt - 1, 6)));
        logger.warn(`PC Companion disconnected (${code} ${reason || ''}). Reconnecting in ${Math.round(delayMs / 1000)}s...`);
        setTimeout(connect, delayMs);
    });

    socket.on('error', (err) => {
        logger.warn(`PC Companion socket error: ${err.message}`);
    });
}

async function gracefulExit() {
    if (shuttingDown) return;
    shuttingDown = true;
    if (telemetryTimer) clearInterval(telemetryTimer);
    try { ws?.close(); } catch (e) {}
    await localControl?.close().catch(() => {});
    process.exit(0);
}

process.on('SIGINT', gracefulExit);
process.on('SIGTERM', gracefulExit);

async function main() {
    try {
        localControl = await startLocalControl({
            pipeName: PIPE_NAMES.BRIDGE,
            role: 'bridge',
            getStatus: () => ({
                mode: bridgeState,
                connected: bridgeState === 'connected',
                targetHost: safeHostFromUrl(bridgeUrl)
            }),
            onStop: () => gracefulExit()
        });
    } catch (err) {
        if (err.code === 'ZENBOT_ALREADY_RUNNING') {
            logger.error(`PC Companion Bridge Error: ${err.message}`);
            process.exit(1);
        }
        logger.warn(`PC Companion local control unavailable: ${err.message}`);
    }
    connect();
}

main();
