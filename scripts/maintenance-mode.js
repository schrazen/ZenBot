/**
 * Lightweight standalone Maintenance Mode responder for ZenBot.
 * Keeps ZenBot's Discord identity in Do Not Disturb ("Under Maintenance")
 * and replies to mentions, DMs, watched channels, and slash commands
 * while the main bot process is offline for upgrades or maintenance.
 */

const fs = require('fs');
const path = require('path');
const { Client, GatewayIntentBits, Partials, ActivityType } = require('discord.js');
const config = require('../src/config');
const logger = require('../src/utils/logger');

const STATE_FILE = path.join(config.paths.data, 'maintenance_state.json');
const COOLDOWN_MS = 8000;

function parseReason() {
    const argv = process.argv.slice(2);
    const reasonIdx = argv.indexOf('--reason');
    if (reasonIdx !== -1 && argv[reasonIdx + 1]) {
        return argv.slice(reasonIdx + 1).join(' ').trim();
    }
    const filtered = argv.filter(a => !a.startsWith('--'));
    if (filtered.length > 0) {
        return filtered.join(' ').trim();
    }
    return (process.env.MAINTENANCE_REASON || '').trim() || 'Upgrading systems & applying improvements';
}

function writeMaintenanceState(payload) {
    try {
        if (!fs.existsSync(config.paths.data)) {
            fs.mkdirSync(config.paths.data, { recursive: true });
        }
        fs.writeFileSync(STATE_FILE, JSON.stringify(payload, null, 2), 'utf8');
    } catch (e) {
        logger.warn(`Failed to write maintenance_state.json: ${e.message}`);
    }
}

function clearMaintenanceState() {
    try {
        if (fs.existsSync(STATE_FILE)) {
            const raw = fs.readFileSync(STATE_FILE, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed.pid === process.pid) {
                fs.writeFileSync(STATE_FILE, JSON.stringify({
                    active: false,
                    pid: null,
                    reason: null,
                    endedAt: Date.now()
                }, null, 2), 'utf8');
            }
        }
    } catch (e) {}
}

async function main() {
    const token = config.discord.token;
    if (!token) {
        logger.error('Maintenance Mode: DISCORD_TOKEN is missing in zen.env/.env.');
        process.exit(1);
    }

    const reason = parseReason();
    writeMaintenanceState({
        active: true,
        pid: process.pid,
        reason,
        startedAt: Date.now()
    });

    const client = new Client({
        intents: [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.GuildMessages,
            GatewayIntentBits.DirectMessages,
            GatewayIntentBits.MessageContent
        ],
        partials: [Partials.Channel]
    });

    const lastChannelReply = new Map();

    const buildNotice = () => (
        `🛠️ **ZenBot is currently under maintenance.**\n` +
        `> **Status:** ${reason}\n` +
        `> I'll be back online shortly!`
    );

    client.once('clientReady', () => {
        try {
            client.user.setPresence({
                status: 'dnd',
                activities: [{
                    name: '🛠️ Under Maintenance — Back soon!',
                    type: ActivityType.Watching
                }]
            });
        } catch (e) {
            logger.warn(`Maintenance Mode failed to set presence: ${e.message}`);
        }
        logger.bot(`Maintenance responder online as ${client.user.tag} | Reason: "${reason}"`);
    });

    client.on('messageCreate', async (message) => {
        try {
            if (!message || message.author?.bot) return;
            if (!client.user) return;

            const isDM = !message.guild || (typeof message.channel?.isDMBased === 'function' && message.channel.isDMBased());
            const isMentioned = message.mentions?.has?.(client.user.id);
            const watchedChannels = config.discord.channelIds?.length
                ? config.discord.channelIds
                : (config.discord.channelId ? [config.discord.channelId] : []);
            const isWatchedChannel = watchedChannels.includes(message.channel?.id);

            if (!isDM && !isMentioned && !isWatchedChannel) return;

            const chId = message.channel?.id || 'dm';
            const now = Date.now();
            const last = lastChannelReply.get(chId) || 0;
            if (!isDM && now - last < COOLDOWN_MS) return;

            lastChannelReply.set(chId, now);
            await message.reply(buildNotice());
        } catch (err) {
            logger.warn(`Maintenance message reply failed: ${err.message}`);
        }
    });

    client.on('interactionCreate', async (interaction) => {
        try {
            if (!interaction || !interaction.isChatInputCommand?.()) return;
            if (interaction.replied || interaction.deferred) return;
            await interaction.reply({
                content: buildNotice(),
                ephemeral: true
            });
        } catch (err) {
            logger.warn(`Maintenance interaction reply failed: ${err.message}`);
        }
    });

    const shutdown = (signal) => {
        logger.info(`Maintenance responder shutting down (${signal})...`);
        clearMaintenanceState();
        try { client.destroy(); } catch (e) {}
        process.exit(0);
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('exit', clearMaintenanceState);

    await client.login(token);
}

main().catch((err) => {
    clearMaintenanceState();
    logger.error(`Maintenance Mode fatal error: ${err.message}`);
    process.exit(1);
});
