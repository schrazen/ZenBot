const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const logger = require('../utils/logger');

const DEFAULT_TIMEZONE = 'Asia/Manila';

function pad2(value) {
    return String(value).padStart(2, '0');
}

function hasOwn(obj, key) {
    return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function pickField(data, snakeKey, camelKey, fallback) {
    if (data) {
        if (hasOwn(data, snakeKey) && data[snakeKey] !== undefined) return data[snakeKey];
        if (camelKey && hasOwn(data, camelKey) && data[camelKey] !== undefined) return data[camelKey];
    }
    return fallback;
}

function toTimestamp(value, fallback = null) {
    if (value === undefined || value === null || value === '') return fallback;
    if (value instanceof Date) {
        const ms = value.getTime();
        return Number.isFinite(ms) ? ms : fallback;
    }
    if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : fallback;
    const str = String(value).trim();
    if (/^-?\d+$/.test(str)) {
        const num = Number(str);
        return Number.isFinite(num) ? Math.trunc(num) : fallback;
    }
    const parsed = Date.parse(str);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function toInt(value, fallback) {
    const num = Number(value);
    return Number.isFinite(num) ? Math.trunc(num) : fallback;
}

function toFlag(value, fallback = 0) {
    if (value === undefined || value === null) return fallback;
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (['0', 'false', 'no', 'off', ''].includes(normalized)) return 0;
        if (['1', 'true', 'yes', 'on'].includes(normalized)) return 1;
    }
    return value ? 1 : 0;
}

function normalizeDaysOfWeek(value) {
    if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean).join(',') || '*';
    if (value === undefined || value === null) return '*';
    const str = String(value).trim();
    return str || '*';
}

function normalizeNullableText(value) {
    if (value === undefined || value === null) return null;
    return String(value);
}

function generateId(prefix) {
    return `${prefix}_${crypto.randomUUID()}`;
}

function parseDateStr(dateStr) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || ''));
    if (!match) return null;
    return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function formatDateStr(year, month, day) {
    return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
}

function shiftDateStr(dateStr, days) {
    const parsed = parseDateStr(dateStr);
    if (!parsed) return null;
    const date = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day));
    date.setUTCDate(date.getUTCDate() + days);
    return formatDateStr(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

function getWeekdayForDateStr(dateStr) {
    const parsed = parseDateStr(dateStr);
    if (!parsed) return null;
    return new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day)).getUTCDay();
}

function getZonedParts(nowMs, rawTimezone) {
    const ms = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const date = new Date(ms);
    const requested = typeof rawTimezone === 'string' && rawTimezone.trim()
        ? rawTimezone.trim()
        : DEFAULT_TIMEZONE;
    const options = {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    };

    let formatter;
    try {
        formatter = new Intl.DateTimeFormat('en-US', { ...options, timeZone: requested });
    } catch (err) {
        formatter = new Intl.DateTimeFormat('en-US', { ...options, timeZone: DEFAULT_TIMEZONE });
    }

    const parts = formatter.formatToParts(date);
    const lookup = {};
    for (const part of parts) {
        if (part.type !== 'literal') lookup[part.type] = part.value;
    }

    const year = Number(lookup.year);
    const month = Number(lookup.month);
    const day = Number(lookup.day);
    let hour = Number(lookup.hour);
    const minute = Number(lookup.minute);
    if (hour === 24) hour = 0;

    const dateStr = formatDateStr(year, month, day);
    return {
        dateStr,
        hour,
        minute,
        weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay()
    };
}

/**
 * Returns the YYYY-MM-DD key for the currently active reset cycle of a routine.
 * Before the routine's reset time, the active cycle belongs to the previous local date.
 */
function getCycleKey(routine, nowMs = Date.now()) {
    const r = routine || {};
    const timezone = pickField(r, 'timezone', 'timeZone', DEFAULT_TIMEZONE);
    const resetHour = toInt(pickField(r, 'reset_hour', 'resetHour', 4), 4);
    const resetMinute = toInt(pickField(r, 'reset_minute', 'resetMinute', 0), 0);

    const parts = getZonedParts(nowMs, timezone);
    const beforeReset = parts.hour < resetHour
        || (parts.hour === resetHour && parts.minute < resetMinute);

    if (beforeReset) {
        return shiftDateStr(parts.dateStr, -1) || parts.dateStr;
    }
    return parts.dateStr;
}

function isActiveDayForCycle(routine, cycleDateStr) {
    const r = routine || {};
    const raw = pickField(r, 'days_of_week', 'daysOfWeek', '*');
    const normalized = normalizeDaysOfWeek(raw);
    if (normalized === '*') return true;

    const weekday = getWeekdayForDateStr(cycleDateStr);
    if (weekday === null) return false;

    const days = normalized
        .split(',')
        .map(token => token.trim())
        .filter(Boolean)
        .map(token => Number(token));
    return days.includes(weekday);
}

function getPreviousActiveCycleDate(routine, cycleDateStr) {
    for (let offset = 1; offset <= 7; offset++) {
        const candidate = shiftDateStr(cycleDateStr, -offset);
        if (!candidate) return null;
        if (isActiveDayForCycle(routine, candidate)) return candidate;
    }
    return null;
}

function serializeSensorValue(value) {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value);
    } catch (err) {
        return String(value);
    }
}

class DailyStore {
    constructor(baseDir) {
        let resolvedBase = baseDir;
        if (resolvedBase && typeof resolvedBase === 'object') {
            resolvedBase = resolvedBase.baseDir ?? resolvedBase.dir ?? resolvedBase.path;
        }

        if (resolvedBase === ':memory:') {
            this.baseDir = null;
            this.useInMemory = true;
            this.dbPath = ':memory:';
        } else {
            this.baseDir = path.resolve(resolvedBase || path.join(__dirname, '../../data'));
            this.useInMemory = this._isTempPath(this.baseDir);
            this.dbPath = this.useInMemory
                ? ':memory:'
                : path.join(this.baseDir, 'zenbot_memory.sqlite');
        }

        this.db = null;
        this.ready = false;
        this._init();
    }

    _isTempPath(targetDir) {
        const normTarget = path.resolve(targetDir).toLowerCase();
        const normTmp = path.resolve(os.tmpdir()).toLowerCase();
        return normTarget === normTmp || normTarget.startsWith(normTmp + path.sep);
    }

    _init() {
        try {
            if (!this.useInMemory && !fs.existsSync(this.baseDir)) {
                fs.mkdirSync(this.baseDir, { recursive: true });
            }

            this.db = new DatabaseSync(this.dbPath);
            if (!this.useInMemory) {
                this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;');
            }

            this.db.exec(`
                CREATE TABLE IF NOT EXISTS routines (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    category TEXT NOT NULL,
                    reset_hour INTEGER NOT NULL DEFAULT 4,
                    reset_minute INTEGER NOT NULL DEFAULT 0,
                    timezone TEXT NOT NULL DEFAULT 'Asia/Manila',
                    days_of_week TEXT DEFAULT '*',
                    notes TEXT,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    last_completed_cycle TEXT,
                    last_completed_at INTEGER,
                    streak INTEGER NOT NULL DEFAULT 0,
                    snoozed_until INTEGER DEFAULT 0,
                    created_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS vip_contacts (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    source TEXT NOT NULL,
                    discord_user_id TEXT,
                    channel_id TEXT,
                    nudge_delay_mins INTEGER NOT NULL DEFAULT 45,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    created_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS unanswered_messages (
                    id TEXT PRIMARY KEY,
                    source TEXT NOT NULL,
                    sender_name TEXT NOT NULL,
                    sender_id TEXT,
                    channel_id TEXT,
                    channel_name TEXT,
                    message_id TEXT,
                    snippet TEXT,
                    received_at INTEGER NOT NULL,
                    nudge_at INTEGER NOT NULL,
                    status TEXT NOT NULL DEFAULT 'pending',
                    reminded_count INTEGER NOT NULL DEFAULT 0,
                    snoozed_until INTEGER DEFAULT 0,
                    updated_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS commitments (
                    id TEXT PRIMARY KEY,
                    what TEXT NOT NULL,
                    due_at INTEGER,
                    source TEXT NOT NULL DEFAULT 'dm',
                    origin TEXT NOT NULL DEFAULT 'discord_dm',
                    sensitivity TEXT NOT NULL DEFAULT 'private',
                    tainted INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL DEFAULT 'open',
                    snoozed_until INTEGER DEFAULT 0,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS deliveries (
                    id TEXT PRIMARY KEY,
                    dedupe_key TEXT UNIQUE NOT NULL,
                    category TEXT NOT NULL,
                    target_id TEXT,
                    message_id TEXT,
                    sent_at INTEGER NOT NULL,
                    user_action TEXT,
                    acted_at INTEGER
                );

                CREATE TABLE IF NOT EXISTS sensor_state (
                    sensor_id TEXT PRIMARY KEY,
                    last_run_at INTEGER,
                    last_success_at INTEGER,
                    last_error TEXT,
                    last_value TEXT
                );

                CREATE INDEX IF NOT EXISTS idx_routines_enabled ON routines(enabled);
                CREATE INDEX IF NOT EXISTS idx_vip_contacts_source ON vip_contacts(source);
                CREATE INDEX IF NOT EXISTS idx_unanswered_status ON unanswered_messages(status, nudge_at);
                CREATE INDEX IF NOT EXISTS idx_unanswered_channel ON unanswered_messages(channel_id, status);
                CREATE INDEX IF NOT EXISTS idx_commitments_status ON commitments(status);
                CREATE INDEX IF NOT EXISTS idx_deliveries_category ON deliveries(category);
            `);
            this._migrate();
            this.ready = true;
        } catch (err) {
            logger.warn(`DailyStore unavailable: ${err.message}`);
            try {
                if (this.db) this.db.close();
            } catch (closeErr) {}
            this.db = null;
            this.ready = false;
        }
    }

    isReady() {
        return Boolean(this.ready && this.db);
    }

    _migrate() {
        if (!this.db) return;
        try {
            const deliveryCols = this.db.prepare('PRAGMA table_info(deliveries)').all();
            if (!deliveryCols.some(c => c.name === 'message_id')) {
                this.db.exec('ALTER TABLE deliveries ADD COLUMN message_id TEXT');
            }
            this.db.exec('CREATE INDEX IF NOT EXISTS idx_deliveries_message_id ON deliveries(message_id)');
        } catch (e) {}

        try {
            const commitmentCols = this.db.prepare('PRAGMA table_info(commitments)').all();
            if (!commitmentCols.some(c => c.name === 'snoozed_until')) {
                this.db.exec('ALTER TABLE commitments ADD COLUMN snoozed_until INTEGER DEFAULT 0');
            }
        } catch (e) {}
    }

    _getRoutine(id) {
        if (!this.isReady()) return null;
        return this.db.prepare('SELECT * FROM routines WHERE id = ?').get(id) || null;
    }

    seedDefaultRoutinesIfEmpty() {
        if (!this.isReady()) return 0;
        const countRow = this.db.prepare('SELECT COUNT(*) AS count FROM routines').get();
        if (Number(countRow?.count || 0) > 0) return 0;

        const now = Date.now();
        const defaults = [
            {
                id: 'ojt_daily',
                name: 'OJT Tracker (ojtracker)',
                category: 'ojt',
                reset_hour: 0,
                reset_minute: 0,
                timezone: 'Asia/Manila',
                days_of_week: '1,2,3,4,5',
                enabled: 1,
                created_at: now
            },
            {
                id: 'genshin_daily',
                name: 'Genshin Impact Dailies / Resin',
                category: 'game',
                reset_hour: 4,
                reset_minute: 0,
                timezone: 'Asia/Manila',
                days_of_week: '*',
                enabled: 1,
                created_at: now
            },
            {
                id: 'mcoc_daily',
                name: 'MCOC Daily Check-in / Energy',
                category: 'game',
                reset_hour: 8,
                reset_minute: 0,
                timezone: 'Asia/Manila',
                days_of_week: '*',
                enabled: 1,
                created_at: now
            },
            {
                id: 'silver_palace_daily',
                name: 'Silver Palace Daily Check-in',
                category: 'game',
                reset_hour: 4,
                reset_minute: 0,
                timezone: 'Asia/Manila',
                days_of_week: '*',
                enabled: 1,
                created_at: now
            }
        ];

        let inserted = 0;
        for (const routine of defaults) {
            this.upsertRoutine(routine);
            inserted++;
        }
        return inserted;
    }

    listRoutines({ includeDisabled = false } = {}) {
        if (!this.isReady()) return [];
        const sql = includeDisabled
            ? 'SELECT * FROM routines ORDER BY created_at ASC, rowid ASC'
            : 'SELECT * FROM routines WHERE enabled = 1 ORDER BY created_at ASC, rowid ASC';
        return this.db.prepare(sql).all();
    }

    upsertRoutine(data = {}) {
        if (!this.isReady()) return null;
        const existing = data.id ? this._getRoutine(data.id) : null;
        const id = data.id ? String(data.id) : generateId('routine');
        const now = Date.now();

        const name = pickField(data, 'name', null, existing?.name);
        if (name === undefined || name === null || String(name).trim() === '') {
            throw new Error('Routine name is required');
        }

        const record = {
            id,
            name: String(name),
            category: String(pickField(data, 'category', null, existing?.category ?? 'general')),
            reset_hour: toInt(pickField(data, 'reset_hour', 'resetHour', existing?.reset_hour ?? 4), 4),
            reset_minute: toInt(pickField(data, 'reset_minute', 'resetMinute', existing?.reset_minute ?? 0), 0),
            timezone: String(pickField(data, 'timezone', 'timeZone', existing?.timezone ?? DEFAULT_TIMEZONE) || DEFAULT_TIMEZONE),
            days_of_week: normalizeDaysOfWeek(pickField(data, 'days_of_week', 'daysOfWeek', existing?.days_of_week ?? '*')),
            notes: normalizeNullableText(pickField(data, 'notes', null, existing?.notes ?? null)),
            enabled: toFlag(pickField(data, 'enabled', null, existing?.enabled ?? 1), 1),
            last_completed_cycle: normalizeNullableText(pickField(data, 'last_completed_cycle', 'lastCompletedCycle', existing?.last_completed_cycle ?? null)),
            last_completed_at: toTimestamp(pickField(data, 'last_completed_at', 'lastCompletedAt', existing?.last_completed_at ?? null), null),
            streak: toInt(pickField(data, 'streak', null, existing?.streak ?? 0), 0),
            snoozed_until: toTimestamp(pickField(data, 'snoozed_until', 'snoozedUntil', existing?.snoozed_until ?? 0), 0),
            created_at: toTimestamp(pickField(data, 'created_at', 'createdAt', existing?.created_at ?? now), now)
        };

        this.db.prepare(`
            INSERT INTO routines (
                id, name, category, reset_hour, reset_minute, timezone, days_of_week,
                notes, enabled, last_completed_cycle, last_completed_at, streak,
                snoozed_until, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                category = excluded.category,
                reset_hour = excluded.reset_hour,
                reset_minute = excluded.reset_minute,
                timezone = excluded.timezone,
                days_of_week = excluded.days_of_week,
                notes = excluded.notes,
                enabled = excluded.enabled,
                last_completed_cycle = excluded.last_completed_cycle,
                last_completed_at = excluded.last_completed_at,
                streak = excluded.streak,
                snoozed_until = excluded.snoozed_until
        `).run(
            record.id,
            record.name,
            record.category,
            record.reset_hour,
            record.reset_minute,
            record.timezone,
            record.days_of_week,
            record.notes,
            record.enabled,
            record.last_completed_cycle,
            record.last_completed_at,
            record.streak,
            record.snoozed_until,
            record.created_at
        );

        return this._getRoutine(id);
    }

    deleteRoutine(id) {
        if (!this.isReady() || !id) return false;
        const result = this.db.prepare('DELETE FROM routines WHERE id = ?').run(id);
        return Number(result.changes || 0) > 0;
    }

    toggleRoutine(id, enabled) {
        if (!this.isReady() || !id) return null;
        const existing = this._getRoutine(id);
        if (!existing) return null;
        const next = enabled === undefined ? (existing.enabled ? 0 : 1) : toFlag(enabled, 0);
        this.db.prepare('UPDATE routines SET enabled = ? WHERE id = ?').run(next, id);
        return this._getRoutine(id);
    }

    snoozeRoutine(id, durationMs, nowMs = Date.now()) {
        if (!this.isReady() || !id) return null;
        const existing = this._getRoutine(id);
        if (!existing) return null;
        const until = Number(nowMs) + Number(durationMs || 0);
        this.db.prepare('UPDATE routines SET snoozed_until = ? WHERE id = ?').run(until, id);
        return this._getRoutine(id);
    }

    getPendingRoutinesForNow(nowMs = Date.now()) {
        if (!this.isReady()) return [];
        const routines = this.db.prepare('SELECT * FROM routines WHERE enabled = 1 ORDER BY created_at ASC, rowid ASC').all();
        const pending = [];

        for (const routine of routines) {
            const cycleKey = getCycleKey(routine, nowMs);
            if (!isActiveDayForCycle(routine, cycleKey)) continue;
            if (routine.last_completed_cycle === cycleKey) continue;

            const snoozedUntil = Number(routine.snoozed_until) || 0;
            if (snoozedUntil > nowMs) continue;

            pending.push(routine);
        }
        return pending;
    }

    completeRoutine(id, nowMs = Date.now()) {
        if (!this.isReady() || !id) return null;
        const routine = this._getRoutine(id);
        if (!routine) return null;

        const cycleKey = getCycleKey(routine, nowMs);
        if (routine.last_completed_cycle === cycleKey) {
            return routine;
        }

        const previousActiveCycle = getPreviousActiveCycleDate(routine, cycleKey);
        const currentStreak = Number(routine.streak) || 0;
        const streak = previousActiveCycle && routine.last_completed_cycle === previousActiveCycle && currentStreak > 0
            ? currentStreak + 1
            : 1;

        this.db.prepare(`
            UPDATE routines
            SET last_completed_cycle = ?,
                last_completed_at = ?,
                streak = ?,
                snoozed_until = 0
            WHERE id = ?
        `).run(cycleKey, nowMs, streak, id);

        return this._getRoutine(id);
    }

    _getVipContact(id) {
        if (!this.isReady()) return null;
        return this.db.prepare('SELECT * FROM vip_contacts WHERE id = ?').get(id) || null;
    }

    upsertVipContact(data = {}) {
        if (!this.isReady()) return null;
        const existing = data.id ? this._getVipContact(data.id) : null;
        const id = data.id ? String(data.id) : generateId('vip');
        const now = Date.now();

        const name = pickField(data, 'name', null, existing?.name);
        if (name === undefined || name === null || String(name).trim() === '') {
            throw new Error('VIP contact name is required');
        }

        const record = {
            id,
            name: String(name).trim(),
            source: String(pickField(data, 'source', null, existing?.source ?? 'discord')),
            discord_user_id: normalizeNullableText(pickField(data, 'discord_user_id', 'discordUserId', existing?.discord_user_id ?? null)),
            channel_id: normalizeNullableText(pickField(data, 'channel_id', 'channelId', existing?.channel_id ?? null)),
            nudge_delay_mins: toInt(pickField(data, 'nudge_delay_mins', 'nudgeDelayMins', existing?.nudge_delay_mins ?? 45), 45),
            enabled: toFlag(pickField(data, 'enabled', null, existing?.enabled ?? 1), 1),
            created_at: toTimestamp(pickField(data, 'created_at', 'createdAt', existing?.created_at ?? now), now)
        };

        this.db.prepare(`
            INSERT INTO vip_contacts (
                id, name, source, discord_user_id, channel_id, nudge_delay_mins, enabled, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                source = excluded.source,
                discord_user_id = excluded.discord_user_id,
                channel_id = excluded.channel_id,
                nudge_delay_mins = excluded.nudge_delay_mins,
                enabled = excluded.enabled
        `).run(
            record.id,
            record.name,
            record.source,
            record.discord_user_id,
            record.channel_id,
            record.nudge_delay_mins,
            record.enabled,
            record.created_at
        );

        return this._getVipContact(id);
    }

    listVipContacts({ source, includeDisabled = false } = {}) {
        if (!this.isReady()) return [];
        const conditions = [];
        const params = [];
        if (source) {
            conditions.push('source = ?');
            params.push(source);
        }
        if (!includeDisabled) {
            conditions.push('enabled = 1');
        }
        const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
        return this.db.prepare(`SELECT * FROM vip_contacts ${where} ORDER BY created_at ASC, rowid ASC`).all(...params);
    }

    removeVipContact(id) {
        if (!this.isReady() || !id) return false;
        const result = this.db.prepare('DELETE FROM vip_contacts WHERE id = ?').run(id);
        return Number(result.changes || 0) > 0;
    }

    findVipContactByDiscord({ userId, username, channelId } = {}) {
        if (!this.isReady()) return null;

        if (userId !== undefined && userId !== null && String(userId).length > 0) {
            const row = this.db.prepare(
                'SELECT * FROM vip_contacts WHERE enabled = 1 AND discord_user_id = ? ORDER BY created_at ASC LIMIT 1'
            ).get(String(userId));
            if (row) return row;
        }

        if (channelId !== undefined && channelId !== null && String(channelId).length > 0) {
            const row = this.db.prepare(
                'SELECT * FROM vip_contacts WHERE enabled = 1 AND channel_id = ? ORDER BY created_at ASC LIMIT 1'
            ).get(String(channelId));
            if (row) return row;
        }

        if (username !== undefined && username !== null && String(username).trim().length > 0) {
            const row = this.db.prepare(
                'SELECT * FROM vip_contacts WHERE enabled = 1 AND LOWER(name) = LOWER(?) ORDER BY created_at ASC LIMIT 1'
            ).get(String(username).trim());
            if (row) return row;
        }

        return null;
    }

    findVipContactByName(source, name) {
        if (!this.isReady() || name === undefined || name === null) return null;
        const trimmedName = String(name).trim();
        if (!trimmedName) return null;

        if (source !== undefined && source !== null && String(source).trim() !== '') {
            const row = this.db.prepare(
                'SELECT * FROM vip_contacts WHERE source = ? AND LOWER(name) = LOWER(?) ORDER BY created_at ASC LIMIT 1'
            ).get(String(source), trimmedName);
            return row || null;
        }

        const row = this.db.prepare(
            'SELECT * FROM vip_contacts WHERE LOWER(name) = LOWER(?) ORDER BY created_at ASC LIMIT 1'
        ).get(trimmedName);
        return row || null;
    }

    _getUnanswered(id) {
        if (!this.isReady()) return null;
        return this.db.prepare('SELECT * FROM unanswered_messages WHERE id = ?').get(id) || null;
    }

    recordUnanswered(data = {}) {
        if (!this.isReady()) return null;
        const now = Date.now();
        const source = String(pickField(data, 'source', null, 'discord'));
        const senderName = pickField(data, 'sender_name', 'senderName', undefined);
        if (senderName === undefined || senderName === null || String(senderName).trim() === '') {
            throw new Error('Unanswered sender_name is required');
        }
        const senderNameStr = String(senderName).trim();
        const channelId = normalizeNullableText(pickField(data, 'channel_id', 'channelId', null));
        const messageId = normalizeNullableText(pickField(data, 'message_id', 'messageId', null));

        if (messageId !== null && messageId !== '') {
            const existing = this.db.prepare(`
                SELECT * FROM unanswered_messages
                WHERE status = 'pending'
                  AND source = ?
                  AND sender_name = ?
                  AND (channel_id = ? OR (channel_id IS NULL AND ? IS NULL))
                  AND message_id = ?
                ORDER BY received_at ASC
                LIMIT 1
            `).get(source, senderNameStr, channelId, channelId, messageId);
            if (existing) return existing;
        }

        const receivedAt = toTimestamp(pickField(data, 'received_at', 'receivedAt', undefined), now);
        const nudgeDelayMinsRaw = pickField(data, 'nudge_delay_mins', 'nudgeDelayMins', undefined);
        const nudgeDelayMins = Number.isFinite(Number(nudgeDelayMinsRaw)) ? Number(nudgeDelayMinsRaw) : 45;
        const explicitNudgeAt = pickField(data, 'nudge_at', 'nudgeAt', undefined);
        const nudgeAt = explicitNudgeAt !== undefined && explicitNudgeAt !== null
            ? toTimestamp(explicitNudgeAt, receivedAt + nudgeDelayMins * 60000)
            : receivedAt + nudgeDelayMins * 60000;
        const updatedAt = toTimestamp(pickField(data, 'updated_at', 'updatedAt', undefined), now);
        const id = data.id ? String(data.id) : generateId('unanswered');

        const record = {
            id,
            source,
            sender_name: senderNameStr,
            sender_id: normalizeNullableText(pickField(data, 'sender_id', 'senderId', null)),
            channel_id: channelId,
            channel_name: normalizeNullableText(pickField(data, 'channel_name', 'channelName', null)),
            message_id: messageId,
            snippet: normalizeNullableText(pickField(data, 'snippet', null, null)),
            received_at: receivedAt,
            nudge_at: nudgeAt,
            status: String(pickField(data, 'status', null, 'pending')),
            reminded_count: toInt(pickField(data, 'reminded_count', 'remindedCount', 0), 0),
            snoozed_until: toTimestamp(pickField(data, 'snoozed_until', 'snoozedUntil', 0), 0),
            updated_at: updatedAt
        };

        this.db.prepare(`
            INSERT INTO unanswered_messages (
                id, source, sender_name, sender_id, channel_id, channel_name, message_id,
                snippet, received_at, nudge_at, status, reminded_count, snoozed_until, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            record.id,
            record.source,
            record.sender_name,
            record.sender_id,
            record.channel_id,
            record.channel_name,
            record.message_id,
            record.snippet,
            record.received_at,
            record.nudge_at,
            record.status,
            record.reminded_count,
            record.snoozed_until,
            record.updated_at
        );

        return this._getUnanswered(id);
    }

    markChannelReplied(channelId, nowMs = Date.now()) {
        if (!this.isReady() || channelId === undefined || channelId === null) return 0;
        const result = this.db.prepare(`
            UPDATE unanswered_messages
            SET status = 'replied', updated_at = ?
            WHERE channel_id = ? AND status = 'pending'
        `).run(nowMs, String(channelId));
        return Number(result.changes || 0);
    }

    markUnansweredStatus(id, status, nowMs = Date.now()) {
        if (!this.isReady() || !id) return null;
        const existing = this._getUnanswered(id);
        if (!existing) return null;
        this.db.prepare('UPDATE unanswered_messages SET status = ?, updated_at = ? WHERE id = ?')
            .run(String(status), nowMs, id);
        return this._getUnanswered(id);
    }

    snoozeUnanswered(id, durationMs, nowMs = Date.now()) {
        if (!this.isReady() || !id) return null;
        const existing = this._getUnanswered(id);
        if (!existing) return null;
        const until = Number(nowMs) + Number(durationMs || 0);
        this.db.prepare('UPDATE unanswered_messages SET snoozed_until = ?, updated_at = ? WHERE id = ?')
            .run(until, nowMs, id);
        return this._getUnanswered(id);
    }

    getPendingUnanswered(nowMs = Date.now()) {
        if (!this.isReady()) return [];
        return this.db.prepare(`
            SELECT * FROM unanswered_messages
            WHERE status = 'pending'
              AND (snoozed_until IS NULL OR snoozed_until <= ?)
            ORDER BY received_at ASC, id ASC
        `).all(nowMs);
    }

    getDueUnanswered(nowMs = Date.now(), maxReminders = 3) {
        if (!this.isReady()) return [];
        return this.db.prepare(`
            SELECT * FROM unanswered_messages
            WHERE status = 'pending'
              AND reminded_count < ?
              AND nudge_at <= ?
              AND (snoozed_until IS NULL OR snoozed_until <= ?)
            ORDER BY nudge_at ASC, id ASC
        `).all(maxReminders, nowMs, nowMs);
    }

    markUnansweredReminded(id, nowMs = Date.now(), backoffMs = 4 * 60 * 60 * 1000) {
        if (!this.isReady() || !id) return null;
        const existing = this._getUnanswered(id);
        if (!existing) return null;
        const nextNudgeAt = nowMs + Math.max(60 * 1000, Number(backoffMs) || 4 * 60 * 60 * 1000);
        this.db.prepare(`
            UPDATE unanswered_messages
            SET reminded_count = reminded_count + 1,
                nudge_at = ?,
                updated_at = ?
            WHERE id = ?
        `).run(nextNudgeAt, nowMs, id);
        return this._getUnanswered(id);
    }

    _getCommitment(id) {
        if (!this.isReady()) return null;
        return this.db.prepare('SELECT * FROM commitments WHERE id = ?').get(id) || null;
    }

    addCommitment(data = {}) {
        if (!this.isReady()) return null;
        const what = pickField(data, 'what', null, undefined);
        if (what === undefined || what === null || String(what).trim() === '') {
            throw new Error('Commitment what is required');
        }

        const now = Date.now();
        const id = data.id ? String(data.id) : generateId('commit');
        const createdAt = toTimestamp(pickField(data, 'created_at', 'createdAt', undefined), now);
        const updatedAt = toTimestamp(pickField(data, 'updated_at', 'updatedAt', undefined), createdAt);
        const record = {
            id,
            what: String(what),
            due_at: toTimestamp(pickField(data, 'due_at', 'dueAt', undefined), null),
            source: String(pickField(data, 'source', null, 'dm')),
            origin: String(pickField(data, 'origin', null, 'discord_dm')),
            sensitivity: String(pickField(data, 'sensitivity', null, 'private')),
            tainted: toFlag(pickField(data, 'tainted', null, 0), 0),
            status: String(pickField(data, 'status', null, 'open')),
            created_at: createdAt,
            updated_at: updatedAt
        };

        this.db.prepare(`
            INSERT INTO commitments (
                id, what, due_at, source, origin, sensitivity, tainted, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            record.id,
            record.what,
            record.due_at,
            record.source,
            record.origin,
            record.sensitivity,
            record.tainted,
            record.status,
            record.created_at,
            record.updated_at
        );

        return this._getCommitment(id);
    }

    listOpenCommitments() {
        if (!this.isReady()) return [];
        return this.db.prepare(`
            SELECT * FROM commitments
            WHERE status = 'open'
            ORDER BY (due_at IS NULL) ASC, due_at ASC, created_at ASC, id ASC
        `).all();
    }

    completeCommitment(id, nowMs = Date.now()) {
        if (!this.isReady() || !id) return null;
        const existing = this._getCommitment(id);
        if (!existing) return null;
        this.db.prepare("UPDATE commitments SET status = 'done', updated_at = ? WHERE id = ?")
            .run(nowMs, id);
        return this._getCommitment(id);
    }

    snoozeCommitment(id, durationMs, nowMs = Date.now()) {
        if (!this.isReady() || !id) return null;
        const existing = this._getCommitment(id);
        if (!existing || existing.status !== 'open') return null;
        const until = Number(nowMs) + Number(durationMs || 0);
        this.db.prepare('UPDATE commitments SET snoozed_until = ?, updated_at = ? WHERE id = ?').run(until, nowMs, id);
        return this._getCommitment(id);
    }

    cancelCommitment(id, nowMs = Date.now()) {
        if (!this.isReady() || !id) return null;
        const existing = this._getCommitment(id);
        if (!existing || existing.status !== 'open') return null;
        this.db.prepare("UPDATE commitments SET status = 'cancelled', updated_at = ? WHERE id = ?").run(nowMs, id);
        return this._getCommitment(id);
    }

    findOpenCommitment(query) {
        if (!this.isReady() || query === undefined || query === null) return null;
        const q = String(query).trim();
        if (!q) return null;

        const exact = this.db.prepare("SELECT * FROM commitments WHERE id = ? AND status = 'open'").get(q);
        if (exact) return exact;

        const escaped = q.toLowerCase().replace(/[\\%_]/g, ch => `\\${ch}`);
        const pattern = `%${escaped}%`;
        const rows = this.db.prepare(
            "SELECT * FROM commitments WHERE status = 'open' AND LOWER(what) LIKE ? ESCAPE '\\'"
        ).all(pattern);
        if (rows.length === 1) return rows[0];
        return null;
    }

    recordDeliveryOnce(dedupeKey, category, targetId = null, nowMs = Date.now()) {
        if (!this.isReady()) return { inserted: false, id: null };
        const id = generateId('delivery');
        const result = this.db.prepare(`
            INSERT OR IGNORE INTO deliveries (id, dedupe_key, category, target_id, sent_at)
            VALUES (?, ?, ?, ?, ?)
        `).run(id, String(dedupeKey), String(category), normalizeNullableText(targetId), nowMs);

        if (Number(result.changes || 0) > 0) {
            return { inserted: true, id };
        }

        const existing = this.db.prepare('SELECT id FROM deliveries WHERE dedupe_key = ?').get(String(dedupeKey));
        return { inserted: false, id: existing?.id ?? null };
    }

    hasDelivery(dedupeKey) {
        if (!this.isReady() || dedupeKey === undefined || dedupeKey === null) return false;
        const row = this.db.prepare('SELECT 1 FROM deliveries WHERE dedupe_key = ?').get(String(dedupeKey));
        return Boolean(row);
    }

    recordDeliveryFeedback(idOrKey, action, nowMs = Date.now()) {
        if (!this.isReady() || idOrKey === undefined || idOrKey === null) return null;
        const lookup = String(idOrKey);
        const delivery = this.db.prepare(
            'SELECT * FROM deliveries WHERE id = ? OR dedupe_key = ? OR message_id = ? OR target_id = ? ORDER BY sent_at DESC LIMIT 1'
        ).get(lookup, lookup, lookup, lookup);
        if (!delivery) return null;

        this.db.prepare('UPDATE deliveries SET user_action = ?, acted_at = ? WHERE id = ?')
            .run(normalizeNullableText(action), nowMs, delivery.id);
        return this.db.prepare('SELECT * FROM deliveries WHERE id = ?').get(delivery.id) || null;
    }

    deleteDelivery(id) {
        if (!this.isReady() || !id) return false;
        const result = this.db.prepare('DELETE FROM deliveries WHERE id = ?').run(String(id));
        return Number(result.changes || 0) > 0;
    }

    setDeliveryMessageId(id, messageId) {
        if (!this.isReady() || !id || !messageId) return false;
        const result = this.db.prepare('UPDATE deliveries SET message_id = ? WHERE id = ?').run(String(messageId), String(id));
        return Number(result.changes || 0) > 0;
    }

    getDeliveryStats() {
        if (!this.isReady()) {
            return { total: 0, acted: 0, unacted: 0, byCategory: {}, byAction: {} };
        }

        const total = Number(this.db.prepare('SELECT COUNT(*) AS count FROM deliveries').get()?.count || 0);
        const acted = Number(
            this.db.prepare('SELECT COUNT(*) AS count FROM deliveries WHERE user_action IS NOT NULL').get()?.count || 0
        );

        const byCategory = {};
        for (const row of this.db.prepare(
            'SELECT category, COUNT(*) AS count FROM deliveries GROUP BY category ORDER BY category ASC'
        ).all()) {
            byCategory[row.category] = Number(row.count || 0);
        }

        const byAction = {};
        for (const row of this.db.prepare(
            "SELECT user_action AS action, COUNT(*) AS count FROM deliveries WHERE user_action IS NOT NULL GROUP BY user_action ORDER BY user_action ASC"
        ).all()) {
            byAction[row.action] = Number(row.count || 0);
        }

        return {
            total,
            acted,
            unacted: total - acted,
            byCategory,
            byAction
        };
    }

    _getSensorRow(sensorId) {
        if (!this.isReady()) return null;
        return this.db.prepare('SELECT * FROM sensor_state WHERE sensor_id = ?').get(String(sensorId)) || null;
    }

    updateSensorState(sensorId, { lastRunAt, lastSuccessAt, lastError, lastValue, ...rest } = {}) {
        if (!this.isReady() || sensorId === undefined || sensorId === null) return null;
        const id = String(sensorId);
        const existing = this._getSensorRow(id);
        const patch = { lastRunAt, lastSuccessAt, lastError, lastValue, ...rest };
        const current = {
            last_run_at: existing?.last_run_at ?? null,
            last_success_at: existing?.last_success_at ?? null,
            last_error: existing?.last_error ?? null,
            last_value: existing?.last_value ?? null
        };

        const runAtRaw = pickField(patch, 'last_run_at', 'lastRunAt', undefined);
        if (runAtRaw !== undefined) {
            current.last_run_at = toTimestamp(runAtRaw, current.last_run_at);
        }
        const successAtRaw = pickField(patch, 'last_success_at', 'lastSuccessAt', undefined);
        if (successAtRaw !== undefined) {
            current.last_success_at = toTimestamp(successAtRaw, current.last_success_at);
        }
        const errorRaw = pickField(patch, 'last_error', 'lastError', undefined);
        if (errorRaw !== undefined) {
            current.last_error = normalizeNullableText(errorRaw);
        }
        const valueRaw = pickField(patch, 'last_value', 'lastValue', undefined);
        if (valueRaw !== undefined) {
            current.last_value = serializeSensorValue(valueRaw);
        }

        this.db.prepare(`
            INSERT INTO sensor_state (sensor_id, last_run_at, last_success_at, last_error, last_value)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(sensor_id) DO UPDATE SET
                last_run_at = excluded.last_run_at,
                last_success_at = excluded.last_success_at,
                last_error = excluded.last_error,
                last_value = excluded.last_value
        `).run(
            id,
            current.last_run_at,
            current.last_success_at,
            current.last_error,
            current.last_value
        );

        return this._getSensorRow(id);
    }

    getSensorState(sensorId) {
        if (!this.isReady() || sensorId === undefined || sensorId === null) return null;
        return this._getSensorRow(String(sensorId));
    }

    listSensorStates() {
        if (!this.isReady()) return [];
        return this.db.prepare('SELECT * FROM sensor_state ORDER BY sensor_id ASC').all();
    }

    close() {
        try {
            if (this.db) this.db.close();
        } catch (err) {
            logger.warn(`DailyStore close error: ${err.message}`);
        }
        this.db = null;
        this.ready = false;
    }
}

module.exports = DailyStore;
module.exports.DailyStore = DailyStore;
module.exports.getCycleKey = getCycleKey;
module.exports.isActiveDayForCycle = isActiveDayForCycle;
