const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const logger = require('../utils/logger');
const { zonedParts, DEFAULT_TIMEZONE } = require('../utils/zonedTime');

const PASIG_WEATHER_URL = 'https://api.open-meteo.com/v1/forecast?latitude=14.5764&longitude=121.0851&hourly=precipitation_probability&current=temperature_2m,precipitation&timezone=Asia%2FManila';
const WEATHER_TIMEOUT_MS = 8000;
const WEATHER_CACHE_TTL_MS = 15 * 60 * 1000;
const AWAY_IDLE_THRESHOLD_MS = 90 * 60 * 1000;
const ACTIVE_IDLE_THRESHOLD_MS = 120000;

function toFiniteNumberOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

function truncate(str, max) {
    const s = String(str ?? '');
    return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

/**
 * Deterministic Daily JARVIS brief builder + scheduler.
 * Zero-LLM: pulls local SQLite state, optional reminders, and Open-Meteo weather.
 */
class DailyBriefService {
    constructor({ config, dailyStore, notifyService, reminderService, ownerAvailability, client } = {}) {
        this.config = config || {};
        this.dailyStore = dailyStore;
        this.notifyService = notifyService;
        this.reminderService = reminderService;
        this.ownerAvailability = ownerAvailability;
        this.client = client;
        this.timezone = this.config?.ownerTimezone || DEFAULT_TIMEZONE;
        this.timer = null;
        this._tickInFlight = false;
        this._wasAwaySince = null;
        this._lastIdleMs = null;
        this._weatherCache = null;
    }

    /**
     * Fetches current Pasig weather from Open-Meteo (no LLM) and persists the
     * sensor snapshot into dailyStore.sensor_state. Fails gracefully.
     */
    async fetchPasigWeather(nowMs = Date.now()) {
        if (
            this._weatherCache &&
            this._weatherCache.result?.ok === true &&
            Number.isFinite(this._weatherCache.fetchedAt) &&
            nowMs >= this._weatherCache.fetchedAt &&
            (nowMs - this._weatherCache.fetchedAt) < WEATHER_CACHE_TTL_MS
        ) {
            return this._weatherCache.result;
        }

        let controller = null;
        let timeoutHandle = null;
        try {
            if (typeof fetch !== 'function') {
                throw new Error('fetch is not available');
            }

            controller = new AbortController();
            timeoutHandle = setTimeout(() => {
                try { controller.abort(); } catch (e) {}
            }, WEATHER_TIMEOUT_MS);
            if (typeof timeoutHandle.unref === 'function') timeoutHandle.unref();

            const res = await fetch(PASIG_WEATHER_URL, {
                method: 'GET',
                headers: { accept: 'application/json' },
                signal: controller.signal
            });

            if (!res || !res.ok) {
                throw new Error(`Open-Meteo HTTP ${res?.status || 'error'}`);
            }

            const json = await res.json();
            const current = json?.current || {};
            const tempC = toFiniteNumberOrNull(current.temperature_2m);
            const currentPrecipMm = toFiniteNumberOrNull(current.precipitation);

            const times = Array.isArray(json?.hourly?.time) ? json.hourly.time : [];
            const probs = Array.isArray(json?.hourly?.precipitation_probability)
                ? json.hourly.precipitation_probability
                : [];

            let startIdx = 0;
            const currentTime = current.time ? String(current.time).slice(0, 13) : null;
            if (currentTime && times.length > 0) {
                const found = times.findIndex(t => String(t).slice(0, 13) === currentTime);
                if (found >= 0) startIdx = found;
            } else if (times.length > 0) {
                const pasigParts = zonedParts(nowMs, DEFAULT_TIMEZONE);
                const approxLocalHour = `${pasigParts.dateKey}T${String(pasigParts.hour).padStart(2, '0')}`;
                const found = times.findIndex(t => String(t).slice(0, 13) === approxLocalHour);
                if (found >= 0) startIdx = found;
            }

            const window = probs
                .slice(startIdx, startIdx + 6)
                .map(v => toFiniteNumberOrNull(v))
                .filter(v => v !== null);
            const maxRainProb6h = window.length > 0 ? Math.max(...window) : null;

            const tempText = tempC !== null ? `${tempC}°C` : 'temp n/a';
            const rainNowText = currentPrecipMm !== null ? `${currentPrecipMm} mm rain now` : 'rain n/a';
            const chanceText = maxRainProb6h !== null
                ? `up to ${Math.round(maxRainProb6h)}% rain chance in next 6h`
                : 'rain chance n/a';
            const summary = `Pasig: ${tempText}, ${rainNowText}, ${chanceText}.`;

            const weatherPayload = {
                ok: true,
                tempC,
                currentPrecipMm,
                maxRainProb6h,
                summary,
                fetchedAt: nowMs
            };

            try {
                await this.dailyStore?.updateSensorState?.('open_meteo_pasig', {
                    lastRunAt: nowMs,
                    lastSuccessAt: nowMs,
                    lastError: null,
                    lastValue: weatherPayload
                });
            } catch (err) {
                logger.warn(`DailyBriefService: updateSensorState failed: ${err.message}`);
            }

            const result = { ok: true, tempC, currentPrecipMm, maxRainProb6h, summary };
            this._weatherCache = { fetchedAt: nowMs, result };
            return result;
        } catch (err) {
            let previous = null;
            try {
                const state = await this.dailyStore?.getSensorState?.('open_meteo_pasig');
                if (state && typeof state === 'object') {
                    const rawValue = state.last_value ?? state.lastValue ?? state.value;
                    if (typeof rawValue === 'string') {
                        try { previous = JSON.parse(rawValue); } catch (e) { previous = null; }
                    } else if (rawValue && typeof rawValue === 'object') {
                        previous = rawValue;
                    } else if (state.tempC !== undefined) {
                        previous = state;
                    }
                }
            } catch (e) {}

            const fallbackTemp = toFiniteNumberOrNull(previous?.tempC);
            const fallbackPrecip = toFiniteNumberOrNull(previous?.currentPrecipMm);
            const fallbackMaxProb = toFiniteNumberOrNull(previous?.maxRainProb6h);
            const summary = fallbackTemp !== null
                ? `Pasig weather unavailable right now (last known: ${fallbackTemp}°C${previous.summary ? ` — ${previous.summary}` : ''}).`
                : 'Pasig weather unavailable right now.';

            try {
                await this.dailyStore?.updateSensorState?.('open_meteo_pasig', {
                    lastRunAt: nowMs,
                    lastError: err.message
                });
            } catch (e) {}

            logger.warn(`DailyBriefService: Open-Meteo weather fetch failed: ${err.message}`);
            return {
                ok: false,
                tempC: fallbackTemp,
                currentPrecipMm: fallbackPrecip,
                maxRainProb6h: fallbackMaxProb,
                summary
            };
        } finally {
            if (timeoutHandle) clearTimeout(timeoutHandle);
        }
    }

    async _safeCall(fn, fallback) {
        try {
            const value = await fn();
            return value === undefined || value === null ? fallback : value;
        } catch (err) {
            logger.warn(`DailyBriefService: data read failed: ${err.message}`);
            return fallback;
        }
    }

    /**
     * Builds the deterministic Daily/Return brief embed + action buttons.
     */
    async buildBriefPayload(nowMs = Date.now(), { title = 'JARVIS Daily Brief' } = {}) {
        const ownerId = this.config?.security?.ownerId;

        const [unanswered, pendingRoutines, openCommitments, weather] = await Promise.all([
            this._safeCall(() => this.dailyStore?.getPendingUnanswered?.(nowMs), []),
            this._safeCall(() => this.dailyStore?.getPendingRoutinesForNow?.(nowMs), []),
            this._safeCall(() => this.dailyStore?.listOpenCommitments?.(), []),
            this.fetchPasigWeather(nowMs).catch(err => ({
                ok: false,
                tempC: null,
                currentPrecipMm: null,
                maxRainProb6h: null,
                summary: `Pasig weather unavailable (${err.message}).`
            }))
        ]);

        const unansweredList = Array.isArray(unanswered) ? unanswered : [];
        const routineList = Array.isArray(pendingRoutines) ? pendingRoutines : [];
        const commitmentList = Array.isArray(openCommitments) ? openCommitments : [];

        let reminderList = [];
        if (typeof this.reminderService?.listReminders === 'function') {
            try {
                const raw = this.reminderService.listReminders(ownerId);
                reminderList = (Array.isArray(raw) ? raw : []).filter(r => r && !r.completed);
            } catch (err) {
                logger.warn(`DailyBriefService: listReminders failed: ${err.message}`);
            }
        }

        // 1. Unanswered VIP messages
        let unansweredValue = 'None — inbox clear ✨';
        if (unansweredList.length > 0) {
            const lines = unansweredList.slice(0, 6).map(item => {
                const sender = item.sender_name || item.senderName || 'Unknown';
                const source = item.source || 'discord';
                const snippet = truncate(String(item.snippet || '').replace(/\s+/g, ' ').trim(), 80);
                return `• **${truncate(sender, 32)}** (${source})${snippet ? `: ${snippet}` : ''}`;
            });
            const extra = unansweredList.length > 6 ? `\n…and ${unansweredList.length - 6} more` : '';
            unansweredValue = truncate(`${unansweredList.length} waiting\n${lines.join('\n')}${extra}`, 1020);
        }

        // 2. Pending OJT & game dailies (with streak)
        let routinesValue = 'All caught up — no pending dailies ✅';
        if (routineList.length > 0) {
            const lines = routineList.map(r => {
                const name = r.name || r.title || r.label || r.id;
                const streak = Number(r.streak ?? r.current_streak ?? r.streak_count ?? r.streakDays ?? 0) || 0;
                const streakText = streak > 0 ? ` — 🔥 ${streak}d streak` : '';
                return `• ${truncate(name, 48)}${streakText}`;
            });
            routinesValue = truncate(lines.join('\n'), 1020);
        }

        // 3. Open commitments & reminders
        const combinedItems = [];
        const annotatedCommitments = commitmentList.map((c, idx) => {
            const due = c.due_at ?? c.dueAt ?? c.due ?? null;
            const dueMs = due !== null && due !== undefined && due !== ''
                ? (typeof due === 'number' ? due : Date.parse(due))
                : NaN;
            const hasDue = Number.isFinite(dueMs);
            const isOverdue = hasDue && dueMs < nowMs;
            return { c, idx, dueMs, hasDue, isOverdue };
        });
        annotatedCommitments.sort((a, b) => {
            if (a.isOverdue !== b.isOverdue) return a.isOverdue ? -1 : 1;
            if (a.hasDue && b.hasDue && a.dueMs !== b.dueMs) return a.dueMs - b.dueMs;
            if (a.hasDue !== b.hasDue) return a.hasDue ? -1 : 1;
            return a.idx - b.idx;
        });
        for (const { c, dueMs, hasDue, isOverdue } of annotatedCommitments) {
            const text = c.what || c.title || c.description || c.content || c.text || String(c.id || 'Commitment');
            const dueText = hasDue ? ` (due <t:${Math.floor(dueMs / 1000)}:R>)` : '';
            const icon = isOverdue ? '⚠️' : '📌';
            combinedItems.push(`• ${icon} ${truncate(text, 80)}${dueText}`);
        }
        for (const r of reminderList) {
            const text = r.task || r.title || r.text || 'Reminder';
            const dueMs = Number(r.dueAt ?? r.due_at);
            const dueText = Number.isFinite(dueMs) && dueMs > 0
                ? ` (<t:${Math.floor(dueMs / 1000)}:R>)`
                : '';
            combinedItems.push(`• ⏰ ${truncate(text, 80)}${dueText}`);
        }
        let commitmentsValue = 'Nothing open 🎉';
        if (combinedItems.length > 0) {
            const shown = combinedItems.slice(0, 10);
            const extra = combinedItems.length > 10 ? `\n…and ${combinedItems.length - 10} more` : '';
            commitmentsValue = truncate(`${shown.join('\n')}${extra}`, 1020);
        }

        // 4. Pasig weather snapshot
        const weatherValue = truncate(weather?.summary || 'Pasig weather unavailable right now.', 1020);

        const embed = new EmbedBuilder()
            .setTitle(truncate(title, 256))
            .setColor(weather?.ok === false ? 0x6c757d : 0x3b82f6)
            .setDescription('Your deterministic daily snapshot — zero LLM used.')
            .addFields(
                { name: `💬 Unanswered VIP (${unansweredList.length})`, value: unansweredValue, inline: false },
                { name: `📋 Pending Dailies (${routineList.length})`, value: routinesValue, inline: false },
                { name: `📌 Commitments & Reminders (${combinedItems.length})`, value: commitmentsValue, inline: false },
                { name: '🌤 Pasig Weather', value: weatherValue, inline: false }
            )
            .setFooter({ text: `Daily JARVIS • ${this.timezone}` })
            .setTimestamp(nowMs);

        // Compact action row: up to 3 pending routine Done buttons + Refresh.
        const row = new ActionRowBuilder();
        for (const r of routineList.slice(0, 3)) {
            if (!r?.id) continue;
            const name = r.shortName || r.name || r.title || r.label || r.id;
            row.addComponents(
                new ButtonBuilder()
                    .setCustomId(`zen_routine_done:${r.id}`)
                    .setLabel(truncate(`Done: ${name}`, 80))
                    .setStyle(ButtonStyle.Success)
            );
        }
        row.addComponents(
            new ButtonBuilder()
                .setCustomId('zen_brief_refresh')
                .setLabel('Refresh')
                .setStyle(ButtonStyle.Secondary)
        );

        return { embeds: [embed], components: [row] };
    }

    /**
     * Builds and sends a brief via the unified notification pipe.
     */
    async sendBrief({ trigger = 'manual', dedupeKey, nowMs = Date.now() } = {}) {
        const title = trigger === 'return'
            ? 'JARVIS — While You Were Out'
            : 'JARVIS Daily Brief';

        const { embeds, components } = await this.buildBriefPayload(nowMs, { title });
        const key = dedupeKey || `brief:${trigger}:${nowMs}`;

        if (typeof this.notifyService?.notifyOwner !== 'function') {
            logger.warn('DailyBriefService: notifyService.notifyOwner unavailable; brief skipped.');
            return null;
        }

        return this.notifyService.notifyOwner({
            dedupeKey: key,
            category: 'daily_brief',
            targetId: trigger,
            embeds,
            components,
            priority: 'normal',
            nowMs
        });
    }

    /**
     * Periodic scheduler:
     *  - 08:00–15:59 local catch-up morning brief (deduped once per local day).
     *  - Return brief after >= 90m heartbeat gap (unless cloud, first heartbeat, or morning brief sent this tick).
     *  - Return-from-idle brief after >= 90m away once active input resumes (deduped per 4h bucket).
     */
    async tick(nowMs = Date.now()) {
        if (this._tickInFlight) return { skipped: true };
        this._tickInFlight = true;
        const results = [];

        try {
            const parts = zonedParts(nowMs, this.timezone);

            let prevHeartbeatAt = null;
            try {
                const heartbeat = await this.dailyStore?.getSensorState?.('bot_heartbeat');
                prevHeartbeatAt = toFiniteNumberOrNull(heartbeat?.last_run_at ?? heartbeat?.lastRunAt);
                await this.dailyStore?.updateSensorState?.('bot_heartbeat', { lastRunAt: nowMs });
            } catch (err) {
                logger.warn(`DailyBriefService: heartbeat update failed: ${err.message}`);
            }

            // 1. Morning brief (08:00–15:59 local time; catch-up on first eligible tick of the day).
            let morningSentThisTick = false;
            if (parts.hour >= 8 && parts.hour <= 15) {
                const dedupeKey = `brief:morning:${parts.dateKey}`;
                const alreadySent = Boolean(await this.dailyStore?.hasDelivery?.(dedupeKey));
                const holdReason = this.notifyService?.getHoldReason?.('normal', nowMs);
                if (!alreadySent && !holdReason) {
                    try {
                        const result = await this.sendBrief({ trigger: 'morning', dedupeKey, nowMs });
                        results.push({ type: 'morning', result });
                        if (result?.sent) morningSentThisTick = true;
                    } catch (err) {
                        logger.warn(`DailyBriefService: morning brief failed: ${err.message}`);
                    }
                }
            }

            // 2. Return brief from >= 90m heartbeat gap (laptop off/asleep).
            const isCloud = Boolean(this.config?.deployment?.isCloud);
            if (
                !isCloud &&
                !morningSentThisTick &&
                prevHeartbeatAt !== null &&
                (nowMs - prevHeartbeatAt) >= AWAY_IDLE_THRESHOLD_MS
            ) {
                const localBucket = Math.floor(parts.hour / 4);
                const dedupeKey = `brief:return:${parts.dateKey}:${localBucket}`;
                const alreadySent = Boolean(await this.dailyStore?.hasDelivery?.(dedupeKey));
                const holdReason = this.notifyService?.getHoldReason?.('normal', nowMs);
                if (!alreadySent && !holdReason) {
                    try {
                        const result = await this.sendBrief({ trigger: 'return', dedupeKey, nowMs });
                        results.push({ type: 'return', bucket: localBucket, result });
                    } catch (err) {
                        logger.warn(`DailyBriefService: return brief failed: ${err.message}`);
                    }
                }
            }

            // 3. Return-from-idle brief.
            const hw = this.ownerAvailability?.hardwareState;
            const idleRaw = hw ? Number(hw.idleMs) : NaN;
            if (Number.isFinite(idleRaw) && idleRaw >= 0) {
                this._lastIdleMs = idleRaw;
                if (idleRaw >= AWAY_IDLE_THRESHOLD_MS) {
                    if (!this._wasAwaySince) {
                        this._wasAwaySince = nowMs - idleRaw;
                    }
                } else if (idleRaw < ACTIVE_IDLE_THRESHOLD_MS) {
                    if (this._wasAwaySince) {
                        const awayDuration = nowMs - this._wasAwaySince;
                        this._wasAwaySince = null;
                        if (awayDuration >= AWAY_IDLE_THRESHOLD_MS) {
                            // 4-hour bucket in local wall-clock time (00-03, 04-07, ...).
                            const localBucket = Math.floor(parts.hour / 4);
                            const dedupeKey = `brief:return:${parts.dateKey}:${localBucket}`;
                            const alreadySent = Boolean(await this.dailyStore?.hasDelivery?.(dedupeKey));
                            const holdReason = this.notifyService?.getHoldReason?.('normal', nowMs);
                            if (!alreadySent && !holdReason) {
                                try {
                                    const result = await this.sendBrief({ trigger: 'return', dedupeKey, nowMs });
                                    results.push({ type: 'return', bucket: localBucket, result });
                                } catch (err) {
                                    logger.warn(`DailyBriefService: return brief failed: ${err.message}`);
                                }
                            }
                        }
                    }
                } else {
                    // No longer deeply idle, but not yet active: reset tracking.
                    this._wasAwaySince = null;
                }
            }
        } catch (err) {
            logger.warn(`DailyBriefService: tick error: ${err.message}`);
        } finally {
            this._tickInFlight = false;
        }

        return results;
    }

    start(intervalMs = 60000) {
        this.stop();
        this.timer = setInterval(() => {
            this.tick().catch(err => {
                logger.warn(`DailyBriefService tick error: ${err.message}`);
            });
        }, intervalMs);
        if (typeof this.timer.unref === 'function') this.timer.unref();
        logger.info(`DailyBriefService: scheduler started (${Math.round(intervalMs / 1000)}s interval, TZ=${this.timezone}).`);
    }

    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
}

module.exports = DailyBriefService;
