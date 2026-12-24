process.env.TZ = 'UTC';
process.env.ZENBOT_NO_FILE_LOG = '1';

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');

const DailyStore = require('../src/core/dailyStore');
const NotifyService = require('../src/core/notifyService');
const NudgeService = require('../src/services/nudgeService');

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
// January 2026: Jan 5 is Monday
const pht = (day, hour, minute = 0) => Date.UTC(2026, 0, day, hour - 8, minute);

function makeStack(t, configOverrides = {}) {
    const store = new DailyStore(path.join(os.tmpdir(), 'zen-nudges-test'));
    assert.equal(store.isReady(), true);
    assert.equal(store.dbPath, ':memory:');
    t.after(() => store.close());

    const delivered = [];
    const discord = { fail: false, failFirst: false, attempts: 0 };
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
                    discord.attempts += 1;
                    if (discord.fail) throw new Error('Discord down');
                    if (discord.failFirst) {
                        discord.failFirst = false;
                        throw new Error('Transient error');
                    }
                    delivered.push(payload);
                    return { id: `nudge_msg_${delivered.length}` };
                }
            })
        }
    };
    const notify = new NotifyService({ config, client, dailyStore: store });
    const nudges = new NudgeService({ config, dailyStore: store, notifyService: notify });
    return { store, notify, nudges, delivered, discord, config };
}

test('commitment sends soon alert then due alert once over many ticks', async (t) => {
    const { store, nudges, delivered } = makeStack(t);
    const created = pht(5, 9, 0);
    const due = pht(5, 12, 0);
    const c = store.addCommitment({ what: 'Submit lab report', createdAt: created, dueAt: due });

    await nudges.tick(pht(5, 10, 59));
    assert.equal(delivered.length, 0);

    await nudges.tick(pht(5, 11, 5));
    assert.equal(delivered.length, 1);
    assert.equal(store.hasDelivery(`commit:soon:${c.id}:${due}`), true);
    assert.match(delivered[0].content, /Submit lab report/);
    assert.match(delivered[0].content, /<t:\d+:R>/);
    const btns = delivered[0].components[0].components.map(b => b.toJSON().custom_id);
    assert.deepEqual(btns, [
        `zen_commit_done:${c.id}`,
        `zen_commit_snooze:${c.id}:60`,
        `zen_commit_drop:${c.id}`
    ]);

    await nudges.tick(pht(5, 11, 15));
    await nudges.tick(pht(5, 11, 45));
    assert.equal(delivered.length, 1);

    await nudges.tick(pht(5, 12, 0));
    assert.equal(delivered.length, 2);
    assert.equal(store.hasDelivery(`commit:due:${c.id}:${due}`), true);

    await nudges.tick(pht(5, 12, 15));
    await nudges.tick(pht(5, 13, 0));
    assert.equal(delivered.length, 2);
});

test('commitment created within 60 min of due skips soon alert', async (t) => {
    const { store, nudges, delivered } = makeStack(t);
    const c = store.addCommitment({ what: 'Quick call', createdAt: pht(5, 11, 30), dueAt: pht(5, 12, 0) });

    await nudges.tick(pht(5, 11, 35));
    assert.equal(delivered.length, 0);

    await nudges.tick(pht(5, 12, 0));
    assert.equal(delivered.length, 1);
    assert.equal(store.hasDelivery(`commit:due:${c.id}:${pht(5, 12, 0)}`), true);
});

test('first start 5 hours overdue sends one alert; 25 hours overdue sends none', async (t) => {
    const s1 = makeStack(t);
    const due1 = pht(5, 10, 0);
    s1.store.addCommitment({ what: 'Reply to email', createdAt: pht(5, 8, 0), dueAt: due1 });
    await s1.nudges.tick(due1 + 5 * HOUR);
    await s1.nudges.tick(due1 + 5 * HOUR + 5 * MINUTE);
    assert.equal(s1.delivered.length, 1);

    const s2 = makeStack(t);
    const due2 = pht(5, 10, 0);
    s2.store.addCommitment({ what: 'Old promise', createdAt: pht(5, 8, 0), dueAt: due2 });
    await s2.nudges.tick(due2 + 25 * HOUR);
    assert.equal(s2.delivered.length, 0);
});

test('snoozed commitment alerts again once after snooze passes; done stays silent', async (t) => {
    const { store, nudges, delivered } = makeStack(t);
    const due = pht(5, 10, 0);
    const c = store.addCommitment({ what: 'Push commit', createdAt: pht(5, 8, 0), dueAt: due });
    const done = store.addCommitment({ what: 'Already done', createdAt: pht(5, 8, 0), dueAt: due });
    store.completeCommitment(done.id, pht(5, 9, 0));

    const snoozeBase = pht(5, 10, 5);
    const snoozed = store.snoozeCommitment(c.id, HOUR, snoozeBase);
    await nudges.tick(snoozeBase + 30 * MINUTE);
    assert.equal(delivered.length, 0);

    await nudges.tick(snoozed.snoozed_until);
    assert.equal(delivered.length, 1);
    assert.equal(store.hasDelivery(`commit:snooze:${c.id}:${snoozed.snoozed_until}`), true);

    await nudges.tick(snoozed.snoozed_until + 5 * MINUTE);
    assert.equal(delivered.length, 1);
});

test('tainted commitment respects quiet hours while untainted high priority sends', async (t) => {
    const { store, nudges, delivered } = makeStack(t);
    const due = pht(5, 23, 30);
    const tainted = store.addCommitment({ what: 'Tainted task', createdAt: pht(5, 10, 0), dueAt: due, tainted: 1 });
    const clean = store.addCommitment({ what: 'Clean task', createdAt: pht(5, 10, 0), dueAt: due, tainted: 0 });

    await nudges.tick(due);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].content, /Clean task/);
    assert.equal(store.hasDelivery(`commit:due:${clean.id}:${due}`), true);
    assert.equal(store.hasDelivery(`commit:due:${tainted.id}:${due}`), false);
});

test('evening dailies nudge sends once at 20:00 or 21:30, and nothing when none pending', async (t) => {
    const s1 = makeStack(t);
    s1.store.seedDefaultRoutinesIfEmpty();

    await s1.nudges.tick(pht(5, 19, 59));
    assert.equal(s1.delivered.length, 0);

    await s1.nudges.tick(pht(5, 20, 0));
    assert.equal(s1.delivered.length, 1);
    assert.equal(s1.store.hasDelivery('nudge:routines:2026-01-05'), true);
    assert.ok(s1.delivered[0].components.length <= 5);
    const firstRowIds = s1.delivered[0].components[0].components.map(b => b.toJSON().custom_id);
    assert.ok(firstRowIds.some(id => id.startsWith('zen_routine_done:')));
    assert.ok(firstRowIds.some(id => id.startsWith('zen_routine_snooze:')));

    await s1.nudges.tick(pht(5, 21, 0));
    assert.equal(s1.delivered.length, 1);

    const s2 = makeStack(t);
    s2.store.seedDefaultRoutinesIfEmpty();
    await s2.nudges.tick(pht(5, 21, 30));
    assert.equal(s2.delivered.length, 1);

    const s3 = makeStack(t);
    s3.store.seedDefaultRoutinesIfEmpty();
    for (const r of s3.store.listRoutines()) {
        s3.store.completeRoutine(r.id, pht(5, 10, 0));
    }
    await s3.nudges.tick(pht(5, 20, 0));
    assert.equal(s3.delivered.length, 0);
});

test('snoozed daily returns once after snooze passes unless evening nudge sent in same tick', async (t) => {
    const { store, nudges, delivered } = makeStack(t);
    store.seedDefaultRoutinesIfEmpty();
    for (const r of store.listRoutines()) {
        if (r.id !== 'genshin_daily') store.completeRoutine(r.id, pht(5, 10, 0));
    }
    const snoozeBase = pht(5, 12, 0);
    const snoozed = store.snoozeRoutine('genshin_daily', HOUR, snoozeBase);

    await nudges.tick(snoozed.snoozed_until);
    assert.equal(delivered.length, 1);
    assert.equal(store.hasDelivery(`nudge:routine:genshin_daily:${snoozed.snoozed_until}`), true);

    await nudges.tick(snoozed.snoozed_until + 10 * MINUTE);
    assert.equal(delivered.length, 1);
});

test('failed send is retried and does not stop other items in the same tick', async (t) => {
    const { store, nudges, delivered, discord } = makeStack(t);
    const due = pht(5, 12, 0);
    store.addCommitment({ what: 'First promise', createdAt: pht(5, 9, 0), dueAt: due });
    store.addCommitment({ what: 'Second promise', createdAt: pht(5, 9, 0), dueAt: due });

    discord.failFirst = true;
    await nudges.tick(due);
    assert.equal(delivered.length, 1, 'second item still sent even though first failed');

    await nudges.tick(due + MINUTE);
    assert.equal(delivered.length, 2, 'failed item retried on next tick');
});
