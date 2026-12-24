const DEFAULT_TIMEZONE = 'Asia/Manila';

function _resolveTimeZone(timeZone) {
    const candidate = typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : DEFAULT_TIMEZONE;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: candidate }).format(0);
        return candidate;
    } catch (e) {
        return DEFAULT_TIMEZONE;
    }
}

function _formatParts(ms, timeZone) {
    const tz = _resolveTimeZone(timeZone);
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23'
    });
    const map = {};
    for (const part of formatter.formatToParts(new Date(ms))) {
        if (part.type !== 'literal') {
            map[part.type] = Number(part.value);
        }
    }
    return {
        year: map.year,
        month: map.month,
        day: map.day,
        hour: map.hour === 24 ? 0 : map.hour,
        minute: map.minute,
        second: map.second
    };
}

function zonedParts(ms, timeZone = DEFAULT_TIMEZONE) {
    const p = _formatParts(ms, timeZone);
    const weekday = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
    const dateKey = `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
    return {
        year: p.year,
        month: p.month,
        day: p.day,
        hour: p.hour,
        minute: p.minute,
        weekday,
        dateKey
    };
}

function _offsetAt(ms, timeZone) {
    const p = _formatParts(ms, timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return asUtc - Math.floor(ms / 1000) * 1000;
}

function zonedToMs({ year, month, day, hour = 0, minute = 0 } = {}, timeZone = DEFAULT_TIMEZONE) {
    const tz = _resolveTimeZone(timeZone);
    const naive = Date.UTC(year, month - 1, day, hour, minute);
    let guess = naive;
    for (let i = 0; i < 2; i++) {
        guess = naive - _offsetAt(guess, tz);
    }
    return guess;
}

function parseClock(value) {
    if (typeof value !== 'string') return null;
    const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
    if (!match) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    return hour * 60 + minute;
}

function parseWindow(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.toLowerCase() === 'off') return null;
    const pieces = trimmed.split('-');
    if (pieces.length !== 2) return null;
    const start = parseClock(pieces[0]);
    const end = parseClock(pieces[1]);
    if (start === null || end === null || start === end) return null;
    return { start, end };
}

function isInWindow(ms, window, timeZone = DEFAULT_TIMEZONE) {
    if (!window) return false;
    const parts = zonedParts(ms, timeZone);
    const minutes = parts.hour * 60 + parts.minute;
    const { start, end } = window;
    if (start === end) return false;
    if (start < end) {
        return minutes >= start && minutes < end;
    }
    return minutes >= start || minutes < end;
}

module.exports = {
    DEFAULT_TIMEZONE,
    zonedParts,
    zonedToMs,
    parseClock,
    parseWindow,
    isInWindow
};
