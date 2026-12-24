process.env.TZ = 'UTC';
process.env.ZENBOT_NO_FILE_LOG = '1';

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
    DEFAULT_TIMEZONE,
    zonedParts,
    zonedToMs,
    parseClock,
    parseWindow,
    isInWindow
} = require('../src/utils/zonedTime');

test('DEFAULT_TIMEZONE is Asia/Manila', () => {
    assert.equal(DEFAULT_TIMEZONE, 'Asia/Manila');
});

test('Manila round trip and invalid timezone fallback', () => {
    const ms = zonedToMs({ year: 2026, month: 1, day: 5, hour: 8, minute: 30 }, 'Asia/Manila');
    assert.equal(ms, Date.UTC(2026, 0, 5, 0, 30));

    const parts = zonedParts(ms, 'Asia/Manila');
    assert.deepEqual(parts, {
        year: 2026,
        month: 1,
        day: 5,
        hour: 8,
        minute: 30,
        weekday: 1,
        dateKey: '2026-01-05'
    });

    const fallbackParts = zonedParts(ms, 'Invalid/Not_A_Zone');
    assert.deepEqual(fallbackParts, parts);

    const fallbackMs = zonedToMs({ year: 2026, month: 1, day: 5, hour: 8, minute: 30 }, 'Invalid/Not_A_Zone');
    assert.equal(fallbackMs, ms);
});

test('day 32 of January rolls over to 1 February', () => {
    const ms = zonedToMs({ year: 2026, month: 1, day: 32, hour: 9, minute: 0 }, 'Asia/Manila');
    const parts = zonedParts(ms, 'Asia/Manila');
    assert.equal(parts.year, 2026);
    assert.equal(parts.month, 2);
    assert.equal(parts.day, 1);
    assert.equal(parts.hour, 9);
    assert.equal(parts.minute, 0);
    assert.equal(parts.dateKey, '2026-02-01');
});

test('America/New_York DST transitions (spring forward and fall back)', () => {
    // Spring forward: 2026-03-08 02:00 EST -> 03:00 EDT
    const beforeSpring = zonedToMs({ year: 2026, month: 3, day: 8, hour: 1, minute: 30 }, 'America/New_York');
    assert.equal(beforeSpring, Date.UTC(2026, 2, 8, 6, 30));
    const afterSpring = zonedToMs({ year: 2026, month: 3, day: 8, hour: 3, minute: 30 }, 'America/New_York');
    assert.equal(afterSpring, Date.UTC(2026, 2, 8, 7, 30));

    assert.deepEqual(zonedParts(beforeSpring, 'America/New_York'), {
        year: 2026,
        month: 3,
        day: 8,
        hour: 1,
        minute: 30,
        weekday: 0,
        dateKey: '2026-03-08'
    });
    assert.deepEqual(zonedParts(afterSpring, 'America/New_York'), {
        year: 2026,
        month: 3,
        day: 8,
        hour: 3,
        minute: 30,
        weekday: 0,
        dateKey: '2026-03-08'
    });

    // Fall back: 2026-11-01 02:00 EDT -> 01:00 EST
    const beforeFall = zonedToMs({ year: 2026, month: 10, day: 31, hour: 12, minute: 0 }, 'America/New_York');
    assert.equal(beforeFall, Date.UTC(2026, 9, 31, 16, 0));
    const afterFall = zonedToMs({ year: 2026, month: 11, day: 2, hour: 12, minute: 0 }, 'America/New_York');
    assert.equal(afterFall, Date.UTC(2026, 10, 2, 17, 0));

    assert.equal(zonedParts(beforeFall, 'America/New_York').dateKey, '2026-10-31');
    assert.equal(zonedParts(beforeFall, 'America/New_York').hour, 12);
    assert.equal(zonedParts(afterFall, 'America/New_York').dateKey, '2026-11-02');
    assert.equal(zonedParts(afterFall, 'America/New_York').hour, 12);
});

test('parseClock parses valid HH:MM and rejects invalid inputs', () => {
    assert.equal(parseClock('23:00'), 1380);
    assert.equal(parseClock('00:00'), 0);
    assert.equal(parseClock('07:05'), 425);
    assert.equal(parseClock('24:00'), null);
    assert.equal(parseClock('12:60'), null);
    assert.equal(parseClock('abc'), null);
    assert.equal(parseClock(''), null);
    assert.equal(parseClock(null), null);
});

test('parseWindow parses valid windows and rejects off/malformed/equal', () => {
    assert.deepEqual(parseWindow('23:00-07:00'), { start: 1380, end: 420 });
    assert.deepEqual(parseWindow('09:00-17:00'), { start: 540, end: 1020 });
    assert.equal(parseWindow('off'), null);
    assert.equal(parseWindow('OFF'), null);
    assert.equal(parseWindow(''), null);
    assert.equal(parseWindow('bad'), null);
    assert.equal(parseWindow('08:00-08:00'), null);
    assert.equal(parseWindow(null), null);
});

test('isInWindow handles midnight crossing, same-day windows, and null window', () => {
    const quiet = parseWindow('23:00-07:00');
    const pht = (day, hour, minute = 0) => Date.UTC(2026, 0, day, hour - 8, minute);

    assert.equal(isInWindow(pht(5, 23, 0), quiet, 'Asia/Manila'), true);
    assert.equal(isInWindow(pht(6, 2, 0), quiet, 'Asia/Manila'), true);
    assert.equal(isInWindow(pht(6, 6, 59), quiet, 'Asia/Manila'), true);
    assert.equal(isInWindow(pht(6, 7, 0), quiet, 'Asia/Manila'), false);
    assert.equal(isInWindow(pht(5, 22, 59), quiet, 'Asia/Manila'), false);

    const work = parseWindow('09:00-17:00');
    assert.equal(isInWindow(pht(5, 9, 0), work, 'Asia/Manila'), true);
    assert.equal(isInWindow(pht(5, 16, 59), work, 'Asia/Manila'), true);
    assert.equal(isInWindow(pht(5, 17, 0), work, 'Asia/Manila'), false);
    assert.equal(isInWindow(pht(5, 8, 59), work, 'Asia/Manila'), false);

    assert.equal(isInWindow(pht(5, 23, 30), null, 'Asia/Manila'), false);
});
