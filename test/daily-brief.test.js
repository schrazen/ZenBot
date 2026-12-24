process.env.TZ = 'UTC';
process.env.ZENBOT_NO_FILE_LOG = '1';

'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');

const DailyStore = require('../src/core/dailyStore');
const NotifyService = require('../src/core/notifyService');
const DailyBriefService = require('../src/services/dailyBriefService');

const realFetch = global.fetch;
after(() => { global.fetch = realFetch; });

const MINUTE = 60 * 1000;
const pht = (day, hour, minute = 0) => Date.UTC(2026, 0, day, hour - 8, minute);

function makeStack(t, configOverrides = {}) {
    const store = new DailyStore(path.join(os.tmpdir(), 'zen-brief-test'));
    assert.equal(store.isReady(), true);
    assert.equal(store.dbPath, ':memory:');
    t.after(() => store.close());

    const delivered = [];
    const fetchState = { calls: 0, fail: false, temp: 31 };
    global.fetch = async () => {
        fetchState.calls += 1;
        if (fetchState.fail) throw new Error('Network down');
        return {
            ok: true,
            json: async () => ({
                current: { time: '2026-01-05T10:00', temperature_2m: fetchState.temp, precipitation: 0 },
                hourly: {
                    time: ['2026-01-05T10:00', '2026-01-05T11:00'],
                    precipitation_probability: [10, 40]
                }
            })
        };
    };

    const config = {
        ownerTimezone: 'Asia/Manila',
        quietHours: '23:00-07:00',
        deployment: { isCloud: false },
        security: { ownerId: 'owner' },
        runtime: {},
        ...configOverrides
    };
    const client = {
        users: {
            fetch: async () => ({
                send: async (payload) => {
                    delivered.push(payload);
                    return { id: `brief_msg_${delivered.length}` };
                }
            })
        }
    };
    const notify = new NotifyService({ config, client, dailyStore: store });
    const brief = new DailyBriefService({ config, dailyStore: store, notifyService: notify, client });
    return { store, notify, brief, delivered, fetchState };
}

test('catch-up morning brief sends once at 10:00 and later ticks skip build and fetch', async (t) => {
    const { brief, delivered, fetchState } = makeStack(t);

    await brief.tick(pht(5, 10, 0));
    assert.equal(delivered.length, 1);
    assert.equal(fetchState.calls, 1);

    await brief.tick(pht(5, 10, 1));
    await brief.tick(pht(5, 11, 0));
    assert.equal(delivered.length, 1);
    assert.equal(fetchState.calls, 1);
});

test('no morning brief at 16:00 and quiet hours build nothing', async (t) => {
    const s1 = makeStack(t);
    await s1.brief.tick(pht(5, 16, 0));
    assert.equal(s1.delivered.length, 0);
    assert.equal(s1.fetchState.calls, 0);

    const s2 = makeStack(t, { quietHours: '08:00-12:00' });
    await s2.brief.tick(pht(5, 10, 0));
    assert.equal(s2.delivered.length, 0);
    assert.equal(s2.fetchState.calls, 0);
});

test('2-hour heartbeat gap at 19:00 sends return brief while 10-minute gap does not', async (t) => {
    const { brief, delivered } = makeStack(t);

    await brief.tick(pht(5, 16, 30));
    assert.equal(delivered.length, 0);

    await brief.tick(pht(5, 16, 40));
    assert.equal(delivered.length, 0);

    await brief.tick(pht(5, 19, 0));
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].embeds[0].toJSON().title, /While You Were Out/i);
});

test('overnight gap at 09:00 sends only the morning brief', async (t) => {
    const { store, brief, delivered } = makeStack(t);
    store.updateSensorState('bot_heartbeat', { lastRunAt: pht(4, 22, 0) });

    await brief.tick(pht(5, 9, 0));
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].embeds[0].toJSON().title, 'JARVIS Daily Brief');
});

test('cloud mode ignores heartbeat gaps', async (t) => {
    const { store, brief, delivered } = makeStack(t, { deployment: { isCloud: true } });
    store.updateSensorState('bot_heartbeat', { lastRunAt: pht(5, 16, 0) });

    await brief.tick(pht(5, 19, 0));
    assert.equal(delivered.length, 0);
});

test('commitments display what instead of ID, with overdue items first and marked ⚠️', async (t) => {
    const { store, brief } = makeStack(t);
    const now = pht(5, 10, 0);
    const upcoming = store.addCommitment({ what: 'Upcoming presentation', dueAt: pht(5, 15, 0) });
    const overdue = store.addCommitment({ what: 'Overdue invoice', dueAt: pht(5, 8, 0) });

    const payload = await brief.buildBriefPayload(now);
    const field = payload.embeds[0].toJSON().fields.find(f => /Commitments/i.test(f.name));
    assert.ok(field);
    assert.match(field.value, /Overdue invoice/);
    assert.match(field.value, /Upcoming presentation/);
    assert.ok(!field.value.includes(overdue.id));
    assert.ok(!field.value.includes(upcoming.id));
    assert.match(field.value, /⚠️/);
    assert.ok(field.value.indexOf('Overdue invoice') < field.value.indexOf('Upcoming presentation'));
});

test('weather caches for 15 minutes and failed fetch preserves last known value', async (t) => {
    const { store, brief, fetchState } = makeStack(t);
    const t0 = pht(5, 10, 0);

    const w1 = await brief.fetchPasigWeather(t0);
    assert.equal(w1.ok, true);
    assert.equal(w1.tempC, 31);
    assert.equal(fetchState.calls, 1);

    const stateAfterSuccess = store.getSensorState('open_meteo_pasig');
    assert.ok(stateAfterSuccess.last_value);
    assert.equal(JSON.parse(stateAfterSuccess.last_value).tempC, 31);

    // 5 minutes later: uses in-memory cache
    const w2 = await brief.fetchPasigWeather(t0 + 5 * MINUTE);
    assert.equal(w2.tempC, 31);
    assert.equal(fetchState.calls, 1);

    // 16 minutes later: fetch fails, keeps 31°C fallback and does not overwrite last_value
    fetchState.fail = true;
    const w3 = await brief.fetchPasigWeather(t0 + 16 * MINUTE);
    assert.equal(w3.ok, false);
    assert.equal(w3.tempC, 31);
    assert.match(w3.summary, /31°C/);
    assert.equal(fetchState.calls, 2);

    const stateAfterFail = store.getSensorState('open_meteo_pasig');
    assert.equal(JSON.parse(stateAfterFail.last_value).tempC, 31);
});
