const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { startLocalControl, queryLocalControl } = require('../src/utils/localControl');

function makePipeName(label = 'test') {
    const suffix = `${label}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    return process.platform === 'win32'
        ? `\\\\.\\pipe\\zenbot-${suffix}`
        : `/tmp/zenbot-${suffix}.sock`;
}

test('local control pipe supports ping, status, wake, stop and duplicate detection', async (t) => {
    const pipeName = makePipeName('main');
    let control = null;

    try {
        let stopCalled = false;
        let wakeCalls = 0;

        control = await startLocalControl({
            pipeName,
            role: 'test-role',
            getStatus: () => ({ mode: 'online', extraField: 42 }),
            onStop: () => { stopCalled = true; },
            onWake: async () => { wakeCalls++; }
        });

        const ping = await queryLocalControl(pipeName, 'ping');
        assert.equal(ping.ok, true);
        assert.equal(ping.pid, process.pid);
        assert.equal(ping.role, 'test-role');

        const status = await queryLocalControl(pipeName, 'status');
        assert.equal(status.ok, true);
        assert.equal(status.pid, process.pid);
        assert.equal(status.role, 'test-role');
        assert.equal(typeof status.uptimeSec, 'number');
        assert.equal(typeof status.memoryMb, 'number');
        assert.equal(status.repoRoot, path.resolve(__dirname, '..'));
        assert.equal(status.mode, 'online');
        assert.equal(status.extraField, 42);

        const wake = await queryLocalControl(pipeName, 'wake');
        assert.deepEqual(wake, { ok: true, woken: true });
        assert.equal(wakeCalls, 1);

        const unknown = await queryLocalControl(pipeName, 'bogus');
        assert.deepEqual(unknown, { ok: false, error: 'Unknown command' });

        await assert.rejects(
            () => startLocalControl({ pipeName, role: 'second-instance' }),
            (err) => {
                assert.equal(err.code, 'ZENBOT_ALREADY_RUNNING');
                assert.equal(err.existing.pid, process.pid);
                assert.equal(err.existing.role, 'test-role');
                return true;
            }
        );

        const stop = await queryLocalControl(pipeName, 'stop');
        assert.deepEqual(stop, { ok: true, stopping: true });

        const started = Date.now();
        while (!stopCalled && Date.now() - started < 1000) {
            await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(stopCalled, true);

        await control.close();
        await control.close();
        control = null;
    } finally {
        if (control) await control.close();
    }
});
