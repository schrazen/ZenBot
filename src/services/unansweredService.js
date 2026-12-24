const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const logger = require('../utils/logger');

const DEFAULT_NUDGE_DELAY_MINS = 45;

/**
 * Zero-LLM watcher for VIP unanswered messages (Discord + external captures).
 * - Marks a Discord channel replied as soon as the owner posts in it.
 * - Records VIP pings/replies/watched-channel messages to the daily store.
 * - Periodically nudges the owner via notifyService with action buttons.
 */
class UnansweredService {
    constructor({ config, dailyStore, notifyService, ownerAvailability, client } = {}) {
        this.config = config || {};
        this.dailyStore = dailyStore;
        this.notifyService = notifyService;
        this.ownerAvailability = ownerAvailability;
        this.client = client;
        this.timer = null;
        this._tickInFlight = false;
    }

    /**
     * Collects configured owner IDs used for mention/reply detection.
     */
    _getOwnerIds() {
        const ids = new Set();
        const add = (id) => {
            if (id !== undefined && id !== null && String(id).trim()) ids.add(String(id));
        };

        add(this.config?.security?.ownerId);
        try {
            const fromAvail = this.ownerAvailability?.getOwnerIds?.();
            if (Array.isArray(fromAvail)) fromAvail.forEach(add);
        } catch (e) {}
        try {
            if (Array.isArray(this.config?.discord?.allowedUserIds)) {
                this.config.discord.allowedUserIds.forEach(add);
            }
        } catch (e) {}

        return ids;
    }

    _isOwner(userId) {
        if (!userId) return false;
        try {
            if (this.ownerAvailability?.isOwner?.(userId)) return true;
        } catch (e) {}
        const secId = this.config?.security?.ownerId;
        return Boolean(secId && String(secId) === String(userId));
    }

    _isDM(message) {
        if (!message) return false;
        if (!message.guild) return true;
        const ch = message.channel;
        if (!ch) return false;
        try {
            if (typeof ch.isDMBased === 'function' && ch.isDMBased()) return true;
        } catch (e) {}
        if (ch.type === 1 || ch.type === 3) return true;
        const typeName = String(ch.type || '').toUpperCase();
        return typeName === 'DM' || typeName === 'GROUP_DM' || typeName === 'GROUP';
    }

    _mentionsOwner(message, ownerIds) {
        if (!ownerIds || ownerIds.size === 0) return false;
        const content = String(message?.content || '');

        for (const id of ownerIds) {
            if (content.includes(`<@${id}>`) || content.includes(`<@!${id}>`)) return true;
        }

        const users = message?.mentions?.users;
        if (users) {
            for (const id of ownerIds) {
                if (typeof users.has === 'function' && users.has(id)) return true;
                if (Array.isArray(users) && users.some(u => String(u?.id) === id)) return true;
            }
        }

        const members = message?.mentions?.members;
        if (members && typeof members.has === 'function') {
            for (const id of ownerIds) {
                if (members.has(id)) return true;
            }
        }

        return false;
    }

    async _repliesToOwner(message, ownerIds) {
        if (!ownerIds || ownerIds.size === 0) return false;
        if (!message?.reference && !message?.referencedMessage) return false;

        const isOwnerAuthor = (author) => author?.id && ownerIds.has(String(author.id));

        // Fast, local checks first (no network)
        if (isOwnerAuthor(message.mentions?.repliedUser)) return true;
        if (isOwnerAuthor(message.referencedMessage?.author)) return true;
        if (isOwnerAuthor(message.reference?.resolved?.author)) return true;

        const refId = message.reference?.messageId || message.reference?.id;
        if (!refId) return false;

        try {
            const cached = message.channel?.messages?.cache?.get?.(refId);
            if (cached && isOwnerAuthor(cached.author)) return true;
        } catch (e) {}

        try {
            if (typeof message.channel?.messages?.fetch === 'function') {
                const fetched = await message.channel.messages.fetch(refId);
                if (fetched && isOwnerAuthor(fetched.author)) return true;
            }
        } catch (e) {}

        return false;
    }

    /**
     * Zero-LLM ingress for every observed Discord message.
     */
    async onDiscordMessage(message) {
        try {
            if (!message || message.author?.bot) {
                return { action: 'ignored', reason: 'bot_or_missing' };
            }
            if (!message.author?.id || !message.channel?.id) {
                return { action: 'ignored', reason: 'missing_author_or_channel' };
            }

            const now = Date.now();
            const ownerIds = this._getOwnerIds();
            const authorId = String(message.author.id);

            // Owner posted -> mark this channel replied and stop.
            if (this._isOwner(message.author.id) || ownerIds.has(authorId)) {
                try {
                    await this.dailyStore?.markChannelReplied?.(message.channel.id);
                } catch (err) {
                    logger.warn(`UnansweredService: markChannelReplied failed for ${message.channel.id}: ${err.message}`);
                }
                return { action: 'replied' };
            }

            let vip = null;
            try {
                vip = this.dailyStore?.findVipContactByDiscord?.({
                    userId: message.author.id,
                    username: message.author.username,
                    channelId: message.channel.id
                });
            } catch (err) {
                logger.warn(`UnansweredService: findVipContactByDiscord failed: ${err.message}`);
            }
            if (!vip) {
                return { action: 'ignored', reason: 'not_vip' };
            }

            const isDM = this._isDM(message);
            const vipChannelId = vip.channel_id ?? vip.channelId ?? null;
            const targetsWatchedChannel = vipChannelId !== null &&
                String(vipChannelId) === String(message.channel.id);

            let isRelevant = isDM || targetsWatchedChannel || this._mentionsOwner(message, ownerIds);
            if (!isRelevant) {
                isRelevant = await this._repliesToOwner(message, ownerIds);
            }
            if (!isRelevant) {
                return { action: 'ignored', reason: 'not_relevant', vip };
            }

            const rawDelay = Number(vip.nudge_delay_mins ?? vip.nudgeDelayMins ?? DEFAULT_NUDGE_DELAY_MINS);
            const delayMins = Number.isFinite(rawDelay) && rawDelay > 0 ? rawDelay : DEFAULT_NUDGE_DELAY_MINS;

            let record = null;
            try {
                record = this.dailyStore?.recordUnanswered?.({
                    source: 'discord',
                    senderName: message.author.username || message.author.tag || authorId,
                    senderId: message.author.id,
                    channelId: message.channel.id,
                    channelName: message.channel.name || (isDM ? 'DM' : 'channel'),
                    messageId: message.id,
                    snippet: String(message.content || '').slice(0, 200),
                    receivedAt: now,
                    nudgeAt: now + delayMins * 60000
                });
            } catch (err) {
                logger.warn(`UnansweredService: recordUnanswered failed: ${err.message}`);
                return { action: 'error', error: err.message };
            }

            return { action: 'recorded', record, vip };
        } catch (err) {
            logger.warn(`UnansweredService: onDiscordMessage error: ${err.message}`);
            return { action: 'error', error: err.message };
        }
    }

    /**
     * Records an unanswered message captured outside Discord (e.g. Android
     * notification forwarder for Messenger / SMS / other chat apps).
     * The forwarder already filters VIP senders; we still enrich with VIP
     * delay settings when a matching VIP contact is configured by name.
     */
    recordExternalUnanswered({
        app = 'messenger',
        sender,
        snippet = '',
        nudgeDelayMins = DEFAULT_NUDGE_DELAY_MINS,
        nowMs = Date.now()
    } = {}) {
        const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
        const source = app || 'messenger';
        const senderName = sender || 'Unknown sender';

        let vip = null;
        try {
            if (typeof this.dailyStore?.findVipContactByName === 'function') {
                vip = this.dailyStore.findVipContactByName(source, senderName) || null;
                if (!vip && source !== 'messenger') {
                    vip = this.dailyStore.findVipContactByName('messenger', senderName) || null;
                }
            }
        } catch (err) {
            logger.warn(`UnansweredService: findVipContactByName failed: ${err.message}`);
        }

        let delayMins = Number(nudgeDelayMins);
        if (vip) {
            const vipDelay = Number(vip.nudge_delay_mins ?? vip.nudgeDelayMins);
            if (Number.isFinite(vipDelay) && vipDelay > 0) delayMins = vipDelay;
        }
        if (!Number.isFinite(delayMins) || delayMins <= 0) delayMins = DEFAULT_NUDGE_DELAY_MINS;

        try {
            return this.dailyStore?.recordUnanswered?.({
                source,
                senderName,
                senderId: vip?.discord_user_id || vip?.discordUserId || null,
                channelId: vip?.channel_id || vip?.channelId || null,
                channelName: source,
                messageId: null,
                snippet: String(snippet || '').slice(0, 200),
                receivedAt: now,
                nudgeAt: now + delayMins * 60000
            });
        } catch (err) {
            logger.warn(`UnansweredService: recordUnanswered (external) failed: ${err.message}`);
            return null;
        }
    }

    /**
     * Builds the single ActionRowBuilder of nudge buttons for an unanswered item.
     */
    buildNudgeComponents(item = {}) {
        const row = new ActionRowBuilder();
        const channelId = item.channel_id ?? item.channelId ?? null;

        if (item.source === 'discord' && channelId) {
            row.addComponents(
                new ButtonBuilder()
                    .setCustomId(`zen_reply_modal:${channelId}`)
                    .setLabel('Quick Reply')
                    .setStyle(ButtonStyle.Primary)
            );
        }

        row.addComponents(
            new ButtonBuilder()
                .setCustomId(`zen_unanswered_done:${item.id}`)
                .setLabel('Already Replied')
                .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(`zen_unanswered_snooze:${item.id}`)
                .setLabel('Snooze 1h')
                .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
                .setCustomId(`zen_unanswered_dismiss:${item.id}`)
                .setLabel('Dismiss')
                .setStyle(ButtonStyle.Danger)
        );

        return row;
    }

    _buildNudgeEmbed(item, nowMs) {
        const source = item.source || 'discord';
        const senderName = item.sender_name || item.senderName || 'Unknown sender';
        const channelName = item.channel_name || item.channelName ||
            (source === 'discord' ? 'DM' : String(source));
        const snippet = String(item.snippet || '').replace(/\s+/g, ' ').trim();
        const receivedAt = Number(item.received_at ?? item.receivedAt ?? nowMs);
        const remindedCount = Number(item.reminded_count ?? item.remindedCount ?? 0) || 0;

        const description = `**${senderName}** on **${channelName}** sent a message that is still unanswered:` +
            `\n\n> ${snippet || '_No snippet available_'}`;

        const embed = new EmbedBuilder()
            .setTitle('⏳ Unanswered VIP Message')
            .setColor(0xf59e0b)
            .setDescription(description.slice(0, 4000))
            .addFields(
                { name: 'From', value: String(senderName).slice(0, 256), inline: true },
                { name: 'Where', value: String(channelName).slice(0, 256), inline: true },
                { name: 'Source', value: String(source).slice(0, 256), inline: true },
                {
                    name: 'Received',
                    value: `<t:${Math.floor(receivedAt / 1000)}:R> • nudge #${remindedCount + 1}`,
                    inline: false
                }
            )
            .setFooter({ text: 'Reply, mark as replied, snooze, or dismiss' })
            .setTimestamp(receivedAt || nowMs);

        return embed;
    }

    /**
     * Sends nudges for all unanswered messages that are due.
     */
    async tick(nowMs = Date.now()) {
        if (this._tickInFlight) return { skipped: true };
        if (!this.dailyStore) return { checked: 0, sent: 0 };

        this._tickInFlight = true;
        let due = [];
        try {
            due = (await this.dailyStore.getDueUnanswered?.(nowMs)) || [];
        } catch (err) {
            logger.warn(`UnansweredService: getDueUnanswered failed: ${err.message}`);
            this._tickInFlight = false;
            return { checked: 0, sent: 0, error: err.message };
        }

        let sent = 0;
        for (const item of due) {
            try {
                const remindedCount = Number(item.reminded_count ?? item.remindedCount ?? 0) || 0;
                const embed = this._buildNudgeEmbed(item, nowMs);
                const row = this.buildNudgeComponents(item);

                if (typeof this.notifyService?.notifyOwner === 'function') {
                    const notifyRes = await this.notifyService.notifyOwner({
                        dedupeKey: `unanswered:${item.id}:r${remindedCount}`,
                        category: 'unanswered',
                        targetId: item.id,
                        embeds: [embed],
                        components: [row],
                        priority: 'normal',
                        nowMs
                    });
                    if (!notifyRes?.sent) {
                        continue;
                    }
                }

                await this.dailyStore.markUnansweredReminded?.(item.id, nowMs);
                sent++;
            } catch (err) {
                logger.warn(`UnansweredService: failed to nudge unanswered ${item?.id}: ${err.message}`);
            }
        }

        this._tickInFlight = false;
        return { checked: due.length, sent };
    }

    start(intervalMs = 60000) {
        this.stop();
        this.timer = setInterval(() => {
            this.tick().catch(err => {
                logger.warn(`UnansweredService tick error: ${err.message}`);
            });
        }, intervalMs);
        if (typeof this.timer.unref === 'function') this.timer.unref();
        logger.info(`UnansweredService: nudger started (${Math.round(intervalMs / 1000)}s interval).`);
    }

    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
}

module.exports = UnansweredService;
