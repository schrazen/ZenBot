process.env.TZ = 'UTC';
process.env.ZENBOT_NO_FILE_LOG = '1';

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ReminderService = require('../src/services/reminderService');

// January 2028: 3 = Mon, 4 = Tue, 5 = Wed, 6 = Thu, 7 = Fri, 8 = Sat, 9 = Sun, 10 = Mon
const pht2028 = (day, hour, minute = 0) => Date.UTC(2028, 0, day, hour - 8, minute);

function makeService(t, { failSend = false, configOverrides = {} } = {}) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-rem-test-'));
    t.after(() => {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
    });

    const delivered = [];
    const state = { fail: failSend, attempts: 0 };
    const config = {
        ownerTimezone: 'Asia/Manila',
        quietHours: '23:00-07:00',
        runtime: {},
        ...configOverrides
    };
    const client = {
        users: {
            fetch: async () => ({
                send: async (payload) => {
                    state.attempts += 1;
                    if (state.fail) throw new Error('Discord temporarily down');
                    delivered.push(payload);
                    return { id: `rem_msg_${delivered.length}` };
                }
            })
        },
        channels: {
            fetch: async () => {
                throw new Error('No fallback channel');
            }
        }
    };

    const service = new ReminderService({
        config,
        storagePath: path.join(tmpDir, 'reminders.json')
    });
    service.client = client;

    return { service, delivered, state, config };
}

test('parseNaturalTime interprets clock times in Asia/Manila and supports half an hour', (t) => {
    const { service } = makeService(t);
    const now = pht2028(3, 7, 0);

    const at9 = service.parseNaturalTime('at 9am', now);
    assert.ok(at9);
    assert.equal(at9.timestamp, pht2028(3, 9, 0));

    const half1 = service.parseNaturalTime('half an hour', now);
    const half2 = service.parseNaturalTime('in half an hour', now);
    assert.equal(half1.timestamp, now + 30 * 60 * 1000);
    assert.equal(half2.timestamp, now + 30 * 60 * 1000);
});

test('parseNaturalTime supports all repeat phrases and rejects repeats without time', (t) => {
    const { service } = makeService(t);
    const now = pht2028(3, 7, 0); // Mon Jan 3, 2028 07:00 Manila

    const cases = [
        ['every day at 8am', [0, 1, 2, 3, 4, 5, 6], '08:00'],
        ['daily at 8am', [0, 1, 2, 3, 4, 5, 6], '08:00'],
        ['everyday 8am', [0, 1, 2, 3, 4, 5, 6], '08:00'],
        ['every weekday at 7:30am', [1, 2, 3, 4, 5], '07:30'],
        ['every weekend at 10am', [0, 6], '10:00'],
        ['every monday at 9am', [1], '09:00'],
        ['every mon, wed and fri at 6pm', [1, 3, 5], '18:00']
    ];

    for (const [phrase, days, time] of cases) {
        const parsed = service.parseNaturalTime(phrase, now);
        assert.ok(parsed, `expected "${phrase}" to parse`);
        assert.deepEqual(parsed.repeat, { days, time }, `repeat mismatch for "${phrase}"`);
        assert.ok(parsed.timestamp > now, `timestamp must be after now for "${phrase}"`);
    }

    assert.equal(service.parseNaturalTime('every day', now), null);
    assert.equal(service.parseNaturalTime('every monday', now), null);
});

test('parseNaturalInput passes repeat through for both orderings and describeRepeat formats text', (t) => {
    const { service } = makeService(t);
    const now = pht2028(3, 7, 0);

    const a = service.parseNaturalInput('every weekday at 7:30am to stretch', now);
    assert.ok(a);
    assert.equal(a.task, 'stretch');
    assert.deepEqual(a.repeat, { days: [1, 2, 3, 4, 5], time: '07:30' });

    const b = service.parseNaturalInput('stretch every weekday at 7:30am', now);
    assert.ok(b);
    assert.equal(b.task, 'stretch');
    assert.deepEqual(b.repeat, { days: [1, 2, 3, 4, 5], time: '07:30' });

    const desc = service.describeRepeat({ days: [1, 2, 3, 4, 5], time: '07:30' });
    assert.match(desc, /every weekday at 7:30\s*AM/i);
});

test('nextOccurrence advances Friday weekday reminder to Monday', (t) => {
    const { service } = makeService(t);
    const fri730 = pht2028(7, 7, 30); // Fri Jan 7 07:30 Manila
    const next = service.nextOccurrence({ days: [1, 2, 3, 4, 5], time: '07:30' }, fri730);
    assert.equal(next, pht2028(10, 7, 30)); // Mon Jan 10 07:30 Manila
});

test('three missed days send one alert with late notice and stop button, then advance', async (t) => {
    const { service, delivered } = makeService(t);
    const mon8 = pht2028(3, 8, 0);
    const thu9 = pht2028(6, 9, 0);

    const rem = service.addReminder({
        userId: 'owner',
        channelId: 'dm',
        isDM: true,
        task: 'Take vitamins',
        dueAt: mon8,
        dueTimeStr: '8:00 AM',
        repeat: { days: [0, 1, 2, 3, 4, 5, 6], time: '08:00' }
    });

    await service.tick(thu9);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].content, /\*\(This was due <t:\d+:R>\.\)\*/);

    const buttons = delivered[0].components[0].components.map(b => b.toJSON());
    assert.equal(buttons.length, 4);
    assert.equal(buttons[3].custom_id, `zen_rem_stop:${rem.id}`);
    assert.match(buttons[3].label, /Stop repeating/i);

    assert.equal(rem.completed, false);
    assert.equal(rem.dueAt, pht2028(7, 8, 0)); // Fri Jan 7 08:00 Manila

    // Second tick at same time must not re-fire
    await service.tick(thu9 + 60_000);
    assert.equal(delivered.length, 1);
});

test('snooze then fire preserves rule and returns to normal time', async (t) => {
    const mon8 = pht2028(3, 8, 0);
    t.mock.timers.enable({ apis: ['Date'], now: mon8 - 10 * 60_000 });
    t.after(() => t.mock.timers.reset());

    const { service, delivered } = makeService(t);
    const rem = service.addReminder({
        userId: 'owner',
        channelId: 'dm',
        isDM: true,
        task: 'Daily standup',
        dueAt: mon8,
        dueTimeStr: '8:00 AM',
        repeat: { days: [0, 1, 2, 3, 4, 5, 6], time: '08:00' }
    });

    const snoozed = service.snoozeReminder(rem.id, 30, 'owner');
    assert.equal(snoozed.success, true);
    assert.deepEqual(rem.repeat, { days: [0, 1, 2, 3, 4, 5, 6], time: '08:00' });

    const fireAt = rem.dueAt + 1000;
    await service.tick(fireAt);
    assert.equal(delivered.length, 1);
    assert.equal(rem.completed, false);
    assert.equal(rem.dueAt, pht2028(4, 8, 0)); // Tue Jan 4 08:00 Manila
});

test('failed delivery sets retryAt and waits 5 minutes before retrying', async (t) => {
    const { service, delivered, state } = makeService(t, { failSend: true });
    const due = pht2028(3, 9, 0);

    service.addReminder({
        userId: 'owner',
        channelId: 'dm',
        isDM: true,
        task: 'Ping test',
        dueAt: due,
        dueTimeStr: '9:00 AM'
    });

    await service.tick(due);
    assert.equal(state.attempts, 1);
    assert.equal(delivered.length, 0);

    state.fail = false;
    await service.tick(due + 60_000);
    assert.equal(state.attempts, 1, 'should skip until 5m retryAt');

    await service.tick(due + 5 * 60_000);
    assert.equal(state.attempts, 2);
    assert.equal(delivered.length, 1);
});

test('reminders ignore quiet hours but respect standby mode', async (t) => {
    const { service, delivered, config } = makeService(t);
    const t2330 = pht2028(3, 23, 30);

    service.addReminder({
        userId: 'owner',
        channelId: 'dm',
        isDM: true,
        task: 'Late reminder',
        dueAt: t2330,
        dueTimeStr: '11:30 PM'
    });

    config.runtime.standbyMode = true;
    await service.tick(t2330);
    assert.equal(delivered.length, 0);

    config.runtime.standbyMode = false;
    await service.tick(t2330 + 1000);
    assert.equal(delivered.length, 1);
});

test('completeReminder advances repeating reminders and completes one-time reminders', (t) => {
    const mon8 = pht2028(3, 8, 0);
    t.mock.timers.enable({ apis: ['Date'], now: mon8 - 60_000 });
    t.after(() => t.mock.timers.reset());

    const { service } = makeService(t);
    const rep = service.addReminder({
        userId: 'owner',
        channelId: 'dm',
        isDM: true,
        task: 'Stretch',
        dueAt: mon8,
        dueTimeStr: '8:00 AM',
        repeat: { days: [0, 1, 2, 3, 4, 5, 6], time: '08:00' }
    });
    const one = service.addReminder({
        userId: 'owner',
        channelId: 'dm',
        isDM: true,
        task: 'Pay bill',
        dueAt: mon8,
        dueTimeStr: '8:00 AM',
        repeat: null
    });

    const repRes = service.completeReminder(rep.id, 'owner');
    assert.equal(repRes.success, true);
    assert.equal(repRes.repeating, true);
    assert.equal(rep.completed, false);
    assert.equal(rep.dueAt, pht2028(4, 8, 0));

    const oneRes = service.completeReminder(one.id, 'owner');
    assert.equal(oneRes.success, true);
    assert.equal(one.completed, true);

    const delRes = service.deleteReminder(rep.id, 'owner');
    assert.equal(delRes.success, true);
    assert.equal(service.listReminders('owner').length, 0);
});
