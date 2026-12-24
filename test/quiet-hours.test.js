process.env.TZ = 'UTC';
process.env.ZENBOT_NO_FILE_LOG = '1';

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DailyStore = require('../src/core/dailyStore');
const NotifyService = require('../src/core/notifyService');

const pht = (day, hour, minute = 0) => Date.UTC(2026, 0, day, hour - 8, minute);

function makeStack(t, configOverrides = {}) {
    const store = new DailyStore(path.join(os.tmpdir(), 'zen-quiet-test'));
    assert.equal(store.isReady(), true);
    assert.equal(store.dbPath, ':memory:');
    t.after(() => store.close());

    const delivered = [];
    const config = {
        ownerTimezone: 'Asia/Manila',
        quietHours: '23:00-07:00',
        routineNudgeTime: '20:00',
        security: { ownerId: 'owner' },
        runtime: {},
        ...configOverrides
    };
    const client = {
        users: {
            fetch: async () => ({
                send: async (payload) => {
                    delivered.push(payload);
                    return { id: `msg_${delivered.length}` };
                }
            })
        }
    };
    const notify = new NotifyService({ config, client, dailyStore: store });
    return { store, notify, delivered, config };
}

test('normal priority is held during quiet hours with no delivery row, then sends at 07:00', async (t) => {
    const { store, notify, delivered } = makeStack(t);
    const t2330 = pht(5, 23, 30);
    const t0700 = pht(6, 7, 0);

    assert.equal(notify.getHoldReason('normal', t2330), 'quiet_hours');
    const held = await notify.notifyOwner({
        dedupeKey: 'k1',
        category: 'routine_nudge',
        content: 'hello',
        priority: 'normal',
        nowMs: t2330
    });
    assert.equal(held.sent, false);
    assert.equal(held.reason, 'quiet_hours');
    assert.equal(delivered.length, 0);
    assert.equal(store.hasDelivery('k1'), false);

    assert.equal(notify.getHoldReason('normal', t0700), null);
    const sent = await notify.notifyOwner({
        dedupeKey: 'k1',
        category: 'routine_nudge',
        content: 'hello',
        priority: 'normal',
        nowMs: t0700
    });
    assert.equal(sent.sent, true);
    assert.equal(delivered.length, 1);
    assert.equal(store.hasDelivery('k1'), true);
});

test('high priority ignores quiet hours but respects standby and maintenance', async (t) => {
    const { notify, delivered, config } = makeStack(t);
    const t2330 = pht(5, 23, 30);

    assert.equal(notify.getHoldReason('high', t2330), null);
    const sent = await notify.notifyOwner({
        dedupeKey: 'h1',
        category: 'commitment',
        content: 'due now',
        priority: 'high',
        nowMs: t2330
    });
    assert.equal(sent.sent, true);
    assert.equal(delivered.length, 1);

    config.runtime.standbyMode = true;
    assert.equal(notify.getHoldReason('high', t2330), 'standby');
    const standbyHeld = await notify.notifyOwner({
        dedupeKey: 'h2',
        category: 'commitment',
        content: 'standby test',
        priority: 'high',
        nowMs: t2330
    });
    assert.equal(standbyHeld.sent, false);
    assert.equal(standbyHeld.reason, 'standby');

    config.runtime.standbyMode = false;
    config.runtime.maintenanceMode = true;
    assert.equal(notify.getHoldReason('high', t2330), 'maintenance');
});

test('critical priority sends even during standby and quiet hours', async (t) => {
    const { notify, delivered, config } = makeStack(t);
    config.runtime.standbyMode = true;
    const t2330 = pht(5, 23, 30);

    assert.equal(notify.getHoldReason('critical', t2330), null);
    const res = await notify.notifyOwner({
        dedupeKey: 'c1',
        category: 'alert',
        content: 'critical',
        priority: 'critical',
        nowMs: t2330
    });
    assert.equal(res.sent, true);
    assert.equal(delivered.length, 1);
});

test('quietHours "off" or missing never holds', async (t) => {
    const t2330 = pht(5, 23, 30);
    const offStack = makeStack(t, { quietHours: 'off' });
    assert.equal(offStack.notify.getHoldReason('normal', t2330), null);

    const missingStack = makeStack(t, { quietHours: undefined });
    assert.equal(missingStack.notify.getHoldReason('normal', t2330), null);
});

test('src/config.js defines OWNER_QUIET_HOURS and OWNER_ROUTINE_NUDGE_TIME defaults', () => {
    const configSrc = fs.readFileSync(path.resolve(__dirname, '../src/config.js'), 'utf8');
    assert.match(configSrc, /quietHours:\s*process\.env\.OWNER_QUIET_HOURS\s*\|\|\s*'23:00-07:00'/);
    assert.match(configSrc, /routineNudgeTime:\s*process\.env\.OWNER_ROUTINE_NUDGE_TIME\s*\|\|\s*'20:00'/);
});
