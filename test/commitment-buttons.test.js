'use strict';

process.env.TZ = 'UTC';
process.env.ZENBOT_NO_FILE_LOG = '1';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MessageFlags } = require('discord.js');

const CommandHandler = require('../src/handlers/commandHandler');
const DailyStore = require('../src/core/dailyStore');
const ReminderService = require('../src/services/reminderService');

function makeConfig() {
    return {
        ownerTimezone: 'Asia/Manila',
        discord: { allowedUserIds: ['owner-1'] },
        security: {
            isAuthorizedOwner: ({ userId }) => String(userId) === 'owner-1'
        }
    };
}

function makeFixture(t) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-commit-btn-'));
    const config = makeConfig();
    const dailyStore = new DailyStore(path.join(tmpDir, 'daily'));
    const reminderService = new ReminderService({
        config,
        storagePath: path.join(tmpDir, 'reminders.json')
    });
    const notifyService = {
        feedback: [],
        recordFeedback(key, outcome) {
            this.feedback.push({ key, outcome });
        }
    };
    const handler = new CommandHandler({
        config,
        dailyStore,
        notifyService,
        reminderService
    });

    t.after(() => {
        try { dailyStore.close(); } catch (e) {}
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
    });

    return { config, dailyStore, reminderService, notifyService, handler, tmpDir };
}

function makeInteraction({ customId, userId = 'owner-1', messageId = 'msg-100', guild = null }) {
    const replies = [];
    const messageEdits = [];
    return {
        customId,
        guild,
        channelId: 'ch-1',
        user: { id: userId, username: userId === 'owner-1' ? 'lance' : 'other' },
        message: {
            id: messageId,
            edit: async (payload) => {
                messageEdits.push(payload);
            }
        },
        reply: async (payload) => {
            replies.push(payload);
            return payload;
        },
        replies,
        messageEdits
    };
}

function makeMessage({ content, userId = 'owner-1', channelId = 'ch-1', guild = null }) {
    const replies = [];
    return {
        content,
        guild,
        author: {
            id: userId,
            username: userId === 'owner-1' ? 'lance' : 'other',
            tag: `${userId}#0001`
        },
        channel: {
            id: channelId,
            isDMBased: () => !guild
        },
        reply: async (payload) => {
            replies.push(payload);
            return payload;
        },
        replies
    };
}

function replyText(payload) {
    if (typeof payload === 'string') return payload;
    return String(payload?.content || '');
}

function collectButtonIds(payload) {
    const ids = [];
    for (const row of payload?.components || []) {
        const json = typeof row.toJSON === 'function' ? row.toJSON() : row;
        for (const comp of json.components || []) {
            if (comp.custom_id) ids.push(comp.custom_id);
        }
    }
    return ids;
}

test('zen_commit_done completes commitment, records feedback, removes buttons, replies ephemerally', async (t) => {
    const { dailyStore, notifyService, handler } = makeFixture(t);
    const c = dailyStore.addCommitment({ what: 'Submit thesis draft', dueAt: Date.now() + 3600000 });

    const interaction = makeInteraction({ customId: `zen_commit_done:${c.id}`, messageId: 'msg-100' });
    await handler.handleButtonInteraction(interaction);

    assert.equal(dailyStore.listOpenCommitments().some(row => row.id === c.id), false);
    assert.deepEqual(notifyService.feedback, [{ key: 'msg-100', outcome: 'done' }]);
    assert.equal(interaction.messageEdits.length, 1);
    assert.deepEqual(interaction.messageEdits[0], { components: [] });
    assert.equal(interaction.replies.length, 1);
    assert.equal(interaction.replies[0].flags, MessageFlags.Ephemeral);
});

test('zen_commit_snooze snoozes commitment, records feedback, replies ephemerally', async (t) => {
    const { dailyStore, notifyService, handler } = makeFixture(t);
    const before = Date.now();
    const c = dailyStore.addCommitment({ what: 'Email advisor', dueAt: before + 3600000 });

    const interaction = makeInteraction({ customId: `zen_commit_snooze:${c.id}:60`, messageId: 'msg-101' });
    await handler.handleButtonInteraction(interaction);

    const open = dailyStore.listOpenCommitments().find(row => row.id === c.id);
    assert.ok(open, 'snoozed commitment must remain open');
    assert.ok(Number(open.snoozed_until) > before, 'snoozed_until must be updated in the future');
    assert.deepEqual(notifyService.feedback, [{ key: 'msg-101', outcome: 'snoozed' }]);
    assert.equal(interaction.replies.length, 1);
    assert.equal(interaction.replies[0].flags, MessageFlags.Ephemeral);
});

test('zen_commit_drop cancels commitment, records feedback, removes buttons, replies ephemerally', async (t) => {
    const { dailyStore, notifyService, handler } = makeFixture(t);
    const c = dailyStore.addCommitment({ what: 'Old promise', dueAt: Date.now() + 3600000 });

    const interaction = makeInteraction({ customId: `zen_commit_drop:${c.id}`, messageId: 'msg-102' });
    await handler.handleButtonInteraction(interaction);

    assert.equal(dailyStore.listOpenCommitments().some(row => row.id === c.id), false);
    const row = dailyStore.db.prepare('SELECT status FROM commitments WHERE id = ?').get(c.id);
    assert.equal(row?.status, 'cancelled');
    assert.deepEqual(notifyService.feedback, [{ key: 'msg-102', outcome: 'dropped' }]);
    assert.equal(interaction.messageEdits.length, 1);
    assert.deepEqual(interaction.messageEdits[0], { components: [] });
    assert.equal(interaction.replies.length, 1);
    assert.equal(interaction.replies[0].flags, MessageFlags.Ephemeral);
});

test('missing or already-closed commitments reply politely without throwing', async (t) => {
    const { dailyStore, handler } = makeFixture(t);
    const c = dailyStore.addCommitment({ what: 'Already finished' });
    dailyStore.completeCommitment(c.id);

    for (const customId of [
        'zen_commit_done:missing_id',
        'zen_commit_snooze:missing_id:60',
        'zen_commit_drop:missing_id',
        `zen_commit_done:${c.id}`
    ]) {
        const interaction = makeInteraction({ customId });
        await handler.handleButtonInteraction(interaction);
        assert.equal(interaction.replies.length, 1, `expected reply for ${customId}`);
        assert.equal(interaction.replies[0].flags, MessageFlags.Ephemeral);
        assert.ok(replyText(interaction.replies[0]).length > 0);
    }
});

test('zen_rem_done advances repeating reminder and zen_rem_stop deletes it', async (t) => {
    const { reminderService, handler } = makeFixture(t);
    const futureMs = Date.now() + 2 * 60 * 60 * 1000;
    const rem = reminderService.addReminder({
        userId: 'owner-1',
        channelId: 'ch-1',
        isDM: true,
        task: 'Stretch',
        dueAt: futureMs,
        dueTimeStr: 'every weekday at 8:00 AM',
        repeat: { days: [1, 2, 3, 4, 5], time: '08:00' }
    });

    const doneInt = makeInteraction({ customId: `zen_rem_done:${rem.id}` });
    await handler.handleButtonInteraction(doneInt);
    const afterDone = reminderService.listReminders('owner-1').find(r => r.id === rem.id);
    assert.ok(afterDone, 'repeating reminder should remain active after done');
    assert.equal(afterDone.completed, false);
    assert.ok(afterDone.dueAt > futureMs, 'dueAt should advance to next occurrence');
    assert.match(replyText(doneInt.replies[0]), /stop|delete|delremind/i);

    const stopInt = makeInteraction({ customId: `zen_rem_stop:${rem.id}` });
    await handler.handleButtonInteraction(stopInt);
    assert.equal(reminderService.listReminders('owner-1').some(r => r.id === rem.id), false);
    assert.equal(stopInt.messageEdits.length, 1);
    assert.deepEqual(stopInt.messageEdits[0], { components: [] });
    assert.equal(stopInt.replies.length, 1);

    const missingStop = makeInteraction({ customId: 'zen_rem_stop:missing_rem' });
    await handler.handleButtonInteraction(missingStop);
    assert.equal(missingStop.replies.length, 1);
    assert.equal(missingStop.replies[0].flags, MessageFlags.Ephemeral);
});

test('non-owner is refused for all new buttons and state is unchanged', async (t) => {
    const { dailyStore, reminderService, handler } = makeFixture(t);
    const c = dailyStore.addCommitment({ what: 'Private task', dueAt: Date.now() + 3600000 });
    const rem = reminderService.addReminder({
        userId: 'owner-1',
        channelId: 'ch-1',
        isDM: true,
        task: 'Daily meds',
        dueAt: Date.now() + 3600000,
        dueTimeStr: 'every day at 8:00 AM',
        repeat: { days: [0, 1, 2, 3, 4, 5, 6], time: '08:00' }
    });

    for (const customId of [
        `zen_commit_done:${c.id}`,
        `zen_commit_snooze:${c.id}:60`,
        `zen_commit_drop:${c.id}`,
        `zen_rem_stop:${rem.id}`
    ]) {
        const interaction = makeInteraction({ customId, userId: 'stranger-2' });
        await handler.handleButtonInteraction(interaction);
        assert.equal(interaction.replies.length, 1);
        assert.equal(interaction.replies[0].flags, MessageFlags.Ephemeral);
        assert.match(replyText(interaction.replies[0]), /only lance/i);
    }

    assert.equal(dailyStore.listOpenCommitments().some(row => row.id === c.id), true);
    assert.equal(reminderService.listReminders('owner-1').some(r => r.id === rem.id), true);
});

test('!remind supports repeating rules, usage examples, and 🔁 list marker', async (t) => {
    const { reminderService, handler } = makeFixture(t);

    const usageMsg = makeMessage({ content: '!remind' });
    await handler.cmdRemind(usageMsg, '');
    assert.match(replyText(usageMsg.replies[0]), /every/i);

    const addMsg = makeMessage({ content: '!remind every weekday at 8am to stretch' });
    await handler.cmdRemind(addMsg, 'every weekday at 8am to stretch');
    const list = reminderService.listReminders('owner-1');
    assert.equal(list.length, 1);
    assert.deepEqual(list[0].repeat, { days: [1, 2, 3, 4, 5], time: '08:00' });
    assert.match(replyText(addMsg.replies[0]), /Repeats:/);

    const payload = handler._buildReminderListPayload('owner-1');
    const embedJson = payload.embeds[0].toJSON();
    assert.match(embedJson.description, /🔁/);
});

test('!commitments and !promises enforce owner-only, order overdue first, and cap buttons at 5', async (t) => {
    const { dailyStore, handler } = makeFixture(t);
    const now = Date.now();

    const stranger1 = makeMessage({ content: '!commitments', userId: 'stranger-2' });
    await handler.handle(stranger1);
    assert.match(replyText(stranger1.replies[0]), /only lance/i);

    const stranger2 = makeMessage({ content: '!promises', userId: 'stranger-2' });
    await handler.handle(stranger2);
    assert.match(replyText(stranger2.replies[0]), /only lance/i);

    const overdue = dailyStore.addCommitment({ what: 'Overdue report', dueAt: now - 2 * 3600000 });
    const dueSoon = dailyStore.addCommitment({ what: 'Soon task', dueAt: now + 3600000 });
    dailyStore.addCommitment({ what: 'Later task A', dueAt: now + 3 * 3600000 });
    dailyStore.addCommitment({ what: 'Later task B', dueAt: now + 4 * 3600000 });
    dailyStore.addCommitment({ what: 'Later task C', dueAt: now + 5 * 3600000 });
    dailyStore.addCommitment({ what: 'No due date task' });

    const ownerMsg = makeMessage({ content: '!commitments' });
    await handler.handle(ownerMsg);
    const reply = ownerMsg.replies[0];
    const embedJson = reply.embeds[0].toJSON();
    const desc = embedJson.description || '';

    assert.ok(desc.indexOf('Overdue report') !== -1, 'should list overdue item');
    assert.ok(desc.indexOf('Soon task') !== -1, 'should list upcoming item');
    assert.ok(desc.indexOf('Overdue report') < desc.indexOf('Soon task'), 'overdue should appear before upcoming');
    assert.match(desc, /<t:\d+:/, 'should show Discord timestamp for due times');
    assert.ok(reply.components.length <= 5, 'must have at most 5 action rows');
    const buttonIds = collectButtonIds(reply);
    assert.ok(buttonIds.includes(`zen_commit_done:${overdue.id}`));
    assert.ok(buttonIds.some(id => id.startsWith(`zen_commit_snooze:${overdue.id}:`)));
    assert.ok(buttonIds.includes(`zen_commit_done:${dueSoon.id}`));

    const aliasMsg = makeMessage({ content: '!promises' });
    await handler.handle(aliasMsg);
    const aliasJson = aliasMsg.replies[0].embeds[0].toJSON();
    assert.match(aliasJson.description || '', /Overdue report/);
});
