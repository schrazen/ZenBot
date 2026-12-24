const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const logger = require('../utils/logger');

const ALLOWED_BRIDGE_OPS = new Set([
    'list_directory',
    'find_files',
    'search_files',
    'read_file',
    'fetch_file_bytes'
]);

const CAPTURE_PATH = '/api/capture';
const CAPTURE_MAX_BYTES = 16 * 1024;
const CAPTURE_FIELD_LIMITS = { text: 500, sender: 120, app: 60, routineId: 80, due: 64 };
const CAPTURE_REQUIRED_FIELDS = {
    commitment: ['text'],
    unanswered: ['sender', 'text'],
    routine_done: ['routineId']
};

function sendJson(res, status, body, headers = {}) {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        // Never reuse a connection after a rejected request (its body may be unread)
        ...(status >= 400 ? { Connection: 'close' } : {}),
        ...headers
    });
    res.end(JSON.stringify(body));
}

/** Reads a request body up to maxBytes. Resolves null when the limit is exceeded. */
function readLimitedBody(req, maxBytes) {
    return new Promise((resolve, reject) => {
        if (Number(req.headers['content-length']) > maxBytes) {
            req.resume();
            resolve(null);
            return;
        }
        const chunks = [];
        let size = 0;
        const onData = (chunk) => {
            size += chunk.length;
            if (size > maxBytes) {
                req.off('data', onData);
                req.resume();
                resolve(null);
                return;
            }
            chunks.push(chunk);
        };
        req.on('data', onData);
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
        req.on('aborted', () => reject(new Error('Request aborted.')));
    });
}

/** Whitelists fields for inbox capture; unknown fields are dropped. */
function sanitizeCapture(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { error: 'Payload must be a JSON object.' };
    }
    const { type } = payload;
    if (typeof type !== 'string' || !Object.hasOwn(CAPTURE_REQUIRED_FIELDS, type)) {
        return { error: `"type" must be one of: ${Object.keys(CAPTURE_REQUIRED_FIELDS).join(', ')}.` };
    }

    const value = { type };
    for (const [field, maxLength] of Object.entries(CAPTURE_FIELD_LIMITS)) {
        const input = payload[field];
        if (input === undefined || input === null) continue;
        if (typeof input !== 'string') return { error: `"${field}" must be a string.` };
        const trimmed = input.trim();
        if (trimmed.length > maxLength) return { error: `"${field}" exceeds ${maxLength} characters.` };
        if (trimmed) value[field] = trimmed;
    }

    const missing = CAPTURE_REQUIRED_FIELDS[type].find((field) => !value[field]);
    if (missing) return { error: `"${missing}" is required for type "${type}".` };
    return { value };
}

class PcBridgeServer {
    constructor({ config, ownerAvailability = null, onCapture = null, getHealthMeta = null } = {}) {
        this.config = config;
        this.ownerAvailability = ownerAvailability;
        this.onCapture = onCapture;
        this.getHealthMeta = typeof getHealthMeta === 'function' ? getHealthMeta : null;
        this.httpServer = null;
        this.wss = null;
        this.activeClient = null;
        this.connectedMeta = null;
        this.pendingRequests = new Map();
        this.port = null;
    }

    isEnabled() {
        return Boolean(
            this.config?.deployment?.bridgeEnabled &&
            this.config?.deployment?.bridgeSecret &&
            this.config.deployment.bridgeSecret.length >= 24
        );
    }

    isConnected() {
        return Boolean(this.activeClient && this.activeClient.readyState === 1);
    }

    getStatus() {
        return {
            enabled: this.isEnabled(),
            connected: this.isConnected(),
            deviceName: this.connectedMeta?.deviceName || null,
            connectedAt: this.connectedMeta?.connectedAt || null,
            lastSeenAt: this.connectedMeta?.lastSeenAt || null
        };
    }

    start({ host = null, port = null } = {}) {
        const listenPort = port !== null && port !== undefined
            ? Number(port)
            : Number(this.config?.deployment?.healthPort || 0);
        const listenHost = host || this.config?.deployment?.healthHost || '127.0.0.1';

        if (!listenPort && listenPort !== 0) {
            return Promise.resolve(null);
        }
        // When port is explicitly omitted and configured as 0 (local default without health server), do not bind
        if (port === null && listenPort === 0) {
            return Promise.resolve(null);
        }

        if (this.httpServer) {
            return Promise.resolve({ server: this.httpServer, port: this.port });
        }

        const bridgePath = this.config?.deployment?.bridgePath || '/bridge';

        this.httpServer = http.createServer((req, res) => {
            if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
                const payload = {
                    status: 'ok',
                    mode: this.config?.runtime?.maintenanceMode
                        ? 'maintenance'
                        : (this.config?.runtime?.standbyMode ? 'standby' : 'online'),
                    deployment: this.config?.deployment?.mode || 'local',
                    bridgeEnabled: this.isEnabled(),
                    bridgeConnected: this.isConnected(),
                    uptimeSec: Math.floor(process.uptime()),
                    discordReady: false
                };
                try {
                    Object.assign(payload, this.getHealthMeta?.() || {});
                } catch (err) {
                    logger.warn(`PcBridgeServer: Health metadata failed: ${err.message}`);
                }
                res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify(payload));
                return;
            }
            if (req.method === 'POST' && (req.url || '').split('?')[0] === CAPTURE_PATH) {
                this._handleCapture(req, res).catch((err) => {
                    logger.warn(`PcBridgeServer: Capture request failed: ${err.message}`);
                    sendJson(res, 500, { ok: false, error: 'Capture failed.' });
                });
                return;
            }
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Not Found' }));
        });

        this.wss = new WebSocketServer({ noServer: true, maxPayload: 36 * 1024 * 1024 });

        this.httpServer.on('upgrade', (request, socket, head) => {
            const urlPath = (request.url || '').split('?')[0];
            if (urlPath !== bridgePath || !this.isEnabled()) {
                socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
                socket.destroy();
                return;
            }

            this.wss.handleUpgrade(request, socket, head, (ws) => {
                this._handleConnection(ws);
            });
        });

        return new Promise((resolve, reject) => {
            this.httpServer.once('error', (err) => {
                logger.error(`PcBridgeServer listen error: ${err.message}`);
                reject(err);
            });
            this.httpServer.listen(listenPort, listenHost, () => {
                const addr = this.httpServer.address();
                this.port = typeof addr === 'object' && addr ? addr.port : listenPort;
                logger.info(`Health endpoint listening on http://${listenHost}:${this.port}/health (PC Bridge ${this.isEnabled() ? `armed at ${bridgePath}` : 'disabled'})`);
                resolve({ server: this.httpServer, port: this.port });
            });
        });
    }

    /** Returns the device name for a valid Bearer token, otherwise null. */
    _authenticateCapture(header) {
        const match = /^Bearer +(\S+) *$/i.exec(header || '');
        if (!match) return null;

        // Compare fixed-length digests so token length does not leak through timing
        const digest = (token) => crypto.createHash('sha256').update(token, 'utf8').digest();
        const provided = digest(match[1]);
        let device = null;
        for (const entry of this.config?.capture?.tokens || []) {
            if (typeof entry?.token !== 'string' || !entry.token) continue;
            if (crypto.timingSafeEqual(provided, digest(entry.token))) {
                device = entry.device || 'default';
            }
        }
        return device;
    }

    /** Inbox-only ingestion: never executes tools or touches files. */
    async _handleCapture(req, res) {
        const device = this._authenticateCapture(req.headers.authorization);
        if (!device) {
            sendJson(res, 401, { ok: false, error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
            return;
        }

        const body = await readLimitedBody(req, CAPTURE_MAX_BYTES);
        if (body === null) {
            sendJson(res, 413, { ok: false, error: 'Payload too large.' });
            return;
        }

        let payload;
        try {
            payload = JSON.parse(body);
        } catch (e) {
            sendJson(res, 400, { ok: false, error: 'Invalid JSON.' });
            return;
        }

        const { value, error } = sanitizeCapture(payload);
        if (error) {
            sendJson(res, 400, { ok: false, error });
            return;
        }

        if (typeof this.onCapture !== 'function') {
            sendJson(res, 503, { ok: false, error: 'Capture is not configured.' });
            return;
        }

        const result = await this.onCapture(device, value);
        sendJson(res, 200, { ok: true, id: result?.id ?? crypto.randomUUID(), device });
    }

    _handleConnection(ws) {
        const nonce = crypto.randomBytes(32).toString('hex');
        let authenticated = false;

        const authTimeout = setTimeout(() => {
            if (!authenticated) {
                try { ws.close(4001, 'Auth timeout'); } catch (e) {}
            }
        }, 5000);
        if (typeof authTimeout.unref === 'function') authTimeout.unref();

        ws.send(JSON.stringify({ type: 'auth_challenge', nonce, ts: Date.now() }));

        ws.on('message', (raw) => {
            let msg;
            try {
                msg = JSON.parse(raw.toString('utf8'));
            } catch (e) {
                return;
            }

            if (!msg || typeof msg !== 'object') return;

            if (!authenticated) {
                if (msg.type !== 'auth_response') {
                    try { ws.close(4003, 'Expected auth_response'); } catch (e) {}
                    return;
                }
                const ts = Number(msg.ts);
                if (!ts || Math.abs(Date.now() - ts) > 30000 || !msg.hmac) {
                    try { ws.close(4003, 'Invalid timestamp or missing HMAC'); } catch (e) {}
                    return;
                }

                const expectedHex = crypto
                    .createHmac('sha256', this.config.deployment.bridgeSecret)
                    .update(`${nonce}:${ts}`)
                    .digest('hex');

                const providedBuf = Buffer.from(String(msg.hmac), 'utf8');
                const expectedBuf = Buffer.from(expectedHex, 'utf8');

                if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
                    logger.warn('PcBridgeServer: Rejected bridge connection with invalid HMAC signature.');
                    try { ws.close(4003, 'Authentication failed'); } catch (e) {}
                    return;
                }

                const { clientNonce } = msg;
                if (typeof clientNonce !== 'string' || clientNonce.length < 16 || clientNonce.length > 256) {
                    try { ws.close(4003, 'Missing or invalid clientNonce'); } catch (e) {}
                    return;
                }

                authenticated = true;
                clearTimeout(authTimeout);

                // Replace any previous stale companion connection cleanly
                if (this.activeClient && this.activeClient !== ws) {
                    try { this.activeClient.close(4000, 'Replaced by newer companion session'); } catch (e) {}
                }

                this.activeClient = ws;
                this.connectedMeta = {
                    deviceName: String(msg.deviceName || 'Lance-PC').slice(0, 64),
                    connectedAt: Date.now(),
                    lastSeenAt: Date.now()
                };

                const serverHmac = crypto
                    .createHmac('sha256', this.config.deployment.bridgeSecret)
                    .update(`${clientNonce}:${nonce}:${ts}`)
                    .digest('hex');
                ws.send(JSON.stringify({ type: 'auth_ok', serverHmac, ts }));
                logger.success(`PcBridgeServer: PC Companion "${this.connectedMeta.deviceName}" authenticated and connected.`);
                return;
            }

            if (this.connectedMeta) {
                this.connectedMeta.lastSeenAt = Date.now();
            }

            if (msg.type === 'telemetry' && typeof msg.idleMs === 'number') {
                this.ownerAvailability?.updateRemoteHardwareIdle?.(msg.idleMs);
                return;
            }

            if (msg.type === 'rpc_response' && msg.reqId && this.pendingRequests.has(msg.reqId)) {
                const pending = this.pendingRequests.get(msg.reqId);
                this.pendingRequests.delete(msg.reqId);
                clearTimeout(pending.timer);
                if (msg.error) {
                    pending.reject(new Error(String(msg.error)));
                } else {
                    pending.resolve(msg.result);
                }
            }
        });

        ws.on('close', () => {
            clearTimeout(authTimeout);
            if (this.activeClient === ws) {
                logger.info(`PcBridgeServer: PC Companion "${this.connectedMeta?.deviceName || 'PC'}" disconnected.`);
                this.activeClient = null;
                this.connectedMeta = null;
                for (const [reqId, pending] of this.pendingRequests.entries()) {
                    clearTimeout(pending.timer);
                    pending.reject(new Error('PC Companion disconnected during request.'));
                    this.pendingRequests.delete(reqId);
                }
            }
        });

        ws.on('error', () => {});
    }

    async callRemote(op, args = {}, auth = {}, timeoutMs = 20000) {
        if (!ALLOWED_BRIDGE_OPS.has(op)) {
            throw new Error(`PC Bridge policy blocked disallowed operation "${op}".`);
        }
        if (!this.isConnected()) {
            throw new Error('PC Companion is not currently connected.');
        }

        const reqId = `br_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                if (this.pendingRequests.has(reqId)) {
                    this.pendingRequests.delete(reqId);
                    reject(new Error(`PC Companion request "${op}" timed out after ${Math.round(timeoutMs / 1000)}s.`));
                }
            }, timeoutMs);
            if (typeof timer.unref === 'function') timer.unref();

            this.pendingRequests.set(reqId, { resolve, reject, timer });

            try {
                this.activeClient.send(JSON.stringify({
                    type: 'rpc_request',
                    reqId,
                    op,
                    args,
                    auth: {
                        userId: auth.userId || null,
                        username: auth.username || null,
                        isDM: Boolean(auth.isDM)
                    }
                }));
            } catch (err) {
                clearTimeout(timer);
                this.pendingRequests.delete(reqId);
                reject(err);
            }
        });
    }

    async stop() {
        for (const [reqId, pending] of this.pendingRequests.entries()) {
            clearTimeout(pending.timer);
            pending.reject(new Error('PcBridgeServer shutting down.'));
            this.pendingRequests.delete(reqId);
        }
        if (this.activeClient) {
            try { this.activeClient.close(1001, 'Server shutting down'); } catch (e) {}
            this.activeClient = null;
        }
        if (this.wss) {
            try { this.wss.close(); } catch (e) {}
            this.wss = null;
        }
        if (this.httpServer) {
            await new Promise((resolve) => {
                try {
                    this.httpServer.close(() => resolve());
                } catch (e) {
                    resolve();
                }
            });
            this.httpServer = null;
        }
    }
}

module.exports = {
    PcBridgeServer,
    ALLOWED_BRIDGE_OPS
};
