'use strict';

/**
 * Tool routing and agent-loop guard tests, built from the 2026-12-24 tool-spam
 * logs. Offline: config is stubbed (no env files are loaded) and fetch is blocked.
 */

process.env.ZENBOT_NO_FILE_LOG = '1';
for (const key of Object.keys(process.env)) {
    if (/^(GROQ|GEMINI|CEREBRAS|CLOUDFLARE|OPENROUTER|HERMES|LOCAL_LLM)_/.test(key)) {
        delete process.env[key];
    }
}

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-route-'));
after(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {} });

// Must run before anything that requires src/config, which would read env files.
const stubConfig = {
    security: { requireDmOnly: false, verifyFileAccess: () => ({ allowed: true }) },
    deployment: { isCloud: false },
    llm: { gemini: { paidBilling: false } }
};
const configPath = require.resolve('../src/config');
require.cache[configPath] = { id: configPath, filename: configPath, loaded: true, exports: stubConfig };

global.fetch = async (url) => {
    throw new Error(`Unexpected network call to ${new URL(url).host}`);
};

const { isSmallTalk, inferToolNamesForQuery, getGroqTools, getToolsForQuery, executeTool } = require('../src/services/llm/toolDefinitions');
const { createTrustContext } = require('../src/core/trustContext');
const LLMManager = require('../src/services/llm');
const FactStore = require('../src/services/memory/factStore');
const MessageHandler = require('../src/handlers/messageHandler');

const REAL_REQUESTS = [
    'search my files for resume', 'remind me at 5pm', 'remember that my exam is Friday', "what's the weather"
];

// ----------------------------------------------------------------- isSmallTalk

test('isSmallTalk: greetings, mic checks and "stop" are small talk', () => {
    for (const text of [
        'hello testing', 'im just testing', "I'm just testing", 'yo', 'hi', 'Hello world!', 'stop', 'test',
        'testing again', 'this is just a test', 'test 123', 'testing 1 2 3', 'hi how are you', 'hey <@123456789012345678>', 'thank you'
    ]) {
        assert.equal(isSmallTalk(text), true, text);
    }
});

test('isSmallTalk: requests, confirmations and pointers to earlier work are not', () => {
    for (const text of [
        ...REAL_REQUESTS, 'run the test', 'test the reminder', 'test again', 'just test this', 'stop 3', 'test 2',
        'stop the rain watcher', 'hi, search my files', 'yes', 'ok', 'do it', 'approve', 'im online now', '', '123', undefined
    ]) {
        assert.equal(isSmallTalk(text), false, String(text));
    }
});

test('Routing: real requests still get their tools', () => {
    const expected = {
        'search my files for resume': ['search_files', 'find_files', 'send_file_to_owner'],
        'remind me at 5pm': ['set_reminder'],
        'remember that my exam is Friday': ['remember_fact'],
        "what's the weather": ['web_search', 'fetch_web_page'],
        'set my status to away': ['set_owner_availability'],
        'switch to formal mode': ['set_persona_mode']
    };
    for (const [query, tools] of Object.entries(expected)) {
        const names = inferToolNamesForQuery(query, { isDM: true, isOwner: true });
        for (const tool of tools) assert.ok(names.includes(tool), `${query} -> ${tool}`);
    }
});

test('Routing: an unrecognized message is not offered state-changing chat tools', () => {
    const names = inferToolNamesForQuery('kumusta', { isDM: true, isOwner: true });
    for (const tool of ['set_owner_availability', 'set_persona_mode', 'post_discord_message', 'delete_discord_message']) {
        assert.ok(!names.includes(tool), tool);
    }
});

// -------------------------------------------------------------- MessageHandler

let messageSeq = 0;

/** Sends one owner DM through MessageHandler and records how the LLM was called. */
async function sendOwnerDM(t, content, { reference = null } = {}) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const seen = { chat: [], agent: [], replies: [], transcriptLimits: [] };
    const answer = { content: 'Hey Lance.', provider: 'fake', model: 'fake', latencyMs: 1 };
    const handler = new MessageHandler({
        config: { security: { isAuthorizedOwner: () => true }, runtime: {}, discord: { channelIds: [] } },
        client: { user: { id: '999' } },
        commandHandler: { isCommand: () => false },
        workspaceService: {},
        channelHistory: {
            isHistoryInquiry: () => false,
            fetchRecentTranscript: async (_channel, limit) => {
                seen.transcriptLimits.push(limit);
                return { transcript: 'Lance: hi' };
            }
        },
        llmManager: {
            chat: async (messages, options) => { seen.chat.push({ messages, options }); return answer; },
            chatWithAgent: async (messages, options) => { seen.agent.push({ messages, options }); return answer; },
            isResponseIncomplete: () => false
        },
        memoryManager: {
            facts: { addFact: () => {} },
            buildMessages: (_channelId, query) => [{ role: 'system', content: 's' }, { role: 'user', content: query }],
            recordTurn: () => {}
        }
    });
    await handler.handle({
        id: `msg_${++messageSeq}`,
        content,
        author: { id: 'owner', username: 'owner', tag: 'owner', bot: false },
        guild: null,
        channel: {
            id: 'dm',
            isDMBased: () => true,
            isTextBased: () => true,
            sendTyping: async () => {},
            send: async () => ({}),
            messages: { fetch: async () => ({ author: { username: 'ZenBot' }, content: 'Delete the watcher?' }) }
        },
        mentions: { has: () => false },
        attachments: new Map(),
        reference,
        reply: async (text) => { seen.replies.push(text); return {}; }
    });
    t.mock.timers.reset();
    return seen;
}

for (const text of ['hello testing', 'im just testing']) {
    test(`MessageHandler: DM "${text}" gets a plain chat with no tools`, async (t) => {
        const seen = await sendOwnerDM(t, text);
        assert.equal(seen.agent.length, 0);
        assert.equal(seen.chat.length, 1);
        const { messages, options } = seen.chat[0];
        assert.equal(options.tools, undefined);
        assert.equal(options.geminiTools, undefined);
        assert.match(messages.at(-2).content, /no tools are available/);
        assert.deepEqual(messages.at(-1), { role: 'user', content: text });
        assert.deepEqual(seen.transcriptLimits, [5]);
        assert.deepEqual(seen.replies, ['Hey Lance.']);
    });
}

test('MessageHandler: real requests and replies to a message still use the agent loop', async (t) => {
    for (const text of REAL_REQUESTS) {
        const seen = await sendOwnerDM(t, text);
        assert.equal(seen.agent.length, 1, text);
        assert.equal(seen.chat.length, 0, text);
        assert.ok(seen.agent[0].options.tools.length > 0, text);
        assert.deepEqual(seen.transcriptLimits, [15], text);
    }
    const reply = await sendOwnerDM(t, 'stop', { reference: { messageId: '1' } });
    assert.equal(reply.agent.length, 1, '"stop" as a reply points at something');
});

// ----------------------------------------------------------- Agent loop guards

const ALL_TOOLS = getGroqTools();

/** Runs chatWithAgent against a scripted model: each step is a list of [name, args] calls. */
async function replay(steps, { tools = ALL_TOOLS, execute = async () => ({ success: true }), ...options } = {}) {
    const manager = new LLMManager({ llm: { defaultProvider: 'groq', groq: { apiKey: 'test-groq-key-000000' }, gemini: {} } });
    const executed = [];
    const toolMessages = [];
    let turn = 0;
    manager.chat = async (messages, chatOptions) => {
        toolMessages.splice(0, Infinity, ...messages.filter(m => m.role === 'tool'));
        if (!chatOptions.tools || turn >= steps.length) return { content: 'final answer', toolCalls: null };
        const calls = steps[turn++];
        return {
            content: '',
            toolCalls: calls.map(([name, args], i) => ({
                id: `call_${turn}_${i}`, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) }
            }))
        };
    };
    const result = await manager.chatWithAgent([{ role: 'user', content: 'q' }], {
        tools,
        executeTool: async (name, args) => { executed.push(name); return execute(name, args); },
        ...options
    });
    return { result, executed, toolMessages, turns: turn };
}

const count = (list, name) => list.filter(n => n === name).length;

// Exactly what Llama 3.3 did on "im just testing" at 15:52
const SPAM_1552 = [
    [['set_owner_availability', { state: 'online' }]],
    [['remember_fact', { fact: 'Lance is testing', category: 'General' }]],
    [['search_memory', { query: 'Lance' }]],
    [['remember_fact', { fact: 'Lance is available and active', category: 'General' }]],
    [['set_persona_mode', { mode: 'formal', humorLevel: '0' }]],
    [['remember_fact', { fact: 'Lance is currently available', category: 'General' }]],
    [['save_preference', { rule: 'Operate strictly as a formal agent.' }]],
    [['remember_fact', { fact: 'Lance prefers formal mode', category: 'Preference' }]],
    [['set_owner_availability', { state: 'online' }]],
    [['search_memory', { query: 'Lance' }]]
];

test('Loop guard: replaying 15:52 with every tool offered stops duplicates and capped tools', async () => {
    const { result, executed } = await replay([...SPAM_1552, ...SPAM_1552], { maxSteps: 20 });
    assert.equal(count(executed, 'set_owner_availability'), 1);
    assert.equal(count(executed, 'search_memory'), 1);
    assert.equal(count(executed, 'remember_fact'), 3);
    assert.equal(count(executed, 'set_persona_mode'), 1);
    assert.equal(count(executed, 'save_preference'), 1);
    assert.equal(executed.length, 7);
    assert.equal(result.executedTools.length, 7);
    assert.equal(result.content, 'final answer');
});

test('Loop guard: replaying 15:52 with fallback tools never touches status or persona', async () => {
    const { groqTools } = getToolsForQuery('kumusta', { isDM: true, isOwner: true });
    const { executed, toolMessages } = await replay(SPAM_1552, { tools: groqTools });
    assert.equal(count(executed, 'set_owner_availability'), 0);
    assert.equal(count(executed, 'set_persona_mode'), 0);
    assert.match(toolMessages[0].content, /not offered.*unlock_tools/);
});

test('Loop guard: per-turn caps hold when every call differs', async () => {
    const { executed } = await replay([
        ['online', 'away', 'busy'].map(state => ['set_owner_availability', { state }]),
        ['formal', 'casual'].map(mode => ['set_persona_mode', { mode }]),
        [1, 2, 3].map(n => ['save_preference', { rule: `rule number ${n}` }]),
        [1, 2, 3, 4, 5].map(n => ['remember_fact', { fact: `fact number ${n}` }])
    ]);
    assert.deepEqual(
        ['set_owner_availability', 'set_persona_mode', 'save_preference', 'remember_fact'].map(n => count(executed, n)),
        [2, 1, 2, 3]
    );
});

test('Loop guard: key order and stringified numbers do not disguise a duplicate', async () => {
    const { executed, turns } = await replay([
        [['web_search', { query: 'x', maxResults: 5 }]],
        ...Array(8).fill([['web_search', { maxResults: '5', query: 'x' }]])
    ]);
    assert.equal(executed.length, 1);
    assert.equal(turns, 4, 'stops after three stalled steps');
});

test('Loop guard: policy blocks end the turn even with successful reads in between (15:51)', async () => {
    const trustContext = createTrustContext({ principal: 'owner', isDM: true, isOwner: true });
    trustContext.taint('test');
    const saved = [];
    const { executed, turns } = await replay([
        [['set_owner_availability', { state: 'online' }]],
        [['search_files', { query: 'hello' }]],
        [['post_discord_message', { target: 'col', message: 'hi' }]],
        [['find_files', { query: 'hello' }]],
        [['remember_fact', { fact: 'Hello world' }]],
        [['list_directory', { dirPath: '.' }]],
        [['set_persona_mode', { mode: 'formal' }]]
    ], {
        execute: (name, args) => executeTool(name, args, {
            config: stubConfig, trustContext, isDM: true, userId: 'owner',
            workspaceService: {
                searchFiles: async () => ({ matches: [] }), findFiles: async () => ({ matches: [] }),
                listDirectory: async () => ({ entries: [] })
            },
            memoryManager: { facts: { addFact: f => saved.push(f) } }
        })
    });
    assert.equal(turns, 5);
    assert.equal(executed.length, 5);
    assert.deepEqual(saved, []);
});

test('Loop guard: an identical failing call runs at most twice', async () => {
    const steps = [];
    for (let i = 0; i < 4; i++) {
        steps.push([['read_file', { filePath: 'missing.txt' }], ['search_files', { query: `q${i}` }]]);
    }
    const { executed } = await replay(steps, {
        execute: async (name) => (name === 'read_file' ? { error: 'File not found' } : { matches: [] })
    });
    assert.equal(count(executed, 'read_file'), 2);
    assert.equal(count(executed, 'search_files'), 4);
});

test('Loop guard: unparseable or missing arguments stall out instead of throwing', async () => {
    const { result, turns } = await replay(Array(9).fill([['read_file', '{bad']]), {
        execute: async () => ({ error: 'Failed to parse tool arguments' })
    });
    assert.equal(turns, 3);
    assert.equal(result.content, 'final answer');

    const manager = new LLMManager({ llm: { defaultProvider: 'groq', groq: { apiKey: 'test-groq-key-000000' }, gemini: {} } });
    let n = 0;
    manager.chat = async () => (n++ ? { content: 'ok' } : { content: '', toolCalls: [{ id: 'c', function: { name: 'list_reminders' } }] });
    const bare = await manager.chatWithAgent([], { tools: ALL_TOOLS, executeTool: async () => ({ reminders: [] }) });
    assert.equal(bare.content, 'ok');
});

test('Loop guard: a fix-and-retest loop is not cut short', async () => {
    const read = ['read_file', { filePath: 'a.js' }];
    const run = ['run_command', { command: 'npm test' }];
    const edit = n => ['edit_file', { filePath: 'a.js', targetContent: `${n}`, replacementContent: 'x' }];
    const steps = [[read], [run], [edit(1)], [run], [read], [edit(2)], [run], [read]];
    const { executed } = await replay(steps, {
        execute: async (name) => (name === 'run_command' ? { exitCode: 1, stdout: '1 failing', error: 'Command failed' } : { success: true })
    });
    assert.deepEqual(executed, steps.map(([[name]]) => name));
});

test('Loop guard: a list can be read again after a change', async () => {
    const list = ['manage_daily_routine', { action: 'list' }];
    const { executed } = await replay([[list], [['manage_daily_routine', { action: 'add', name: 'Gym' }]], [list], [list]]);
    assert.equal(executed.length, 3);
});

test('Loop guard: tools become callable once unlock_tools adds them', async () => {
    const { groqTools } = getToolsForQuery('kumusta', { isDM: true, isOwner: true });
    const status = ['set_owner_availability', { state: 'away' }];
    const { executed } = await replay([[status], [['unlock_tools', { categories: 'discord' }]], [status]], {
        tools: groqTools,
        execute: async (name) => (name === 'unlock_tools'
            ? { success: true, unlockedTools: ['set_owner_availability'] }
            : { success: true })
    });
    assert.deepEqual(executed, ['unlock_tools', 'set_owner_availability']);
});

// ----------------------------------------- Arguments, token tracking and facts

test('executeTool: stringified numbers reach services as numbers', async () => {
    const config = { ...stubConfig, persona: { humorIntensity: 3 } };
    let seen;
    await executeTool('web_search', '{"query":"x","maxResults":"5"}', {
        config, webSearchService: { search: (_q, max) => { seen = max; return { results: [] }; } }
    });
    assert.equal(seen, 5);
    const persona = await executeTool('set_persona_mode', { mode: 'casual', humorLevel: '0' }, { config });
    assert.equal(persona.humorLevel, 0);
    assert.equal(config.persona.humorIntensity, 0);
});

test('Groq token tracking follows real usage, and rejected requests cost nothing', async () => {
    const manager = new LLMManager({ llm: { defaultProvider: 'groq', groq: { apiKey: 'test-groq-key-000000' }, gemini: {} } });
    const groq = manager.getProvider('groq');
    const messages = [{ role: 'user', content: 'x'.repeat(3800) }]; // estimated at 1000 tokens

    groq.chat = async () => ({ content: 'ok', usage: { total_tokens: 700 } });
    await manager.chat(messages);
    assert.equal(manager._getRecentGroqTokens(), 700, 'an overestimate is corrected down');

    groq.chat = async () => ({ content: 'ok', usage: { total_tokens: 1300 } });
    await manager.chat(messages);
    assert.equal(manager._getRecentGroqTokens(), 2000, 'an underestimate is corrected up');

    groq.chat = async () => { throw new Error('429 rate limit'); };
    await assert.rejects(manager.chat(messages));
    assert.equal(manager._getRecentGroqTokens(), 2000);
});

test('FactStore: a fact removed from the JSON file is not revived by the SQLite index', () => {
    const file = path.join(tmpDir, 'facts.json');
    const keep = { id: 'fact_1', category: 'General', fact: 'Lance studies computer science' };
    const spam = { id: 'fact_2', category: 'General', fact: 'Lance is testing' };
    fs.writeFileSync(file, JSON.stringify([keep, spam]));
    const before = new FactStore(file);
    assert.equal(before.search('testing').length, 1);

    fs.writeFileSync(file, JSON.stringify([keep]));
    const store = new FactStore(file);
    assert.deepEqual(store.search('testing'), []);
    assert.deepEqual(store.search('science').map(f => f.id), ['fact_1']);
    store.sqlite.db?.close();
});
