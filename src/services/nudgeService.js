const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const logger = require('../utils/logger');
const { getCycleKey } = require('../core/dailyStore');
const { zonedParts, parseClock, DEFAULT_TIMEZONE } = require('../utils/zonedTime');

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const SOON_WINDOW_MS = 60 * MINUTE_MS;
const OVERDUE_WINDOW_MS = 24 * HOUR_MS;
const DEFAULT_ROUTINE_NUDGE_TIME = '20:00';
const MAX_ROUTINE_ROWS = 5;

function truncate(str, max) {
    const s = String(str ?? '');
    return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

/**
 * Deterministic due alerts, evening daily nudge, and snoozed-routine returns.
 * Zero-LLM: reads DailyStore state and delivers through NotifyService.
 */
class NudgeService {
    constructor({ config, dailyStore, notifyService } = {}) {
        this.config = config || {};
        this.dailyStore = dailyStore;
        this.notifyService = notifyService;
        this.timezone = this.config?.ownerTimezone || DEFAULT_TIMEZONE;
        this.timer = null;
        this._tickInFlight = false;
    }

    _getRoutineNudgeMinutes() {
        const parsed = parseClock(this.config?.routineNudgeTime);
        if (parsed !== null) return parsed;
        const fallback = parseClock(DEFAULT_ROUTINE_NUDGE_TIME);
        return fallback !== null ? fallback : 20 * 60;
    }

    async _notify(params) {
        if (typeof this.notifyService?.notifyOwner !== 'function') {
            logger.warn('NudgeService: notifyService.notifyOwner unavailable; nudge skipped.');
            return { sent: false, reason: 'notify_unavailable' };
        }
        return await this.notifyService.notifyOwner(params);
    }

    _getCommitmentAlert(row, nowMs) {
        if (!row || !row.id) return null;
        if (row.due_at === null || row.due_at === undefined || row.due_at === '') return null;
        const dueAt = Number(row.due_at);
        if (!Number.isFinite(dueAt)) return null;

        const snoozedUntil = Number(row.snoozed_until) || 0;
        if (snoozedUntil > nowMs) return null;

        let key = null;
        if (snoozedUntil > 0) {
            key = `commit:snooze:${row.id}:${snoozedUntil}`;
        } else if (dueAt <= nowMs && dueAt >= nowMs - OVERDUE_WINDOW_MS) {
            key = `commit:due:${row.id}:${dueAt}`;
        } else if (dueAt > nowMs) {
            const createdAt = Number(row.created_at);
            const createdMoreThanHourBefore = Number.isFinite(createdAt) && (dueAt - createdAt) > SOON_WINDOW_MS;
            if ((dueAt - nowMs) <= SOON_WINDOW_MS && createdMoreThanHourBefore) {
                key = `commit:soon:${row.id}:${dueAt}`;
            }
        }
        if (!key) return null;

        const tainted = Number(row.tainted) === 1;
        return {
            key,
            dueAt,
            priority: tainted ? 'normal' : 'high'
        };
    }

    _buildCommitmentComponents(row) {
        return new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`zen_commit_done:${row.id}`)
                .setLabel('Done')
                .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(`zen_commit_snooze:${row.id}:60`)
                .setLabel('Snooze 1h')
                .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
                .setCustomId(`zen_commit_drop:${row.id}`)
                .setLabel('Not needed')
                .setStyle(ButtonStyle.Danger)
        );
    }

    _buildRoutineRow(routine) {
        const name = routine.name || routine.id;
        return new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`zen_routine_done:${routine.id}`)
                .setLabel(truncate(`Done: ${name}`, 80))
                .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(`zen_routine_snooze:${routine.id}`)
                .setLabel('Snooze 2h')
                .setStyle(ButtonStyle.Secondary)
        );
    }

    _buildEveningRoutineContent(pending) {
        const header = '🌙 **Evening check-in — pending dailies:**';
        const footer = '\nTap Done or Snooze below.';
        const lines = pending.map(routine => `• ${routine.name || routine.id}`);
        let body = lines.join('\n');
        const maxBody = Math.max(0, 1900 - header.length - footer.length);
        if (body.length > maxBody) {
            body = `${body.slice(0, Math.max(0, maxBody - 1))}…`;
        }
        return `${header}\n${body}${footer}`;
    }

    async _processCommitments(nowMs, summary) {
        let rows = [];
        try {
            rows = this.dailyStore?.listOpenCommitments?.() || [];
        } catch (err) {
            logger.warn(`NudgeService: listOpenCommitments failed: ${err.message}`);
            return;
        }
        if (!Array.isArray(rows)) return;

        for (const row of rows) {
            if (!row || !row.id) continue;
            const alert = this._getCommitmentAlert(row, nowMs);
            if (!alert) continue;

            try {
                const content = `⏰ **Commitment:** ${row.what} <t:${Math.floor(alert.dueAt / 1000)}:R>`;
                const result = await this._notify({
                    dedupeKey: alert.key,
                    category: 'commitment',
                    targetId: row.id,
                    content,
                    components: [this._buildCommitmentComponents(row)],
                    priority: alert.priority,
                    nowMs
                });
                if (result?.sent) summary.sent += 1;
                else summary.skipped += 1;
            } catch (err) {
                summary.failed += 1;
                logger.warn(`NudgeService: commitment alert failed for ${row.id}: ${err.message}`);
            }
        }
    }

    async _processRoutines(nowMs, summary) {
        let pending = [];
        try {
            pending = this.dailyStore?.getPendingRoutinesForNow?.(nowMs) || [];
        } catch (err) {
            logger.warn(`NudgeService: getPendingRoutinesForNow failed: ${err.message}`);
            return;
        }
        if (!Array.isArray(pending)) pending = [];

        const parts = zonedParts(nowMs, this.timezone);
        const minutesNow = parts.hour * 60 + parts.minute;
        const nudgeMinutes = this._getRoutineNudgeMinutes();
        let eveningSentThisTick = false;

        if (minutesNow >= nudgeMinutes && pending.length > 0) {
            try {
                const content = this._buildEveningRoutineContent(pending);
                const components = pending.slice(0, MAX_ROUTINE_ROWS).map(r => this._buildRoutineRow(r));
                const result = await this._notify({
                    dedupeKey: `nudge:routines:${parts.dateKey}`,
                    category: 'routine_nudge',
                    content,
                    components,
                    priority: 'normal',
                    nowMs
                });
                if (result?.sent) {
                    eveningSentThisTick = true;
                    summary.sent += 1;
                } else {
                    summary.skipped += 1;
                }
            } catch (err) {
                summary.failed += 1;
                logger.warn(`NudgeService: evening routines nudge failed: ${err.message}`);
            }
        }

        if (eveningSentThisTick) return;

        for (const routine of pending) {
            if (!routine?.id) continue;
            const snoozedUntil = Number(routine.snoozed_until) || 0;
            if (snoozedUntil <= 0 || snoozedUntil > nowMs) continue;

            let sameCycle = false;
            try {
                sameCycle = getCycleKey(routine, snoozedUntil) === getCycleKey(routine, nowMs);
            } catch (err) {
                logger.warn(`NudgeService: routine cycle check failed for ${routine.id}: ${err.message}`);
                continue;
            }
            if (!sameCycle) continue;

            try {
                const name = routine.name || routine.id;
                const content = `⏰ **Daily still pending:** ${name}`;
                const result = await this._notify({
                    dedupeKey: `nudge:routine:${routine.id}:${snoozedUntil}`,
                    category: 'routine_nudge',
                    targetId: routine.id,
                    content,
                    components: [this._buildRoutineRow(routine)],
                    priority: 'normal',
                    nowMs
                });
                if (result?.sent) summary.sent += 1;
                else summary.skipped += 1;
            } catch (err) {
                summary.failed += 1;
                logger.warn(`NudgeService: snoozed routine nudge failed for ${routine.id}: ${err.message}`);
            }
        }
    }

    async tick(nowMs = Date.now()) {
        if (this._tickInFlight) return { skipped: true };
        this._tickInFlight = true;
        const parsedNow = Number(nowMs);
        const now = nowMs !== null && nowMs !== undefined && Number.isFinite(parsedNow) ? parsedNow : Date.now();
        const summary = { sent: 0, skipped: 0, failed: 0 };

        try {
            await this._processCommitments(now, summary);
            await this._processRoutines(now, summary);
        } catch (err) {
            logger.warn(`NudgeService: tick error: ${err.message}`);
        } finally {
            this._tickInFlight = false;
        }

        return summary;
    }

    start(intervalMs = 60000) {
        this.stop();
        this.timer = setInterval(() => {
            try {
                this.tick().catch(err => {
                    logger.warn(`NudgeService tick error: ${err.message}`);
                });
            } catch (err) {
                logger.warn(`NudgeService tick error: ${err.message}`);
            }
        }, intervalMs);
        if (typeof this.timer.unref === 'function') this.timer.unref();
        logger.info(`NudgeService: scheduler started (${Math.round(intervalMs / 1000)}s interval, TZ=${this.timezone}).`);
    }

    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
}

module.exports = NudgeService;
module.exports.NudgeService = NudgeService;
