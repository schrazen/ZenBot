const fs = require('fs');
const path = require('path');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { writeJsonAtomicSync } = require('../utils/atomicWrite');
const { zonedParts, zonedToMs, DEFAULT_TIMEZONE } = require('../utils/zonedTime');
const logger = require('../utils/logger');

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY_INDEX = {
    sun: 0,
    sunday: 0,
    sundays: 0,
    mon: 1,
    monday: 1,
    mondays: 1,
    tue: 2,
    tues: 2,
    tuesday: 2,
    tuesdays: 2,
    wed: 3,
    weds: 3,
    wednesday: 3,
    wednesdays: 3,
    thu: 4,
    thur: 4,
    thurs: 4,
    thursday: 4,
    thursdays: 4,
    fri: 5,
    friday: 5,
    fridays: 5,
    sat: 6,
    saturday: 6,
    saturdays: 6
};

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WEEKDAYS = [1, 2, 3, 4, 5];
const WEEKEND_DAYS = [0, 6];
const LATE_GRACE_MS = 5 * 60 * 1000;
const RETRY_DELAY_MS = 5 * 60 * 1000;

class ReminderService {
    constructor({ config, storagePath } = {}) {
        this.config = config;
        this.storagePath = storagePath || (config?.paths?.data
            ? path.join(config.paths.data, 'reminders.json')
            : path.join(__dirname, '../../data/reminders.json'));
        this.reminders = [];
        this.timer = null;
        this.client = null;

        this.load();
    }

    load() {
        try {
            if (fs.existsSync(this.storagePath)) {
                const data = JSON.parse(fs.readFileSync(this.storagePath, 'utf8'));
                this.reminders = Array.isArray(data) ? data : [];
            } else {
                this.reminders = [];
                this.save();
            }
        } catch (err) {
            logger.warn(`Failed to read reminders file (${this.storagePath}): ${err.message}`);
            this.reminders = [];
        }
    }

    save() {
        try {
            writeJsonAtomicSync(this.storagePath, this.reminders);
        } catch (err) {
            logger.error(`Failed to save reminders: ${err.message}`);
        }
    }

    _timeZone() {
        return this.config?.ownerTimezone || DEFAULT_TIMEZONE;
    }

    _shiftDate(parts, days) {
        const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
        return {
            year: date.getUTCFullYear(),
            month: date.getUTCMonth() + 1,
            day: date.getUTCDate()
        };
    }

    _formatClock(hour, minute) {
        const suffix = hour >= 12 ? 'PM' : 'AM';
        const hour12 = hour % 12 || 12;
        return `${hour12}:${String(minute).padStart(2, '0')} ${suffix}`;
    }

    _formatZonedTime(ms) {
        const parts = zonedParts(ms, this._timeZone());
        return this._formatClock(parts.hour, parts.minute);
    }

    _formatZonedDateTime(ms) {
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const parts = zonedParts(ms, this._timeZone());
        return `${months[parts.month - 1]} ${parts.day}, ${this._formatClock(parts.hour, parts.minute)}`;
    }

    _parseClockPhrase(value) {
        if (typeof value !== 'string') return null;
        const match = value.trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?$/);
        if (!match) return null;

        let hour = parseInt(match[1], 10);
        const minute = match[2] ? parseInt(match[2], 10) : 0;
        if (minute < 0 || minute > 59) return null;

        if (match[3]) {
            if (hour < 1 || hour > 12) return null;
            const mer = match[3].replace(/\./g, '');
            if (mer === 'pm' && hour < 12) hour += 12;
            if (mer === 'am' && hour === 12) hour = 0;
        } else if (hour < 0 || hour > 23) {
            return null;
        }

        return { hour, minute };
    }

    _parseRepeatTime(value) {
        if (typeof value !== 'string') return null;
        const match = value.trim().match(/^(\d{1,2}):(\d{2})$/);
        if (!match) return null;
        const hour = parseInt(match[1], 10);
        const minute = parseInt(match[2], 10);
        if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
        return { hour, minute };
    }

    _parseDayList(daysPart) {
        if (!daysPart) return null;
        const cleaned = String(daysPart)
            .toLowerCase()
            .replace(/\band\b/g, ',')
            .replace(/&/g, ',');
        const tokens = cleaned.split(/[\s,]+/).filter(Boolean);
        if (tokens.length === 0) return null;

        const days = new Set();
        for (const rawToken of tokens) {
            const token = rawToken.replace(/\.+$/, '');
            if (!Object.prototype.hasOwnProperty.call(DAY_INDEX, token)) return null;
            days.add(DAY_INDEX[token]);
        }
        return Array.from(days).sort((a, b) => a - b);
    }

    _parseRepeatText(text) {
        let rest = text.trim().toLowerCase();
        if (!rest) return null;

        let impliedDays = null;

        if (/^everyday(?:\s|$)/.test(rest)) {
            rest = rest.replace(/^everyday\s*/, '').trim();
            impliedDays = ALL_DAYS;
        } else if (/^every\s+day(?:\s|$)/.test(rest)) {
            rest = rest.replace(/^every\s+day\s*/, '').trim();
            impliedDays = ALL_DAYS;
        } else if (/^daily(?:\s|$)/.test(rest)) {
            rest = rest.replace(/^daily\s*/, '').trim();
            impliedDays = ALL_DAYS;
        } else if (/^every\s+weekday(?:\s|$)/.test(rest)) {
            rest = rest.replace(/^every\s+weekday\s*/, '').trim();
            impliedDays = WEEKDAYS;
        } else if (/^every\s+weekend(?:\s|$)/.test(rest)) {
            rest = rest.replace(/^every\s+weekend\s*/, '').trim();
            impliedDays = WEEKEND_DAYS;
        } else if (/^every(?:\s|$)/.test(rest)) {
            rest = rest.replace(/^every\s+/, '').trim();
        } else {
            return null;
        }

        if (!rest) return null;

        let daysPart = '';
        let timePart = null;

        if (impliedDays && this._parseClockPhrase(rest)) {
            timePart = rest;
        } else if (/^at\s+/.test(rest)) {
            timePart = rest.replace(/^at\s+/, '').trim();
        } else {
            const atMatch = rest.match(/^(.+?)\s+at\s+(.+)$/);
            if (atMatch) {
                daysPart = atMatch[1].trim();
                timePart = atMatch[2].trim();
            } else {
                const trailing = rest.match(/^(.+?)\s+(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?)$/i);
                if (trailing) {
                    daysPart = trailing[1].trim();
                    timePart = trailing[2].trim();
                }
            }
        }

        if (!timePart) return null;
        const clock = this._parseClockPhrase(timePart);
        if (!clock) return null;

        let days;
        if (impliedDays) {
            if (daysPart) return null;
            days = [...impliedDays].sort((a, b) => a - b);
        } else {
            days = this._parseDayList(daysPart);
            if (!days) return null;
        }

        return {
            days,
            time: `${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`
        };
    }

    /**
     * Parses a natural language time expression into a target timestamp (in ms).
     * Supports:
     * - "in 10m", "in 10 mins", "in 2 hours", "in 45s", "30m", "2h", "1d"
     * - "half an hour", "in half an hour"
     * - "at 8:30pm", "at 9am", "9:00 AM", "14:00"
     * - "tomorrow at 9am", "tonight at 8pm"
     * - repeat phrases such as "every weekday at 7:30am"
     */
    parseNaturalTime(timeStr, nowMs = Date.now()) {
        if (!timeStr || typeof timeStr !== 'string') return null;
        const text = timeStr.trim().toLowerCase();
        const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
        const tz = this._timeZone();
        const today = zonedParts(now, tz);

        // Repeat expressions
        const repeat = this._parseRepeatText(text);
        if (repeat) {
            const timestamp = this.nextOccurrence(repeat, now);
            if (timestamp === null) return null;
            return {
                timestamp,
                formatted: this.describeRepeat(repeat),
                repeat
            };
        }

        // Half an hour
        if (/^(?:in\s+)?half\s+an\s+hour$/.test(text)) {
            const timestamp = now + 30 * 60 * 1000;
            return {
                timestamp,
                formatted: this._formatZonedTime(timestamp)
            };
        }

        // 1. Relative offset: in X (seconds|minutes|hours|days)
        const relMatch = text.match(/^(?:in\s+)?(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i);
        if (relMatch) {
            const num = parseInt(relMatch[1], 10);
            const unit = relMatch[2].toLowerCase();

            let ms = 0;
            if (unit.startsWith('s')) ms = num * 1000;
            else if (unit.startsWith('m')) ms = num * 60 * 1000;
            else if (unit.startsWith('h')) ms = num * 60 * 60 * 1000;
            else if (unit.startsWith('d')) ms = num * 24 * 60 * 60 * 1000;

            if (ms > 0) {
                const timestamp = now + ms;
                return {
                    timestamp,
                    formatted: this._formatZonedTime(timestamp)
                };
            }
        }

        // 2. "tomorrow at HH[:MM] [am|pm]"
        const tomorrowMatch = text.match(/^tomorrow(?:\s+at)?\s+(.+)$/i);
        if (tomorrowMatch) {
            const clock = this._parseClockPhrase(tomorrowMatch[1]);
            if (!clock) return null;
            const date = this._shiftDate(today, 1);
            const timestamp = zonedToMs({
                year: date.year,
                month: date.month,
                day: date.day,
                hour: clock.hour,
                minute: clock.minute
            }, tz);
            return {
                timestamp,
                formatted: `Tomorrow at ${this._formatZonedTime(timestamp)}`
            };
        }

        // 3. "tonight at HH[:MM] [am|pm]" or "tonight"
        const tonightMatch = text.match(/^tonight(?:\s+at)?(?:\s+(.+))?$/i);
        if (tonightMatch) {
            let clock = { hour: 20, minute: 0 };
            if (tonightMatch[1]) {
                clock = this._parseClockPhrase(tonightMatch[1]);
                if (!clock) return null;
            }

            let timestamp = zonedToMs({
                year: today.year,
                month: today.month,
                day: today.day,
                hour: clock.hour,
                minute: clock.minute
            }, tz);

            if (timestamp <= now) {
                const date = this._shiftDate(today, 1);
                timestamp = zonedToMs({
                    year: date.year,
                    month: date.month,
                    day: date.day,
                    hour: clock.hour,
                    minute: clock.minute
                }, tz);
            }

            return {
                timestamp,
                formatted: `Tonight at ${this._formatZonedTime(timestamp)}`
            };
        }

        // 4. "at HH[:MM] [am|pm]" or "HH[:MM] [am|pm]"
        const clockText = text.startsWith('at ') ? text.slice(3).trim() : text;
        const clock = this._parseClockPhrase(clockText);
        if (clock) {
            let timestamp = zonedToMs({
                year: today.year,
                month: today.month,
                day: today.day,
                hour: clock.hour,
                minute: clock.minute
            }, tz);

            // If time already passed today, assume tomorrow
            if (timestamp <= now) {
                const date = this._shiftDate(today, 1);
                timestamp = zonedToMs({
                    year: date.year,
                    month: date.month,
                    day: date.day,
                    hour: clock.hour,
                    minute: clock.minute
                }, tz);
            }

            return {
                timestamp,
                formatted: this._formatZonedTime(timestamp)
            };
        }

        return null;
    }

    /**
     * Returns the next occurrence of a repeat rule strictly after afterMs.
     */
    nextOccurrence(repeat, afterMs = Date.now()) {
        if (!repeat || !Array.isArray(repeat.days) || repeat.days.length === 0) return null;
        const clock = this._parseRepeatTime(repeat.time);
        if (!clock) return null;

        const days = new Set(
            repeat.days
                .map(Number)
                .filter(day => Number.isInteger(day) && day >= 0 && day <= 6)
        );
        if (days.size === 0) return null;

        const tz = this._timeZone();
        const after = Number.isFinite(Number(afterMs)) ? Number(afterMs) : Date.now();
        const start = zonedParts(after, tz);

        for (let offset = 0; offset < 8; offset++) {
            const date = this._shiftDate(start, offset);
            const weekday = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
            if (!days.has(weekday)) continue;

            const candidate = zonedToMs({
                year: date.year,
                month: date.month,
                day: date.day,
                hour: clock.hour,
                minute: clock.minute
            }, tz);

            if (candidate > after) return candidate;
        }

        return null;
    }

    /**
     * Gives a readable description of a repeat rule.
     */
    describeRepeat(repeat) {
        if (!repeat || !Array.isArray(repeat.days) || repeat.days.length === 0) return '';
        const clock = this._parseRepeatTime(repeat.time);
        if (!clock) return '';

        const days = Array.from(new Set(
            repeat.days
                .map(Number)
                .filter(day => Number.isInteger(day) && day >= 0 && day <= 6)
        )).sort((a, b) => a - b);
        if (days.length === 0) return '';

        const timeText = this._formatClock(clock.hour, clock.minute);
        const key = days.join(',');

        if (key === ALL_DAYS.join(',')) return `every day at ${timeText}`;
        if (key === WEEKDAYS.join(',')) return `every weekday at ${timeText}`;
        if (key === WEEKEND_DAYS.join(',')) return `every weekend at ${timeText}`;

        const names = days.map(day => DAY_NAMES[day]);
        if (names.length === 1) return `every ${names[0]} at ${timeText}`;
        if (names.length === 2) return `every ${names[0]} and ${names[1]} at ${timeText}`;
        return `every ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} at ${timeText}`;
    }

    /**
     * Parses a full sentence command like:
     * "in 30 mins to take a break"
     * "tomorrow at 9am to submit clearance"
     * "every weekday at 7:30am to stretch"
     * "stretch every weekday at 7:30am"
     */
    parseNaturalInput(input, nowMs = Date.now()) {
        if (!input || !input.trim()) return null;
        const text = input.trim();

        // Pattern A: "<time> to <task>" or "<time>: <task>"
        const matchA = text.match(/^(.+?)\s+(?:to|:|-)\s+(.+)$/i);
        if (matchA) {
            const parsedTime = this.parseNaturalTime(matchA[1], nowMs);
            if (parsedTime) {
                return {
                    task: matchA[2].trim(),
                    timestamp: parsedTime.timestamp,
                    dueStr: parsedTime.formatted,
                    repeat: parsedTime.repeat || null
                };
            }
        }

        // Pattern A2: "<task> every ..." or "<task> daily ..."
        const trailingRepeat = text.match(/^(.+?)\s+((?:every(?:day)?|daily)\b.*)$/i);
        if (trailingRepeat) {
            const parsedTime = this.parseNaturalTime(trailingRepeat[2], nowMs);
            if (parsedTime && parsedTime.repeat) {
                return {
                    task: trailingRepeat[1].trim(),
                    timestamp: parsedTime.timestamp,
                    dueStr: parsedTime.formatted,
                    repeat: parsedTime.repeat
                };
            }
        }

        // Pattern B: "<task> in <time>"
        const matchB = text.match(/^(.+?)\s+(in\s+\d+\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days))$/i);
        if (matchB) {
            const parsedTime = this.parseNaturalTime(matchB[2], nowMs);
            if (parsedTime) {
                return {
                    task: matchB[1].trim(),
                    timestamp: parsedTime.timestamp,
                    dueStr: parsedTime.formatted,
                    repeat: parsedTime.repeat || null
                };
            }
        }

        // Pattern C: "<time> <task>" where time is 1-2 words e.g. "in 30m stretch"
        const words = text.split(/\s+/);
        if (words.length >= 2) {
            const possibleTime1 = words.slice(0, 2).join(' ');
            const parsed1 = this.parseNaturalTime(possibleTime1, nowMs);
            if (parsed1 && words.length > 2) {
                return {
                    task: words.slice(2).join(' '),
                    timestamp: parsed1.timestamp,
                    dueStr: parsed1.formatted,
                    repeat: parsed1.repeat || null
                };
            }

            const possibleTime2 = words[0];
            const parsed2 = this.parseNaturalTime(possibleTime2, nowMs);
            if (parsed2 && words.length > 1) {
                return {
                    task: words.slice(1).join(' '),
                    timestamp: parsed2.timestamp,
                    dueStr: parsed2.formatted,
                    repeat: parsed2.repeat || null
                };
            }
        }

        return null;
    }

    /**
     * Schedules a new reminder.
     */
    addReminder({ userId, channelId, isDM = false, task, dueAt, dueTimeStr, repeat = null }, nowMs = Date.now()) {
        if (!task || !task.trim()) {
            throw new Error('Reminder task description cannot be empty.');
        }

        const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
        if (!dueAt || dueAt <= now) {
            throw new Error('Reminder due time must be in the future.');
        }

        const id = `rem_${now}_${Math.floor(Math.random() * 1000)}`;
        const formatted = dueTimeStr || this._formatZonedDateTime(dueAt);

        const reminder = {
            id,
            userId,
            channelId,
            isDM,
            task: task.trim(),
            dueAt,
            dueTimeStr: formatted,
            createdAt: now,
            repeat: repeat || null,
            completed: false
        };

        this.reminders.push(reminder);
        this.save();

        logger.info(`Reminder added [${id}] for user ${userId} due at ${formatted}`);
        return reminder;
    }

    /**
     * Returns pending reminders for a user.
     */
    listReminders(userId, includeCompleted = false) {
        return this.reminders
            .filter(r => (r.userId === userId || !userId) && (includeCompleted || !r.completed))
            .sort((a, b) => a.dueAt - b.dueAt);
    }

    /**
     * Deletes a reminder by ID or index.
     */
    deleteReminder(idOrIndex, userId) {
        const query = String(idOrIndex).trim().toLowerCase();

        // Try direct ID match
        let targetIndex = this.reminders.findIndex(r => r.id.toLowerCase() === query);

        // Try numeric index (1-based)
        if (targetIndex === -1 && /^\d+$/.test(query)) {
            const idx = parseInt(query, 10) - 1;
            const userReminders = this.listReminders(userId);
            if (userReminders[idx]) {
                targetIndex = this.reminders.findIndex(r => r.id === userReminders[idx].id);
            }
        }

        if (targetIndex !== -1) {
            const removed = this.reminders.splice(targetIndex, 1)[0];
            this.save();
            logger.info(`Reminder deleted [${removed.id}]`);
            return { success: true, removed };
        }

        return { success: false, message: `No reminder found matching "${idOrIndex}".` };
    }

    /**
     * Snoozes a reminder by ID for a number of minutes and reactivates it.
     */
    snoozeReminder(id, minutes = 15, userId = null, nowMs = Date.now()) {
        const query = String(id).trim().toLowerCase();
        const rem = this.reminders.find(r => r.id.toLowerCase() === query);
        if (!rem) {
            return { success: false, message: `No reminder found matching "${id}".` };
        }
        if (userId && rem.userId && rem.userId !== userId) {
            return { success: false, message: 'Permission denied.' };
        }
        const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
        const amount = Math.max(1, Number(minutes) || 15);
        const dueAt = now + amount * 60 * 1000;
        rem.completed = false;
        rem.dueAt = dueAt;
        rem.dueTimeStr = this._formatZonedDateTime(dueAt);
        if (Object.prototype.hasOwnProperty.call(rem, 'retryAt')) delete rem.retryAt;
        this.save();
        logger.info(`Reminder [${rem.id}] snoozed for ${amount}m -> ${rem.dueTimeStr}`);
        return { success: true, reminder: rem };
    }

    /**
     * Marks a reminder as done/completed by ID.
     */
    completeReminder(id, userId = null, nowMs = Date.now()) {
        const query = String(id).trim().toLowerCase();
        const rem = this.reminders.find(r => r.id.toLowerCase() === query);
        if (!rem) {
            return { success: false, message: `No reminder found matching "${id}".` };
        }
        if (userId && rem.userId && rem.userId !== userId) {
            return { success: false, message: 'Permission denied.' };
        }

        if (rem.repeat) {
            const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
            const after = Math.max(Number(rem.dueAt) || 0, now);
            const nextDue = this.nextOccurrence(rem.repeat, after);
            if (nextDue !== null) {
                rem.dueAt = nextDue;
                rem.dueTimeStr = this.describeRepeat(rem.repeat) || this._formatZonedDateTime(nextDue);
                rem.completed = false;
                if (Object.prototype.hasOwnProperty.call(rem, 'retryAt')) delete rem.retryAt;
                this.save();
                logger.info(`Repeating reminder [${rem.id}] advanced`);
                return { success: true, reminder: rem, repeating: true };
            }
        }

        rem.completed = true;
        this.save();
        return { success: true, reminder: rem };
    }

    /**
     * Clears all completed reminders for a user.
     */
    clearCompleted(userId) {
        const before = this.reminders.length;
        this.reminders = this.reminders.filter(r => !(r.userId === userId && r.completed));
        this.save();
        return before - this.reminders.length;
    }

    /**
     * Starts the periodic reminder evaluation loop (every 15s).
     */
    start(client) {
        if (this.timer) clearInterval(this.timer);
        this.client = client;

        logger.info('ReminderService background scheduler started.');

        this.timer = setInterval(() => {
            this.tick().catch(err => {
                logger.warn(`Reminder tick failed: ${err.message}`);
            });
        }, 15000);

        if (typeof this.timer.unref === 'function') this.timer.unref();
    }

    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    /**
     * Checks due reminders and delivers Discord notifications.
     */
    async tick(nowMs = Date.now()) {
        if (!this.client || this.config?.runtime?.standbyMode || this.config?.runtime?.maintenanceMode) return;
        const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();

        const dueReminders = this.reminders.filter(r =>
            !r.completed &&
            r.dueAt <= now &&
            (!r.retryAt || r.retryAt <= now)
        );
        if (dueReminders.length === 0) return;

        for (const rem of dueReminders) {
            try {
                let delivered = false;
                const isRepeating = Boolean(rem.repeat && Array.isArray(rem.repeat.days) && rem.repeat.days.length > 0);

                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId(`zen_rem_snooze:${rem.id}:15`)
                        .setLabel('⏰ Snooze 15m')
                        .setStyle(ButtonStyle.Primary),
                    new ButtonBuilder()
                        .setCustomId(`zen_rem_snooze:${rem.id}:60`)
                        .setLabel('⏰ Snooze 1h')
                        .setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder()
                        .setCustomId(`zen_rem_done:${rem.id}`)
                        .setLabel('✅ Done')
                        .setStyle(ButtonStyle.Success)
                );

                if (isRepeating) {
                    row.addComponents(
                        new ButtonBuilder()
                            .setCustomId(`zen_rem_stop:${rem.id}`)
                            .setLabel('🛑 Stop repeating')
                            .setStyle(ButtonStyle.Danger)
                    );
                }

                let lateLine = '';
                if (now - rem.dueAt > LATE_GRACE_MS) {
                    lateLine = `\n*(This was due <t:${Math.floor(rem.dueAt / 1000)}:R>.)*`;
                }

                const body =
                    `**Task:** ${rem.task}\n` +
                    `*(Scheduled for ${rem.dueTimeStr})*` +
                    lateLine;

                // 1. Try sending DM if it's owner or created in DM
                if (rem.userId) {
                    try {
                        const user = await this.client.users.fetch(rem.userId);
                        if (user) {
                            const result = await user.send({
                                content: `⏰ **REMINDER ALERT**\n\n${body}`,
                                components: [row]
                            });
                            if (!result || result.sent !== false) delivered = true;
                        }
                    } catch (dmErr) {
                        logger.warn(`Could not deliver reminder [${rem.id}] via DM to ${rem.userId}: ${dmErr.message}`);
                    }
                }

                // 2. If DM failed or was a channel-based reminder, post in channel
                if (!delivered && rem.channelId) {
                    try {
                        const channel = await this.client.channels.fetch(rem.channelId);
                        if (channel && channel.isTextBased()) {
                            const result = await channel.send({
                                content: `⏰ **REMINDER ALERT** <@${rem.userId}>\n\n${body}`,
                                components: [row]
                            });
                            if (!result || result.sent !== false) delivered = true;
                        }
                    } catch (chErr) {
                        logger.warn(`Could not deliver reminder [${rem.id}] in channel ${rem.channelId}: ${chErr.message}`);
                    }
                }

                if (delivered) {
                    logger.success(`Delivered reminder [${rem.id}] to ${rem.userId}`);
                    if (Object.prototype.hasOwnProperty.call(rem, 'retryAt')) delete rem.retryAt;

                    if (isRepeating) {
                        const nextDue = this.nextOccurrence(rem.repeat, now);
                        if (nextDue !== null) {
                            rem.dueAt = nextDue;
                            rem.dueTimeStr = this.describeRepeat(rem.repeat) || this._formatZonedDateTime(nextDue);
                            rem.completed = false;
                        } else {
                            rem.completed = true;
                        }
                    } else {
                        rem.completed = true;
                    }
                } else {
                    rem.retryAt = now + RETRY_DELAY_MS;
                }
            } catch (err) {
                rem.retryAt = now + RETRY_DELAY_MS;
                logger.warn(`Error processing reminder [${rem.id}]: ${err.message}`);
            }
        }

        this.save();
    }
}

module.exports = ReminderService;
