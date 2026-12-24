'use strict';

process.env.ZENBOT_NO_FILE_LOG = '1';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');

const DailyStore = require('../src/core/dailyStore');

function makeStore(t) {
    const store = new DailyStore(path.join(os.tmpdir(), 'zen-commit-store-test'));
    assert.equal(store.isReady(), true);
    assert.equal(store.dbPath, ':memory:');
    t.after(() => store.close());
    return store;
}

test('migration restores dropped snoozed_until column safely when run twice', (t) => {
    const store = makeStore(t);
    const created = store.addCommitment({ what: 'Submit thesis draft', dueAt: 1800000000000 });
    assert.ok(created);

    store.db.exec('ALTER TABLE commitments DROP COLUMN snoozed_until');
    let cols = store.db.prepare('PRAGMA table_info(commitments)').all();
    assert.equal(cols.some(c => c.name === 'snoozed_until'), false);

    store._migrate();
    store._migrate();

    cols = store.db.prepare('PRAGMA table_info(commitments)').all();
    assert.equal(cols.some(c => c.name === 'snoozed_until'), true);

    const open = store.listOpenCommitments();
    assert.equal(open.length, 1);
    assert.equal(open[0].id, created.id);
    assert.equal(open[0].what, 'Submit thesis draft');
});

test('snoozeCommitment updates snoozed_until for open items and returns null otherwise', (t) => {
    const store = makeStore(t);
    const now = 1767600000000;
    const item = store.addCommitment({ what: 'Call advisor', createdAt: now });

    const snoozed = store.snoozeCommitment(item.id, 60 * 60 * 1000, now);
    assert.ok(snoozed);
    assert.equal(snoozed.snoozed_until, now + 60 * 60 * 1000);
    assert.equal(snoozed.status, 'open');

    assert.equal(store.snoozeCommitment('missing_id', 60000, now), null);

    store.completeCommitment(item.id, now + 1000);
    assert.equal(store.snoozeCommitment(item.id, 60000, now + 2000), null);
});

test('cancelCommitment marks cancelled, hides from listOpenCommitments, and rejects closed/missing', (t) => {
    const store = makeStore(t);
    const now = 1767600000000;
    const item = store.addCommitment({ what: 'Send invoice', createdAt: now });

    const cancelled = store.cancelCommitment(item.id, now + 5000);
    assert.ok(cancelled);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.updated_at, now + 5000);
    assert.deepEqual(store.listOpenCommitments(), []);

    assert.equal(store.cancelCommitment(item.id, now + 6000), null);
    assert.equal(store.cancelCommitment('missing_id', now + 6000), null);
});

test('findOpenCommitment prefers exact id, handles unique case-insensitive match, and rejects ambiguity', (t) => {
    const store = makeStore(t);
    const a = store.addCommitment({ what: 'Buy Milk from store' });
    const b = store.addCommitment({ what: 'Email boss about report' });
    const c = store.addCommitment({ what: 'Buy oat milk tomorrow' });
    const done = store.addCommitment({ what: 'Buy bread' });
    store.completeCommitment(done.id);

    assert.equal(store.findOpenCommitment(a.id)?.id, a.id);
    assert.equal(store.findOpenCommitment('EMAIL BOSS')?.id, b.id);
    assert.equal(store.findOpenCommitment('buy milk')?.id, a.id);
    assert.equal(store.findOpenCommitment('milk'), null);
    assert.equal(store.findOpenCommitment('bread'), null);
    assert.equal(store.findOpenCommitment('nonexistent'), null);
    assert.equal(store.findOpenCommitment(''), null);
    assert.equal(c.status, 'open');
});

test('hasDelivery reflects recordDeliveryOnce and deleteDelivery', (t) => {
    const store = makeStore(t);
    assert.equal(store.hasDelivery('brief:morning:2026-01-05'), false);

    const rec = store.recordDeliveryOnce('brief:morning:2026-01-05', 'daily_brief', 'morning', 1767600000000);
    assert.equal(rec.inserted, true);
    assert.equal(store.hasDelivery('brief:morning:2026-01-05'), true);

    store.deleteDelivery(rec.id);
    assert.equal(store.hasDelivery('brief:morning:2026-01-05'), false);
});
