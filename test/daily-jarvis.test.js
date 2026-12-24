'use strict';

/**
 * Daily JARVIS tests: routines, unanswered VIP nudges and notification dedupe.
 * DailyStore uses :memory: SQLite for temp paths; nothing touches data/ or Discord.
 */

process.env.ZENBOT_NO_FILE_LOG = '1';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');

const DailyStore = require('../src/core/dailyStore');
const NotifyService = require('../src/core/notifyService');
const UnansweredService = require('../src/services/unansweredService');

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

/** Epoch ms for a January 2026 wall-clock time in Asia/Manila (UTC+8). Jan 5 is a Monday. */
const pht = (day, hour, minute = 0) => Date.UTC(2026, 0, day, hour - 8, minute);

function makeStore(t) {
    const store = new DailyStore(path.join(os.tmpdir(), 'zen-daily-test'));
    assert.equal(store.isReady(), true);
    assert.equal(store.dbPath, ':memory:');
    t.after(() => store.close());
    return store;
}

const pendingIds = (store, now) => store.getPendingRoutinesForNow(now).map(r => r.id);

/** Store, real NotifyService and UnansweredService with a fake Discord client. */
function makeStack(t) {
    const store = makeStore(t);
    const delivered = [];
    const discord = { fail: false };
    const config = { security: { ownerId: 'owner' }, runtime: {} };
    const client = {
        users: {
            fetch: async () => ({
                send: async (payload) => {
                    if (discord.fail) throw new Error('Discord unavailable');
                    delivered.push(payload);
                    return { id: `discord_msg_${delivered.length}` };
                }
            })
        }
    };
    const notify = new NotifyService({ config, client, dailyStore: store });
    const unanswered = new UnansweredService({ config, dailyStore: store, notifyService: notify, client });
    return { store, notify, unanswered, delivered, discord, config };
}

const rows = store => store.db.prepare('SELECT * FROM unanswered_messages ORDER BY received_at').all();

// -------------------------------------------------------------------- Routines

test('DailyStore: seeds the starter routines once', (t) => {
    const store = makeStore(t);
    assert.equal(store.seedDefaultRoutinesIfEmpty(), 4);
    assert.equal(store.seedDefaultRoutinesIfEmpty(), 0);
    assert.deepEqual(
        store.listRoutines().map(r => r.id).sort(),
        ['genshin_daily', 'mcoc_daily', 'ojt_daily', 'silver_palace_daily']
    );
});

test('DailyStore: Genshin resets at 4 AM PHT and streaks count once per cycle', (t) => {
    const store = makeStore(t);
    store.seedDefaultRoutinesIfEmpty();
    const complete = now => store.completeRoutine('genshin_daily', now);

    let routine = complete(pht(6, 3, 59));
    assert.equal(routine.last_completed_cycle, '2026-01-05');
    assert.equal(routine.streak, 1);
    assert.ok(!pendingIds(store, pht(6, 3, 59)).includes('genshin_daily'));
    assert.ok(pendingIds(store, pht(6, 4, 0)).includes('genshin_daily'));

    routine = complete(pht(6, 4, 0));
    assert.equal(routine.last_completed_cycle, '2026-01-06');
    assert.equal(routine.streak, 2);

    assert.equal(complete(pht(6, 23, 0)).streak, 2);
    assert.equal(complete(pht(7, 3, 0)).streak, 2, 'still the Jan 6 cycle');
    assert.equal(complete(pht(7, 5, 0)).streak, 3);
    assert.equal(complete(pht(9, 5, 0)).streak, 1, 'a missed day resets the streak');
});

test('DailyStore: OJT runs Monday to Friday and the streak spans the weekend', (t) => {
    const store = makeStore(t);
    store.seedDefaultRoutinesIfEmpty();

    assert.ok(pendingIds(store, pht(9, 12)).includes('ojt_daily'), 'Friday');
    assert.ok(!pendingIds(store, pht(10, 12)).includes('ojt_daily'), 'Saturday');
    assert.ok(!pendingIds(store, pht(11, 12)).includes('ojt_daily'), 'Sunday');
    assert.ok(pendingIds(store, pht(12, 0, 0)).includes('ojt_daily'), 'Monday midnight');

    assert.equal(store.completeRoutine('ojt_daily', pht(9, 17)).streak, 1);
    assert.equal(store.completeRoutine('ojt_daily', pht(12, 17)).streak, 2);
});

// ------------------------------------------------------------------ Unanswered

test('Unanswered: owner posting in the channel marks a VIP message replied', async (t) => {
    const { store, unanswered } = makeStack(t);
    store.upsertVipContact({ name: 'boss', source: 'discord', discordUserId: 'vip1' });
    const message = (authorId, id) => ({
        id,
        content: 'are you there?',
        author: { id: authorId, username: authorId === 'vip1' ? 'boss' : 'me', bot: false },
        channel: { id: 'chan1' },
        guild: null
    });

    assert.equal((await unanswered.onDiscordMessage(message('vip1', 'm1'))).action, 'recorded');
    assert.equal(rows(store)[0].status, 'pending');

    assert.equal((await unanswered.onDiscordMessage(message('owner', 'm2'))).action, 'replied');
    assert.equal(rows(store)[0].status, 'replied');
    assert.deepEqual(store.getDueUnanswered(Date.now() + 24 * HOUR), []);
});

test('Unanswered: an external Messenger capture creates a pending VIP item', (t) => {
    const { store, unanswered } = makeStack(t);
    store.upsertVipContact({ name: 'Mama', source: 'messenger', nudgeDelayMins: 10 });
    const now = pht(6, 12);

    unanswered.recordExternalUnanswered({ app: 'messenger', sender: 'mama', snippet: 'call me', nowMs: now });

    const [item] = rows(store);
    assert.equal(item.source, 'messenger');
    assert.equal(item.status, 'pending');
    assert.equal(item.snippet, 'call me');
    assert.equal(item.nudge_at, now + 10 * MINUTE);
});

test('Unanswered: repeated ticks do not spam; reminders back off and are capped', async (t) => {
    const { store, unanswered, delivered } = makeStack(t);
    const start = pht(6, 8);
    unanswered.recordExternalUnanswered({ sender: 'Mama', snippet: 'hi', nowMs: start });

    assert.equal((await unanswered.tick(start + 44 * MINUTE)).sent, 0, 'not due yet');

    const first = start + 45 * MINUTE;
    assert.equal((await unanswered.tick(first)).sent, 1);
    for (let i = 1; i <= 10; i++) {
        assert.equal((await unanswered.tick(first + i * MINUTE)).sent, 0);
    }
    assert.equal(delivered.length, 1);
    assert.equal(rows(store)[0].nudge_at, first + 4 * HOUR);

    for (let hours = 4; hours <= 40; hours += 4) {
        await unanswered.tick(first + hours * HOUR);
    }
    assert.equal(delivered.length, 3);
    assert.equal(rows(store)[0].reminded_count, 3);
});

test('Unanswered: a nudge held back by standby is not counted', async (t) => {
    const { store, unanswered, delivered, config } = makeStack(t);
    const start = pht(6, 8);
    unanswered.recordExternalUnanswered({ sender: 'Mama', snippet: 'hi', nowMs: start });
    const due = start + HOUR;

    config.runtime.standbyMode = true;
    assert.equal((await unanswered.tick(due)).sent, 0);
    assert.equal(rows(store)[0].reminded_count, 0);
    assert.equal(store.getDeliveryStats().total, 0);

    config.runtime.standbyMode = false;
    assert.equal((await unanswered.tick(due + MINUTE)).sent, 1);
    assert.equal(delivered.length, 1);
    assert.equal(rows(store)[0].reminded_count, 1);
});

test('Unanswered: a nudge is retried after a failed Discord send', async (t) => {
    const { unanswered, delivered, discord } = makeStack(t);
    const start = pht(6, 8);
    unanswered.recordExternalUnanswered({ sender: 'Mama', snippet: 'hi', nowMs: start });

    discord.fail = true;
    await unanswered.tick(start + HOUR);
    discord.fail = false;
    await unanswered.tick(start + 2 * HOUR);

    assert.equal(delivered.length, 1);
});

// --------------------------------------------------------------- NotifyService

test('NotifyService: dedupeKey prevents duplicate delivery and records feedback', async (t) => {
    const { store, notify, delivered } = makeStack(t);
    const send = key => notify.notifyOwner({ dedupeKey: key, category: 'routine', content: 'x' });

    const first = await send('k1');
    assert.equal(first.sent, true);
    const again = await send('k1');
    assert.deepEqual(again, { sent: false, reason: 'duplicate', id: first.id });
    assert.equal(delivered.length, 1);

    const second = await send('k2');
    const third = await send('k3');
    assert.equal(notify.recordFeedback(first.id, 'acted').user_action, 'acted');
    assert.equal(notify.recordFeedback(second.id, 'snoozed').user_action, 'snoozed');
    assert.equal(notify.recordFeedback('k3', 'dismissed').id, third.id);

    const stats = store.getDeliveryStats();
    assert.equal(stats.total, 3);
    assert.equal(stats.acted, 3);
    assert.deepEqual({ ...stats.byAction }, { acted: 1, dismissed: 1, snoozed: 1 });
});

test('NotifyService: feedback from a button press finds its delivery', async (t) => {
    const { notify } = makeStack(t);
    await notify.notifyOwner({ dedupeKey: 'k1', category: 'unanswered', content: 'x' });

    // commandHandler calls recordFeedback(interaction.message.id, ...)
    assert.ok(notify.recordFeedback('discord_msg_1', 'replied'));
});
