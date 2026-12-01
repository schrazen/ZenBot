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

class PcBridgeServer {
    constructor({ config, ownerAvailability = null } = {}) {
        this.config = config;
        this.ownerAvailability = ownerAvailability;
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
                    uptimeSec: Math.floor(process.uptime())
                };
                res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify(payload));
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

                ws.send(JSON.stringify({ type: 'auth_ok', serverTs: Date.now() }));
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
