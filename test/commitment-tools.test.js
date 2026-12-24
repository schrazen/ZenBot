'use strict';

process.env.TZ = 'UTC';
process.env.ZENBOT_NO_FILE_LOG = '1';

for (const key of Object.keys(process.env)) {
    if (/^(GROQ|GEMINI|CEREBRAS|CLOUDFLARE|OPENROUTER|HERMES|LOCAL_LLM)_/.test(key)) {
        delete process.env[key];
    }
}

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Must run before requiring toolDefinitions so src/config.js never reads env files.
const stubConfig = {
    security: {
        requireDmOnly: false,
        verifyFileAccess: () => ({ allowed: true }),
        isAuthorizedOwner: ({ userId }) => String(userId) === 'owner-1'
    },
    deployment: { isCloud: false },
    ownerTimezone: 'Asia/Manila',
    llm: { gemini: { paidBilling: false } }
};
const configPath = require.resolve('../src/config');
require.cache[configPath] = { id: configPath, filename: configPath, loaded: true, exports: stubConfig };

const { executeTool, getGroqTools, inferToolNamesForQuery } = require('../src/services/llm/toolDefinitions');
const DailyStore = require('../src/core/dailyStore');
const ReminderService = require('../src/services/reminderService');
const { zonedParts } = require('../src/utils/zonedTime');

const TOOL_DEFS_PATH = path.resolve(__dirname, '../src/services/llm/toolDefinitions.js');

function makeFixture(t) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-commit-tools-'));
    const dailyStore = new DailyStore(path.join(tmpDir, 'daily'));
    const reminderService = new ReminderService({
        config: stubConfig,
        storagePath: path.join(tmpDir, 'reminders.json')
    });
    const ctx = {
        config: stubConfig,
        dailyStore,
        reminderService,
        userId: 'owner-1',
        username: 'lance',
        channelId: 'ch-1',
        isDM: true
    };

    t.after(() => {
        try { dailyStore.close(); } catch (e) {}
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
    });

    return { dailyStore, reminderService, ctx };
}

test('set_reminder and list_reminders support repeating rules and examples', async (t) => {
    const { reminderService, ctx } = makeFixture(t);

    const [spec] = getGroqTools(['set_reminder']);
    assert.match(spec.function.description, /every/i);
    assert.match(spec.function.parameters.properties.timeString.description, /every/i);

    const res = await executeTool('set_reminder', {
        task: 'Take vitamins',
        timeString: 'every weekday at 8am'
    }, ctx);
    assert.equal(res.success, true);
    assert.match(String(res.repeats || ''), /weekday/i);

    const stored = reminderService.listReminders('owner-1');
    assert.equal(stored.length, 1);
    assert.deepEqual(stored[0].repeat, { days: [1, 2, 3, 4, 5], time: '08:00' });

    const listed = await executeTool('list_reminders', {}, ctx);
    assert.equal(listed.count, 1);
    assert.match(String(listed.reminders[0].repeats || ''), /weekday/i);

    const bad = await executeTool('set_reminder', {
        task: 'Oops',
        timeString: 'nonsense time'
    }, ctx);
    assert.ok(bad.error);
    assert.match(bad.error, /every/i);
});

test('add_commitment parses natural due dates, rejects repeating rules, and keeps ISO dates', async (t) => {
    const { dailyStore, ctx } = makeFixture(t);

    const nat = await executeTool('add_commitment', {
        what: 'Submit thesis',
        due: 'tomorrow at 5pm'
    }, ctx);
    assert.equal(nat.success, true);
    assert.equal(nat.what, 'Submit thesis');
    assert.ok(Number.isFinite(nat.dueAt));
    const parts = zonedParts(nat.dueAt, 'Asia/Manila');
    assert.equal(parts.hour, 17);
    assert.equal(parts.minute, 0);

    const beforeCount = dailyStore.listOpenCommitments().length;
    const rep = await executeTool('add_commitment', {
        what: 'Stretch',
        due: 'every day at 8am'
    }, ctx);
    assert.ok(rep.error, 'repeating rule must be rejected for commitments');
    assert.equal(dailyStore.listOpenCommitments().length, beforeCount);

    const iso = await executeTool('add_commitment', {
        what: 'Annual review',
        due: '2027-01-15T09:00:00Z'
    }, ctx);
    assert.equal(iso.success, true);
    assert.equal(iso.dueAt, Date.parse('2027-01-15T09:00:00Z'));
});

test('manage_commitment routes properly and handles list, done, snooze, cancel, and ambiguity', async (t) => {
    const { dailyStore, ctx } = makeFixture(t);

    const routed = inferToolNamesForQuery('show my commitments', { isDM: true, isOwner: true });
    assert.ok(routed.includes('add_commitment'));
    assert.ok(routed.includes('manage_commitment'));

    const c1 = dailyStore.addCommitment({ what: 'Submit quarterly report' });
    const c2 = dailyStore.addCommitment({ what: 'Submit tax forms' });
    const c3 = dailyStore.addCommitment({ what: 'Call dentist' });

    const listed = await executeTool('manage_commitment', { action: 'list' }, ctx);
    assert.equal(listed.success, true);
    const listJson = JSON.stringify(listed);
    assert.match(listJson, /Submit quarterly report/);
    assert.match(listJson, /Submit tax forms/);
    assert.match(listJson, /Call dentist/);

    const doneRes = await executeTool('manage_commitment', { action: 'done', query: 'call dentist' }, ctx);
    assert.equal(doneRes.success, true);
    assert.equal(dailyStore.listOpenCommitments().length, 2);
    assert.equal(dailyStore.listOpenCommitments().some(r => r.id === c3.id), false);

    const beforeSnooze = Date.now();
    const snooze2h = await executeTool('manage_commitment', { action: 'snooze', query: 'quarterly report', snoozeHours: 2 }, ctx);
    assert.equal(snooze2h.success, true);
    const row1 = dailyStore.listOpenCommitments().find(r => r.id === c1.id);
    assert.ok(row1.snoozed_until >= beforeSnooze + 115 * 60 * 1000);

    const beforeDefault = Date.now();
    const snooze1h = await executeTool('manage_commitment', { action: 'snooze', query: 'quarterly report' }, ctx);
    assert.equal(snooze1h.success, true);
    const row1After = dailyStore.listOpenCommitments().find(r => r.id === c1.id);
    assert.ok(row1After.snoozed_until >= beforeDefault + 55 * 60 * 1000);
    assert.ok(row1After.snoozed_until <= beforeDefault + 65 * 60 * 1000);

    const ambig = await executeTool('manage_commitment', { action: 'done', query: 'submit' }, ctx);
    assert.equal(dailyStore.listOpenCommitments().length, 2, 'ambiguous query must change nothing');
    const ambigJson = JSON.stringify(ambig);
    assert.match(ambigJson, /Submit quarterly report/);
    assert.match(ambigJson, /Submit tax forms/);

    const missing = await executeTool('manage_commitment', { action: 'cancel', query: 'nonexistent thing' }, ctx);
    assert.equal(dailyStore.listOpenCommitments().length, 2, 'missing query must change nothing');
    assert.match(JSON.stringify(missing), /Submit quarterly report/);

    const cancelled = await executeTool('manage_commitment', { action: 'cancel', query: 'tax forms' }, ctx);
    assert.equal(cancelled.success, true);
    assert.equal(dailyStore.listOpenCommitments().some(r => r.id === c2.id), false);
    const row2 = dailyStore.db.prepare('SELECT status FROM commitments WHERE id = ?').get(c2.id);
    assert.equal(row2?.status, 'cancelled');
});

test('manage_commitment enforces owner-only authorization', async (t) => {
    const { dailyStore, ctx } = makeFixture(t);
    const c = dailyStore.addCommitment({ what: 'Submit quarterly report' });

    const listDenied = await executeTool('manage_commitment', { action: 'list' }, { ...ctx, userId: 'stranger-2' });
    assert.match(String(listDenied.error || ''), /Owner authorization required/i);

    const doneDenied = await executeTool('manage_commitment', { action: 'done', query: 'quarterly report' }, { ...ctx, userId: 'stranger-2' });
    assert.match(String(doneDenied.error || ''), /Owner authorization required/i);
    assert.equal(dailyStore.listOpenCommitments().some(r => r.id === c.id), true);
});

test('staged upgrade messages specify explicit proposal ID and button instead of yes/bare approve', async (t) => {
    const src = fs.readFileSync(TOOL_DEFS_PATH, 'utf8');
    assert.doesNotMatch(src, /reply\s+["'`]*approve["'`]*\s*\(or\s+["'`]*yes["'`]*\)/i);
    assert.doesNotMatch(src, /reply\s+["'`]*approve["'`]*\s+or\s+["'`]*reject["'`]*/i);

    const { ctx } = makeFixture(t);
    const mockUpgrade = {
        requiresPermission: () => true,
        stageProposal: ({ filePath, reason }) => ({ id: 'upg_99', filePath, reason })
    };
    const mockWorkspace = {
        writeFile: async () => ({ success: true }),
        editFile: async () => ({ success: true })
    };
    const upgradeCtx = { ...ctx, selfUpgradeService: mockUpgrade, workspaceService: mockWorkspace };

    const writeRes = await executeTool('write_file', { filePath: 'src/bot.js', content: 'x', reason: 'test' }, upgradeCtx);
    const editRes = await executeTool('edit_file', { filePath: 'src/bot.js', targetContent: 'a', replacementContent: 'b', reason: 'test' }, upgradeCtx);
    const propRes = await executeTool('propose_self_upgrade', { filePath: 'src/bot.js', operation: 'write', content: 'x', reason: 'test' }, upgradeCtx);

    for (const res of [writeRes, editRes, propRes]) {
        assert.match(res.message, /approve upg_99/i);
        assert.match(res.message, /button|tap/i);
        assert.doesNotMatch(res.message, /\byes\b/i);
    }
});
