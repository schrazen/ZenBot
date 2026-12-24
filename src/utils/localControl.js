const net = require('net');
const fs = require('fs');
const path = require('path');

const IS_WINDOWS = process.platform === 'win32';

const PIPE_NAMES = IS_WINDOWS
    ? {
        BOT: '\\\\.\\pipe\\zenbot-control',
        BRIDGE: '\\\\.\\pipe\\zenbot-bridge'
    }
    : {
        BOT: '/tmp/zenbot-control.sock',
        BRIDGE: '/tmp/zenbot-bridge.sock'
    };

/**
 * Send a single line-delimited JSON command to a local control pipe.
 * Returns the parsed response object or null on error/timeout.
 */
function queryLocalControl(pipeName, cmd, timeoutMs = 800) {
    return new Promise((resolve) => {
        let done = false;
        let timer = null;
        let socket = null;
        let buffer = '';

        const finish = (value) => {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            try {
                if (socket) socket.destroy();
            } catch (e) {}
            resolve(value);
        };

        try {
            socket = net.connect(pipeName);
        } catch (e) {
            return resolve(null);
        }

        timer = setTimeout(() => finish(null), timeoutMs);
        socket.setEncoding('utf8');

        socket.on('connect', () => {
            try {
                socket.write(JSON.stringify({ cmd }) + '\n');
            } catch (e) {
                finish(null);
            }
        });

        socket.on('data', (chunk) => {
            buffer += chunk;
            const idx = buffer.indexOf('\n');
            if (idx === -1) return;
            const line = buffer.slice(0, idx).trim();
            if (!line) return;
            try {
                finish(JSON.parse(line));
            } catch (e) {
                finish(null);
            }
        });

        socket.on('error', () => finish(null));
        socket.on('close', () => {
            if (!done) finish(null);
        });
    });
}

function unlinkSocketFile(pipeName) {
    if (IS_WINDOWS) return;
    try {
        fs.unlinkSync(pipeName);
    } catch (e) {}
}

/**
 * Start a named-pipe (Windows) / unix-socket (POSIX) JSON control server.
 */
function startLocalControl(options = {}) {
    const {
        pipeName,
        role = 'bot',
        getStatus,
        onStop,
        onWake
    } = options;

    if (!pipeName) {
        return Promise.reject(new Error('pipeName is required'));
    }

    return new Promise((resolve, reject) => {
        let settled = false;
        const sockets = new Set();

        const writeJson = (socket, obj) => {
            if (!socket || socket.destroyed) return;
            try {
                socket.write(JSON.stringify(obj) + '\n');
            } catch (e) {}
        };

        const handleCommand = async (socket, cmd) => {
            if (cmd === 'ping') {
                writeJson(socket, { ok: true, pid: process.pid, role });
                return;
            }

            if (cmd === 'status') {
                let extra = {};
                if (typeof getStatus === 'function') {
                    try {
                        extra = (await getStatus()) || {};
                    } catch (e) {
                        extra = {};
                    }
                }
                writeJson(socket, {
                    ok: true,
                    pid: process.pid,
                    role,
                    uptimeSec: Math.floor(process.uptime()),
                    memoryMb: Math.round((process.memoryUsage().rss / 1048576) * 10) / 10,
                    repoRoot: path.resolve(__dirname, '../..'),
                    ...extra
                });
                return;
            }

            if (cmd === 'stop') {
                writeJson(socket, { ok: true, stopping: true });
                try {
                    socket.end();
                } catch (e) {}
                setImmediate(() => {
                    try {
                        if (typeof onStop === 'function') onStop();
                    } catch (e) {}
                });
                return;
            }

            if (cmd === 'wake') {
                try {
                    if (typeof onWake === 'function') await onWake();
                    writeJson(socket, { ok: true, woken: true });
                } catch (e) {
                    writeJson(socket, { ok: false, error: 'Wake failed' });
                }
                return;
            }

            writeJson(socket, { ok: false, error: 'Unknown command' });
        };

        const server = net.createServer((socket) => {
            sockets.add(socket);
            socket.on('close', () => sockets.delete(socket));
            socket.on('error', () => {});
            socket.setEncoding('utf8');

            let buffer = '';
            socket.on('data', (chunk) => {
                buffer += chunk;
                let idx;
                while ((idx = buffer.indexOf('\n')) !== -1) {
                    const line = buffer.slice(0, idx).trim();
                    buffer = buffer.slice(idx + 1);
                    if (!line) continue;

                    let parsed;
                    try {
                        parsed = JSON.parse(line);
                    } catch (e) {
                        writeJson(socket, { ok: false, error: 'Invalid JSON' });
                        continue;
                    }

                    const cmd = parsed && typeof parsed.cmd === 'string' ? parsed.cmd : '';
                    handleCommand(socket, cmd).catch(() => {
                        writeJson(socket, { ok: false, error: 'Command failed' });
                    });
                }
            });
        });

        let closePromise = null;
        const close = () => {
            if (closePromise) return closePromise;
            closePromise = new Promise((closeResolve) => {
                let resolved = false;
                const done = () => {
                    if (resolved) return;
                    resolved = true;
                    unlinkSocketFile(pipeName);
                    closeResolve();
                };

                for (const socket of sockets) {
                    try {
                        socket.destroy();
                    } catch (e) {}
                }
                sockets.clear();

                try {
                    server.close(() => done());
                } catch (e) {
                    done();
                }
            });
            return closePromise;
        };

        server.on('error', async (err) => {
            if (settled) return;

            if (err && err.code === 'EADDRINUSE') {
                const resp = await queryLocalControl(pipeName, 'ping', 500);
                if (resp && resp.ok !== false && (resp.pid || resp.role)) {
                    const existingErr = new Error(
                        `ZenBot is already running (pid ${resp.pid ?? 'unknown'}${resp.role ? `, role ${resp.role}` : ''})`
                    );
                    existingErr.code = 'ZENBOT_ALREADY_RUNNING';
                    existingErr.existing = resp;
                    reject(existingErr);
                    return;
                }

                if (!IS_WINDOWS) {
                    unlinkSocketFile(pipeName);
                    try {
                        server.listen(pipeName);
                    } catch (listenErr) {
                        reject(listenErr);
                    }
                    return;
                }
            }

            reject(err);
        });

        server.on('listening', () => {
            settled = true;
            resolve({ pipeName, server, close });
        });

        try {
            server.listen(pipeName);
        } catch (err) {
            reject(err);
        }
    });
}

module.exports = {
    PIPE_NAMES,
    startLocalControl,
    queryLocalControl
};
