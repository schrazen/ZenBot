const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags, AttachmentBuilder } = require('discord.js');
const { splitMessage } = require('../utils/chunker');
const lifecycle = require('../utils/lifecycle');
const { zonedParts } = require('../utils/zonedTime');
const logger = require('../utils/logger');

class CommandHandler {
    constructor({ config, llmManager, memoryManager, channelHistory, ownerAvailability, studyService, botProfileService, workspaceService, selfUpgradeService, reminderService, webSearchService, goalService, automationService, pcBridgeServer, dailyStore, notifyService, unansweredService, dailyBriefService, client }) {
        this.config = config;
        this.llmManager = llmManager;
        this.memoryManager = memoryManager;
        this.channelHistory = channelHistory;
        this.ownerAvailability = ownerAvailability;
        this.studyService = studyService;
        this.botProfileService = botProfileService;
        this.workspaceService = workspaceService;
        this.selfUpgradeService = selfUpgradeService;
        this.reminderService = reminderService;
        this.webSearchService = webSearchService;
        this.goalService = goalService;
        this.automationService = automationService;
        this.pcBridgeServer = pcBridgeServer;
        this.dailyStore = dailyStore;
        this.notifyService = notifyService;
        this.unansweredService = unansweredService;
        this.dailyBriefService = dailyBriefService;
        this._recentFileTokens = new Map();
        this.client = client;
    }

    /**
     * Checks whether a message is a command.
     */
    isCommand(message) {
        const text = (message.content || '').trim();
        if (text.startsWith('!')) return true;
        if (this.client?.user?.id) {
            const stripped = text.replace(new RegExp(`^<@!?${this.client.user.id}>\\s*`), '').trim();
            if (stripped.startsWith('!')) return true;
        }
        return false;
    }

    /**
     * Checks if the message/interaction author is an authorized owner (fail-closed).
     */
    isOwner(message) {
        const user = message?.author || message?.user || (typeof message === 'object' ? message : null);
        const userId = user?.id || (typeof message === 'string' ? message : null);
        const username = user?.username || null;

        if (!userId) return false;

        if (this.config?.security?.isAuthorizedOwner) {
            return this.config.security.isAuthorizedOwner({ userId, username });
        }

        const allowed = this.config?.discord?.allowedUserIds || [];
        return allowed.length > 0 && allowed.includes(String(userId));
    }

    /**
     * Strict multi-factor check for Personal Vault, workspace files, and shell commands.
     */
    async _verifyFileAccessOrReply(message) {
        if (!this.config?.security?.verifyFileAccess) {
            if (!this.isOwner(message)) {
                await message.reply('Only Lance (bot owner) can access files or commands.');
                return false;
            }
            return true;
        }
        const isDM = !message.guild || (typeof message.channel?.isDMBased === 'function' && message.channel.isDMBased());
        const access = this.config.security.verifyFileAccess({
            userId: message.author?.id,
            username: message.author?.username,
            isDM
        });
        if (!access.allowed) {
            await message.reply(`🔒 **High-Security Vault Lock:** ${access.reason}`);
            return false;
        }
        return true;
    }

    /**
     * Dispatches command to specific handlers.
     */
    async handle(message) {
        let text = (message.content || '').trim();
        if (this.client?.user?.id) {
            text = text.replace(new RegExp(`^<@!?${this.client.user.id}>\\s*`), '').trim();
        }
        const raw = text.slice(1);
        const [cmdName, ...args] = raw.split(/\s+/);
        const cmd = cmdName.toLowerCase();
        const argText = args.join(' ').trim();

        logger.info(`Command !${cmd} from ${message.author.tag}`);

        switch (cmd) {
            case 'help':
                return await this.cmdHelp(message);
            case 'post':
            case 'send':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can post to Discord channels through ZenBot.');
                return await this.cmdPost(message, args, argText);
            case 'status':
                return await this.cmdStatus(message);
            case 'limits':
            case 'usage':
                return await this.cmdLimits(message);
            case 'projects':
                return await this.cmdProjects(message);
            case 'project':
                return await this.cmdProject(message, args);
            case 'standup':
            case 'plan':
                return await this.cmdStandup(message);
            case 'ping':
                return await this.cmdPing(message);
            case 'remember':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can add persistent facts.');
                return await this.cmdRemember(message, argText);
            case 'facts':
            case 'memories':
                return await this.cmdListFacts(message, argText);
            case 'forget':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can remove facts.');
                return await this.cmdForget(message, argText);
            case 'profile':
                return await this.cmdProfile(message);
            case 'addgoal':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can update profile goals.');
                return await this.cmdAddGoal(message, argText);
            case 'provider':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can switch active AI providers.');
                return await this.cmdProvider(message, argText);
            case 'model':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can change LLM models.');
                return await this.cmdModel(message, argText);
            case 'tokens':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can toggle token indicators.');
                return await this.cmdTokens(message, argText);
            case 'humor':
            case 'intensity':
            case 'vibe':
                return await this.cmdHumor(message, argText);
            case 'roast':
            case 'cook':
            case 'petty':
                return await this.cmdRoast(message, args);
            case 'roll':
            case 'r':
            case 'dice':
            case 'dnd':
            case 'check':
                return await this.cmdRoll(message, args);
            case 'choose':
            case 'pick':
            case 'decide':
            case 'fate':
                return await this.cmdChoose(message, args);
            case 'coin':
            case 'flip':
                return await this.cmdCoin(message);
            case 'summarize':
            case 'catchup':
            case 'recap':
            case 'tldr':
                return await this.cmdSummarize(message, args);
            case 'clear':
                return await this.cmdClear(message);
            case 'availability':
            case 'avail':
                if (!argText || argText.toLowerCase() === 'status') {
                    return await this.cmdAvailability(message, argText, cmd);
                }
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can change availability status.');
                return await this.cmdAvailability(message, argText, cmd);
            case 'away':
            case 'afk':
            case 'sleep':
            case 'back':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can manage availability status.');
                return await this.cmdAvailability(message, argText, cmd);
            case 'study':
            case 'quiz':
            case 'review':
                return await this.cmdStudy(message, args, cmd);
            case 'bot':
            case 'botprofile':
            case 'botinfo':
            case 'setstatus':
            case 'setbio':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can manage bot profile details.');
                return await this.cmdBot(message, args, cmd);
            case 'remind':
            case 'reminder':
            case 'alarm':
                return await this.cmdRemind(message, argText);
            case 'reminders':
            case 'alarms':
                return await this.cmdListReminders(message);
            case 'commitments':
            case 'promises':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can view commitments.');
                return await this.cmdCommitments(message);
            case 'delremind':
            case 'delreminder':
            case 'cancelreminder':
                return await this.cmdDeleteReminder(message, argText);
            case 'goal':
            case 'goals':
            case 'task':
            case 'job':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can assign autonomous goals.');
                return await this.cmdGoal(message, args, argText);
            case 'learn':
            case 'rule':
            case 'preference':
            case 'preferences':
            case 'rules':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can manage learned agent preferences.');
                return await this.cmdPreferences(message, args, argText, cmd);
            case 'delrule':
            case 'delpref':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can delete learned preferences.');
                return await this.cmdDeletePreference(message, argText);
            case 'automate':
            case 'auto':
            case 'cron':
            case 'watch':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can create background automations.');
                return await this.cmdAutomate(message, args, argText);
            case 'automations':
            case 'autos':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can view background automations.');
                return await this.cmdListAutomations(message);
            case 'delauto':
            case 'delcron':
            case 'cancelauto':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can delete background automations.');
                return await this.cmdDeleteAutomation(message, argText);
            case 'triggerauto':
            case 'runauto':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can run automations.');
                return await this.cmdTriggerAutomation(message, argText);
            case 'approve':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can approve self-upgrades.');
                return await this.cmdApproveUpgrade(message, argText);
            case 'reject':
            case 'deny':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can reject self-upgrades.');
                return await this.cmdRejectUpgrade(message, argText);
            case 'upgrades':
            case 'pending':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can view pending self-upgrades.');
                return await this.cmdListUpgrades(message);
            case 'web':
            case 'searchweb':
            case 'ddg':
                return await this.cmdWeb(message, argText);
            case 'readfile':
            case 'cat':
                if (!(await this._verifyFileAccessOrReply(message))) return;
                return await this.cmdReadFile(message, args);
            case 'writefile':
                if (!(await this._verifyFileAccessOrReply(message))) return;
                return await this.cmdWriteFile(message, args, argText);
            case 'editfile':
                if (!(await this._verifyFileAccessOrReply(message))) return;
                return await this.cmdEditFile(message, argText);
            case 'ls':
            case 'dir':
                if (!(await this._verifyFileAccessOrReply(message))) return;
                return await this.cmdListDir(message, args);
            case 'search':
            case 'grep':
                if (!(await this._verifyFileAccessOrReply(message))) return;
                return await this.cmdSearch(message, args, argText);
            case 'run':
            case 'sh':
            case 'exec':
                if (!(await this._verifyFileAccessOrReply(message))) return;
                return await this.cmdRun(message, argText);
            case 'standby':
            case 'pause':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can toggle Standby mode.');
                return await this.cmdLifecycle(message, 'standby', argText);
            case 'maintenance':
            case 'maint': {
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can toggle Maintenance mode.');
                const sub = (args[0] || '').toLowerCase();
                if (sub === 'off' || sub === 'stop' || sub === 'end' || sub === 'wake') {
                    return await this.cmdLifecycle(message, 'wake', args.slice(1).join(' ').trim());
                }
                const reasonText = sub === 'on' || sub === 'start' ? args.slice(1).join(' ').trim() : argText;
                return await this.cmdLifecycle(message, 'maintenance', reasonText);
            }
            case 'wake':
            case 'resume':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can wake ZenBot.');
                return await this.cmdLifecycle(message, 'wake', argText);
            case 'shutdown':
            case 'turnoff':
            case 'poweroff': {
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can shut down ZenBot.');
                const isFullOffline = /\b(?:full|hard|offline|completely|nomaint)\b/i.test(argText || '');
                return await this.cmdLifecycle(message, isFullOffline ? 'shutdown' : 'shutdown_maintenance', argText);
            }
            case 'restart':
            case 'reboot':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can restart ZenBot.');
                return await this.cmdLifecycle(message, 'restart', argText);
            case 'brief':
            case 'daily':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can view the daily brief.');
                return await this.cmdBrief(message);
            case 'routines':
            case 'ojt':
            case 'games':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can view daily routines.');
                return await this.cmdRoutines(message, cmd);
            case 'done':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can complete routines.');
                return await this.cmdDoneRoutine(message, args);
            case 'routine':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can manage routines.');
                return await this.cmdRoutine(message, args, argText);
            case 'vip':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can manage VIP contacts.');
                return await this.cmdVip(message, args, argText);
            case 'unanswered':
                if (!this.isOwner(message)) return await message.reply('Only Lance (bot owner) can view unanswered VIP messages.');
                return await this.cmdUnanswered(message);
            case 'files':
                if (!(await this._verifyFileAccessOrReply(message))) return;
                return await this.cmdFiles(message, argText);
            default:
                return await message.reply(`Unknown command \`!${cmd}\`. Use \`!help\` to see the full list.`);
        }
    }

    async cmdHelp(message) {
        const embed = new EmbedBuilder()
            .setTitle('ZenBot Commands')
            .setDescription('Personal AI companion for Lance with persistent memory, project tracking, and multi-provider cloud inference.')
            .setColor(0x2b2d42)
            .addFields(
                {
                    name: 'Interactive Acads & Flashcard Study (CRUD)',
                    value: (
                        '`!study use <deck>` — Switch active study deck\n' +
                        '`!study create <deck>` / `!study delete <deck>` — Create or delete a deck\n' +
                        '`!study decks` — List all decks & show active deck\n' +
                        '`!study view [deck]` — Inspect flashcards in a deck\n' +
                        '`!study rename <old> <new>` — Rename a deck\n' +
                        '`!study notes <text>` — Ingest raw notes into active deck silently\n' +
                        '`!study quiz [deck]` or `!quiz` — Start interactive review session\n' +
                        '`!study stop` or `!quiz stop` — Stop current review session\n' +
                        '`!study clear [deck]` — Clear all cards in a deck\n' +
                        '`!study remove <term>` — Delete a single card from active deck'
                    )
                },
                {
                    name: 'Project Tracking',
                    value: (
                        '`!projects` — Overview of active projects & tech stacks\n' +
                        '`!project <name>` — Detailed architecture & tasks for a project\n' +
                        '`!standup` — Daily planning check-in based on goals & projects'
                    )
                },
                {
                    name: 'Fun & Utilities',
                    value: (
                        '`!roll [d20|2d6+3|action]` — Roll dice with D&D outcome commentary (e.g. `!roll d20 sneak into kitchen`)\n' +
                        '`!choose <opt1, opt2...>` — Let fate pick between options\n' +
                        '`!coin` — Flip a coin (Heads or Tails)'
                    )
                },
                {
                    name: 'Discord History & Context',
                    value: (
                        '`!summarize [channel|server|count]` — Summarize chat from this or another channel (e.g. `!summarize banorant`, `!summarize 50`)\n' +
                        '`!catchup` / `!recap` — Catch up on recent discussions\n' +
                        '`!clear` — Reset short-term conversation context for this channel'
                    )
                },
                {
                    name: 'Memory & Profile',
                    value: (
                        '`!facts [search]` — List or search remembered knowledge\n' +
                        '`!profile` — Review Lance\'s compiled profile & goals'
                    )
                },
                {
                    name: 'AI Engine & Limits',
                    value: (
                        '`!status` — Provider status, active model, and memory counts\n' +
                        '`!limits` — Real-time tokens, remaining requests, and rate limits\n' +
                        '`!humor` — View current humor intensity setting (0-5)\n' +
                        '`!ping` — Test bot latency'
                    )
                },
                {
                    name: 'Autonomous Agent & Goals (Lance Only)',
                    value: (
                        '`!goal <job description>` — Autonomous agent loop: plans, executes tools, self-corrects, and finishes\n' +
                        '`!goal status` / `!goal pause` / `!goal resume` / `!goal cancel` — Monitor or control active goal\n' +
                        '`!learn <rule>` — Teach ZenBot workflow rules & habits (e.g. `!learn Prefer TypeScript over JS`)\n' +
                        '`!preferences` / `!rules` — View all learned user preferences & habits\n' +
                        '`!delrule <id|index>` — Remove a learned preference rule\n' +
                        '`!web <query>` — Zero-key DuckDuckGo web search'
                    )
                },
                {
                    name: 'Hermes Background Automations & Watchers (Lance Only)',
                    value: (
                        '`!automate <interval> do <prompt>` — Schedule background watcher/briefing (e.g. `!automate daily at 8am do morning standup`, `!automate every 2 hours do check https://example.com for price drops`)\n' +
                        '`!automations` / `!autos` — List active autonomous background tasks\n' +
                        '`!triggerauto <id|index>` — Run an automation immediately\n' +
                        '`!delauto <id|index>` — Remove a scheduled automation'
                    )
                },
                {
                    name: 'Reminders & Life Cadence',
                    value: (
                        '`!remind <time> to <task>` — Schedule a reminder (e.g. `!remind in 30m to check database`, `!remind every weekday at 8am to stretch`)\n' +
                        '`!reminders` — List active upcoming reminders\n' +
                        '`!delremind <id|index>` — Cancel or delete a reminder\n' +
                        '`!commitments` / `!promises` — List open commitments and mark them done or snoozed'
                    )
                },
                {
                    name: 'Owner Controls & Workspace Hands (Lance Only)',
                    value: (
                        '`!readfile <path> [lines]` — View file in project workspace\n' +
                        '`!writefile <path> <content>` — Create or overwrite a file\n' +
                        '`!editfile <path> ||| <target> ||| <replacement>` — Surgical text replacement\n' +
                        '`!ls [dir]` / `!search <query>` — List directory or search code\n' +
                        '`!run <command>` — Execute terminal command (e.g. `!run git status`)\n' +
                        '`!availability [status|on|off|away|sleep|auto] [reason]` — Owner status\n' +
                        '`!away [reason]` / `!sleep` / `!back` — Quick availability shortcuts\n' +
                        '`!roast <@user|name> [topic]` — Ruthlessly cook a target on Discord\n' +
                        '`!bot status <text>` / `!setbio <text>` — Update bot status or bio\n' +
                        '`!humor <0-5>` — Set humor intensity (0=serious, 2=natural, 5=degeneracy)\n' +
                        '`!provider <groq|gemini|hermes>` / `!model <name>` — Switch AI engine\n' +
                        '`!remember <fact>` / `!forget <id>` — Permanent memories'
                    )
                },
                {
                    name: 'Usage',
                    value: 'Chat directly in this channel, mention `@ZenBot` in any server, or send a DM anytime (owner only).'
                }
            )
            .setFooter({ text: 'ZenBot' })
            .setTimestamp();

        return await message.reply({ embeds: [embed] });
    }

    async cmdStatus(message) {
        const status = this.llmManager.getStatus();
        const memStats = this.memoryManager.getStats();
        const activeProvider = status.activeProvider;
        const providerInfo = status.providers[activeProvider];
        const humorLvl = this.config.persona.humorIntensity ?? 2;
        const humorLabel = this.config.persona.humorLevels?.[humorLvl]?.label || 'Naturally Humorous';

        const embed = new EmbedBuilder()
            .setTitle('System Status')
            .setColor(0x3a0ca3)
            .addFields(
                {
                    name: 'Active Provider',
                    value: `**${activeProvider.toUpperCase()}** (\`${providerInfo.currentModel}\`)`,
                    inline: true
                },
                {
                    name: 'Providers Configured',
                    value: Object.entries(status.providers)
                        .map(([name, p]) => `[${p.configured ? 'READY' : 'OFF'}] ${name}`)
                        .join('\n'),
                    inline: true
                },
                {
                    name: 'Host & PC Companion',
                    value: (
                        `• Host Mode: **${this.config?.deployment?.isCloud ? 'CLOUD 24/7' : 'LOCAL PC'}**\n` +
                        `• Lifecycle State: **${this.config?.runtime?.maintenanceMode
                            ? `🛠️ MAINTENANCE (${this.config.runtime.maintenanceReason || 'Active'})`
                            : (this.config?.runtime?.standbyMode ? 'STANDBY (Paused)' : 'ONLINE')}**\n` +
                        `• PC Companion: ${this.config?.deployment?.isCloud
                            ? (this.pcBridgeServer?.isConnected()
                                ? `🟢 **Connected** (${this.pcBridgeServer.getStatus().deviceName})`
                                : '⚪ **Offline** (Vault unavailable while laptop is off)')
                            : '💻 **Local Native**'}`
                    ),
                    inline: false
                },
                {
                    name: 'Context, Persona & Knowledge',
                    value: (
                        `• Humor Intensity: **Level ${humorLvl}** (${humorLabel})\n` +
                        `• Tracked Projects: **${memStats.projectsCount}**\n` +
                        `• Remembered Facts: **${memStats.factsCount}**\n` +
                        `• Learned Preferences: **${this.memoryManager.preferences ? this.memoryManager.preferences.listPreferences().length : 0}**\n` +
                        `• Stored Interactions: **${memStats.memoriesCount}**\n` +
                        `• Profile Updated: ${new Date(memStats.profileUpdated).toLocaleDateString()}`
                    ),
                    inline: false
                }
            )
            .setFooter({ text: 'Use !limits to check real-time token quotas' })
            .setTimestamp();

        const components = [];
        if (this.isOwner(message)) {
            components.push(
                new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId('zen_panel:availability')
                        .setLabel('Availability')
                        .setEmoji('🟢')
                        .setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder()
                        .setCustomId('zen_panel:automations')
                        .setLabel('Automations')
                        .setEmoji('⏱️')
                        .setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder()
                        .setCustomId('zen_panel:reminders')
                        .setLabel('Reminders')
                        .setEmoji('⏰')
                        .setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder()
                        .setCustomId(this.config?.runtime?.standbyMode ? 'zen_lifecycle:wake' : 'zen_lifecycle:standby')
                        .setLabel(this.config?.runtime?.standbyMode ? 'Wake Up' : 'Standby')
                        .setEmoji(this.config?.runtime?.standbyMode ? '🟢' : '⏸️')
                        .setStyle(this.config?.runtime?.standbyMode ? ButtonStyle.Success : ButtonStyle.Primary),
                    new ButtonBuilder()
                        .setCustomId('zen_lifecycle:restart')
                        .setLabel('Restart')
                        .setEmoji('🔄')
                        .setStyle(ButtonStyle.Secondary)
                )
            );
            if (this.ownerAvailability?.buildStatusComponents) {
                components.push(...this.ownerAvailability.buildStatusComponents());
            }
        }

        return await message.reply({ embeds: [embed], components });
    }

    buildLifecycleComponents() {
        const isPaused = Boolean(this.config?.runtime?.standbyMode || this.config?.runtime?.maintenanceMode);
        const inMaint = Boolean(this.config?.runtime?.maintenanceMode);
        return [
            new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId(isPaused ? 'zen_lifecycle:wake' : 'zen_lifecycle:standby')
                    .setLabel(isPaused ? 'Wake ZenBot' : 'Standby Mode')
                    .setEmoji(isPaused ? '🟢' : '⏸️')
                    .setStyle(isPaused ? ButtonStyle.Success : ButtonStyle.Primary),
                new ButtonBuilder()
                    .setCustomId(inMaint ? 'zen_lifecycle:wake' : 'zen_lifecycle:maintenance')
                    .setLabel(inMaint ? 'End Maintenance' : 'Maintenance Mode')
                    .setEmoji(inMaint ? '🟢' : '🛠️')
                    .setStyle(ButtonStyle.Secondary),
                new ButtonBuilder()
                    .setCustomId('zen_lifecycle:restart')
                    .setLabel('Restart Process')
                    .setEmoji('🔄')
                    .setStyle(ButtonStyle.Secondary),
                new ButtonBuilder()
                    .setCustomId('zen_lifecycle:shutdown')
                    .setLabel('Full Power Off')
                    .setEmoji('🛑')
                    .setStyle(ButtonStyle.Danger)
            )
        ];
    }

    async cmdLifecycle(message, action = 'standby', reason = null) {
        if (action === 'standby') {
            const res = lifecycle.applyStandbyMode(this.config, { client: this.client, reason: reason || null });
            return await message.reply({ content: `⏸️ ${res.message}`, components: this.buildLifecycleComponents() });
        }
        if (action === 'maintenance') {
            const res = lifecycle.applyMaintenanceMode(this.config, { client: this.client, reason: reason || null });
            return await message.reply({ content: res.message, components: this.buildLifecycleComponents() });
        }
        if (action === 'wake') {
            const res = lifecycle.applyWakeMode(this.config, { client: this.client, botProfileService: this.botProfileService });
            return await message.reply({ content: `🟢 ${res.message}`, components: this.buildLifecycleComponents() });
        }
        if (action === 'shutdown_maintenance') {
            const res = lifecycle.scheduleShutdown(this.config, {
                client: this.client,
                ownerAvailability: this.ownerAvailability,
                reminderService: this.reminderService,
                automationService: this.automationService,
                pcBridgeServer: this.pcBridgeServer,
                withMaintenance: true,
                reason: reason || 'Shut down by Lance — Under Maintenance'
            });
            return await message.reply(`🛠️ ${res.message}`);
        }
        if (action === 'shutdown') {
            const res = lifecycle.scheduleShutdown(this.config, {
                client: this.client,
                ownerAvailability: this.ownerAvailability,
                reminderService: this.reminderService,
                automationService: this.automationService,
                pcBridgeServer: this.pcBridgeServer
            });
            return await message.reply(`🛑 ${res.message}`);
        }
        if (action === 'restart') {
            const res = lifecycle.scheduleRestart(this.config, {
                client: this.client,
                ownerAvailability: this.ownerAvailability,
                reminderService: this.reminderService,
                automationService: this.automationService,
                pcBridgeServer: this.pcBridgeServer,
                notifyChannelId: message?.channel?.id || null,
                notifyUserId: message?.author?.id || message?.user?.id || null,
                restartReason: reason || 'Restart requested by Lance'
            });
            return await message.reply(`🔄 ${res.message}`);
        }
    }

    async cmdLimits(message) {
        const provider = this.llmManager.getCurrentProvider();
        const lastUsage = provider.lastUsage || {};
        const rateLimits = provider.lastRateLimits || {};

        const fields = [
            {
                name: 'Current Provider',
                value: `**${provider.name.toUpperCase()}** (${provider.model})`,
                inline: false
            }
        ];

        if (rateLimits.limitRequests || rateLimits.remainingRequests) {
            fields.push({
                name: 'Requests Quota',
                value: (
                    `Remaining: **${rateLimits.remainingRequests || 'N/A'}** / ${rateLimits.limitRequests || 'N/A'}\n` +
                    `Reset Window: ${rateLimits.resetRequests || rateLimits.resetTokens || 'N/A'}`
                ),
                inline: true
            });
        }

        if (rateLimits.limitTokens || rateLimits.remainingTokens) {
            fields.push({
                name: 'Tokens Per Minute (TPM)',
                value: (
                    `Remaining: **${rateLimits.remainingTokens || 'N/A'}** / ${rateLimits.limitTokens || 'N/A'}\n` +
                    `Reset: ${rateLimits.resetTokens || 'N/A'}`
                ),
                inline: true
            });
        }

        if (lastUsage.prompt_tokens || lastUsage.promptTokenCount) {
            const promptTokens = lastUsage.prompt_tokens || lastUsage.promptTokenCount || 0;
            const completionTokens = lastUsage.completion_tokens || lastUsage.candidatesTokenCount || 0;
            const totalTokens = lastUsage.total_tokens || lastUsage.totalTokenCount || (promptTokens + completionTokens);

            fields.push({
                name: 'Last Turn Token Breakdown',
                value: `Prompt: **${promptTokens}** | Completion: **${completionTokens}** | Total: **${totalTokens}**`,
                inline: false
            });
        } else {
            fields.push({
                name: 'Last Turn Usage',
                value: 'No completed turns recorded yet in this session.',
                inline: false
            });
        }

        const embed = new EmbedBuilder()
            .setTitle('Rate Limits & Token Usage')
            .setColor(0x4361ee)
            .addFields(fields)
            .setFooter({ text: 'Monitored via live API response headers' })
            .setTimestamp();

        return await message.reply({ embeds: [embed] });
    }

    async cmdProjects(message) {
        const projects = this.memoryManager.projects.list();
        if (!projects.length) {
            return await message.reply('No projects currently registered.');
        }

        const list = projects.map(p => {
            const stack = p.stack?.slice(0, 3).join(', ') || 'N/A';
            const openTasks = p.tasks?.length ? `(${p.tasks.length} open tasks)` : '';
            return `**${p.name}** [${p.status}]\n_${p.category}_ • Stack: \`${stack}\` ${openTasks}\nID: \`${p.id}\``;
        }).join('\n\n');

        const embed = new EmbedBuilder()
            .setTitle('Lance\'s Tracked Projects')
            .setColor(0x1d3557)
            .setDescription(list)
            .setFooter({ text: 'Use !project <id> to view architecture & roadmap' });

        return await message.reply({ embeds: [embed] });
    }

    async cmdProject(message, args) {
        if (!args.length) {
            return await message.reply('Specify a project ID or name. Example: `!project balik-belongings` or `!project portfolio`');
        }

        // Subcommand: !project task <id> <task>
        if (args[0].toLowerCase() === 'task') {
            if (!this.isOwner(message)) {
                return await message.reply('Only Lance can add tasks to tracked projects.');
            }
            const projId = args[1];
            const taskText = args.slice(2).join(' ').trim();
            if (!projId || !taskText) {
                return await message.reply('Usage: `!project task <project-id> <task text>`');
            }

            const updated = this.memoryManager.projects.addTask(projId, taskText);
            if (!updated) {
                return await message.reply(`Project "${projId}" not found. Check \`!projects\` for valid IDs.`);
            }

            return await message.reply(`Added task to **${updated.name}**: "${taskText}"`);
        }

        const query = args.join(' ').trim();
        const p = this.memoryManager.projects.find(query);

        if (!p) {
            return await message.reply(`Could not find project matching "${query}". Use \`!projects\` to see available IDs.`);
        }

        const embed = new EmbedBuilder()
            .setTitle(`${p.name} [${p.status}]`)
            .setColor(0x457b9d)
            .setDescription(p.description)
            .addFields(
                { name: 'Category', value: p.category, inline: true },
                { name: 'Tech Stack', value: p.stack?.join(', ') || 'N/A', inline: true },
                {
                    name: 'Key Highlights',
                    value: p.highlights?.length ? p.highlights.map(h => `• ${h}`).join('\n') : 'None recorded',
                    inline: false
                },
                {
                    name: 'Active Tasks / Roadmap',
                    value: p.tasks?.length ? p.tasks.map(t => `• [ ] ${t}`).join('\n') : 'No open tasks recorded',
                    inline: false
                }
            )
            .setFooter({ text: `ID: ${p.id} • Use !project task ${p.id} <text> to add tasks` });

        return await message.reply({ embeds: [embed] });
    }

    async cmdStandup(message) {
        const profile = this.memoryManager.profile.getProfile();
        const projects = this.memoryManager.projects.list();

        const activeProjects = projects.filter(p => p.status === 'Active');
        const tasksSummary = activeProjects
            .filter(p => p.tasks?.length)
            .map(p => `**${p.name}**:\n${p.tasks.slice(0, 2).map(t => `  - ${t}`).join('\n')}`)
            .join('\n');

        const goals = profile.goals?.slice(0, 3).map(g => `• ${g}`).join('\n') || 'None set';

        const embed = new EmbedBuilder()
            .setTitle('Daily Check-in & Focus Plan')
            .setColor(0x0077b6)
            .setDescription(`Good focus starts with clear priorities. Here is your current active roadmap, Lance:`)
            .addFields(
                { name: 'Core Goals', value: goals, inline: false },
                { name: 'Pending Tasks on Active Projects', value: tasksSummary || 'All caught up!', inline: false },
                {
                    name: 'Next Steps',
                    value: 'What is your single main target today? Tell me what you want to focus on and we will lock it in.'
                }
            )
            .setFooter({ text: 'ZenBot Standup' })
            .setTimestamp();

        return await message.reply({ embeds: [embed] });
    }

    async cmdPing(message) {
        const ping = Date.now() - message.createdTimestamp;
        return await message.reply(`Pong: **${ping}ms**.`);
    }

    async cmdRemember(message, factText) {
        if (!factText) {
            return await message.reply('Please provide something to remember. Example: `!remember I prefer TypeScript for frontend`');
        }

        const entry = this.memoryManager.facts.addFact(factText);
        return await message.reply(`Noted [${entry.category}]: "${entry.fact}"`);
    }

    async cmdListFacts(message, searchQuery) {
        const facts = searchQuery
            ? this.memoryManager.facts.search(searchQuery, 10)
            : this.memoryManager.facts.listFacts(10);

        if (!facts.length) {
            return await message.reply(searchQuery ? `No facts found matching "${searchQuery}".` : 'No remembered facts yet. Use `!remember <fact>` to record one.');
        }

        const list = facts
            .map((f, i) => `${i + 1}. [${f.category}] ${f.fact} (ID: \`${f.id}\`)`)
            .join('\n');

        const embed = new EmbedBuilder()
            .setTitle(searchQuery ? `Search Results for "${searchQuery}"` : 'Stored Personal Facts')
            .setColor(0x3d5a80)
            .setDescription(list)
            .setFooter({ text: 'Use !forget <id> to remove a fact' });

        return await message.reply({ embeds: [embed] });
    }

    async cmdForget(message, query) {
        if (!query) {
            return await message.reply('Specify the fact text or ID to forget. Example: `!forget TypeScript`');
        }

        const removed = this.memoryManager.facts.removeFact(query);
        if (removed) {
            return await message.reply(`Removed fact: "${removed.fact}"`);
        } else {
            return await message.reply(`Could not find a fact matching "${query}". Use \`!facts\` to view IDs.`);
        }
    }

    async cmdProfile(message) {
        const p = this.memoryManager.profile.getProfile();
        const embed = new EmbedBuilder()
            .setTitle(`Profile: ${p.userName}`)
            .setColor(0x293241)
            .setDescription(p.bio || 'Personal context for ZenBot')
            .addFields(
                { name: 'Active Goals', value: p.goals?.length ? p.goals.map(g => `• ${g}`).join('\n') : 'None set' },
                { name: 'Interests & Stack', value: p.interests?.length ? p.interests.join(', ') : 'None set' },
                { name: 'Preferences', value: `Tone: ${p.preferences?.tone || 'Default'}\nCode: ${p.preferences?.codeStyle || 'Clean'}` }
            )
            .setFooter({ text: 'Last Updated: ' + new Date(p.updatedAt).toLocaleDateString() });

        return await message.reply({ embeds: [embed] });
    }

    async cmdAddGoal(message, goalText) {
        if (!goalText) {
            return await message.reply('Please provide a goal. Example: `!addgoal Ship ZenBot to GitHub portfolio`');
        }

        this.memoryManager.profile.addGoal(goalText);
        return await message.reply(`Added goal: "${goalText}"`);
    }

    async cmdProvider(message, providerName) {
        if (!providerName) {
            const current = this.llmManager.currentProviderName;
            const available = Array.from(this.llmManager.providers.keys()).join(', ');
            return await message.reply(`Current provider is **${current}**. Available: \`${available}\`.\nSwitch using \`!provider groq\`, \`!provider gemini\`, or \`!provider hermes\`.`);
        }

        const parts = providerName.trim().split(/\s+/);
        const name = parts[0].toLowerCase();
        const isForce = parts[1]?.toLowerCase() === 'force';

        if (name === 'hermes' && !isForce) {
            const hermes = this.llmManager.getProvider('hermes');
            if (hermes) {
                const health = await hermes.checkHealth();
                if (!health.online) {
                    return await message.reply(
                        `⚠️ Hermes endpoint (\`${health.endpoint}\`) is currently offline or unreachable (${health.error || 'Connection refused'}).\n` +
                        `To run local Hermes for 100% free unlimited RPM, run this in your terminal:\n` +
                        `\`ollama run hermes3:8b\`\n` +
                        `*(If you are starting it now and want to switch anyway, type \`!provider hermes force\`)*`
                    );
                }
            }
        }

        try {
            const switched = this.llmManager.setProvider(name);
            const provider = this.llmManager.getCurrentProvider();
            return await message.reply(`Active provider switched to **${switched.toUpperCase()}** (Model: \`${provider.model}\`).`);
        } catch (err) {
            return await message.reply(`Failed to switch: ${err.message}`);
        }
    }

    async cmdModel(message, modelName) {
        if (!modelName) {
            const provider = this.llmManager.getCurrentProvider();
            return await message.reply(`Current model for **${this.llmManager.currentProviderName}** is \`${provider.model}\`.`);
        }

        try {
            const newModel = this.llmManager.setModel(modelName);
            return await message.reply(`Model updated to \`${newModel}\` for **${this.llmManager.currentProviderName}**.`);
        } catch (err) {
            return await message.reply(`Error updating model: ${err.message}`);
        }
    }

    async cmdTokens(message, argText) {
        if (!this.messageHandler) return;
        const arg = argText.toLowerCase().trim();
        if (arg === 'on') {
            this.messageHandler.showTokens = true;
            return await message.reply('In-chat token indicator enabled.');
        } else if (arg === 'off') {
            this.messageHandler.showTokens = false;
            return await message.reply('In-chat token indicator disabled.');
        }
        this.messageHandler.showTokens = !this.messageHandler.showTokens;
        return await message.reply(`In-chat token indicator is now **${this.messageHandler.showTokens ? 'ON' : 'OFF'}**.`);
    }

    async cmdRoast(message, args) {
        if (!this.isOwner(message)) {
            const speaker = message.member?.displayName || message.author.username;
            return await message.reply(`Nice try, ${speaker}. Only Lance has the clearance to order hits. Sit back down.`);
        }

        let targetUser = null;
        let targetContent = '';

        // 1. Check if replying to a specific message
        if (message.reference && message.reference.messageId) {
            try {
                const refMsg = await message.channel.messages.fetch(message.reference.messageId);
                if (refMsg) {
                    targetUser = refMsg.author;
                    targetContent = refMsg.content;
                }
            } catch (e) {
                logger.warn(`Could not fetch referenced message for roast: ${e.message}`);
            }
        }

        // 2. Check mentions in command message
        const botId = this.messageHandler?.client?.user?.id || message.client?.user?.id;
        const mentioned = message.mentions?.users ? message.mentions.users.filter(u => u.id !== botId).first() : null;
        if (mentioned) {
            targetUser = mentioned;
        }

        // 3. Prevent self-roasting or shooting the boss
        if (targetUser && targetUser.id === botId) {
            return await message.reply('I am not roasting myself, Lance. I carry this entire server.');
        }
        if (targetUser && targetUser.id === message.author.id && !args.length) {
            return await message.reply('I work for you, Lance. Pick a real victim.');
        }

        let targetName = '';
        let reason = '';

        if (targetUser) {
            const member = message.guild?.members.cache.get(targetUser.id);
            targetName = member?.displayName || targetUser.username;
            reason = args.filter(a => !a.startsWith('<@')).join(' ').trim();
        } else if (args.length > 0) {
            targetName = args[0];
            reason = args.slice(1).join(' ').trim();
        }

        // 4. If target is "him" or empty, resolve to the last person who spoke in the channel
        if ((!targetUser && (!targetName || targetName.toLowerCase() === 'him')) && message.channel.isTextBased()) {
            try {
                const recent = await message.channel.messages.fetch({ limit: 6 });
                const lastOtherMsg = recent.find(m => m.id !== message.id && m.author.id !== message.author.id && !m.author.bot);
                if (lastOtherMsg) {
                    targetUser = lastOtherMsg.author;
                    targetName = lastOtherMsg.member?.displayName || lastOtherMsg.author.username;
                    targetContent = lastOtherMsg.content;
                }
            } catch (e) {}
        }

        if (!targetName) {
            return await message.reply('Give me a victim: reply to their message with `!roast`, tag them (`!roast @user`), or use `!roast him`.');
        }

        try {
            await message.channel.sendTyping();
        } catch (e) {}

        const roastSystemPrompt = (
            `You are ZenBot, Lance's fiercely loyal, hyper-intelligent, and aggressively petty AI companion. ` +
            `Lance has specifically authorized you to ruthlessly roast, cook, and verbally dismantle a target in this Discord chat.\n\n` +
            `ROAST RULES:\n` +
            `- Tone: Deadpan, razor-sharp, viciously petty, sarcastic, and hilarious Discord developer/gamer banter.\n` +
            `- Do NOT use generic cheesy dad jokes or bland insults. Make it feel personal, hyper-specific, and cutting.\n` +
            `- Call them out mercilessly on their skill issues, logic flaws, excuses, or whatever context/quote Lance provided.\n` +
            `- Length: 1 to 2 short, punchy paragraphs (maximum 4 sentences total). Every single word must hit like a freight train.\n` +
            `- Zero generic AI filler ("Oh, you want a roast?", "Let's talk about...", "Here goes nothing"). Jump straight for the jugular.\n` +
            `- Zero emoji spam. At most 1 subtle reaction emoji or none at all.\n` +
            `- Address the target directly as "${targetName}".`
        );

        let promptContent = `Target: ${targetName}.\n`;
        if (targetContent) {
            promptContent += `What they just said in chat: "${targetContent}"\n`;
        }
        if (reason) {
            promptContent += `Context / ammunition from Lance: "${reason}"\n`;
        }

        // Special inside lore for Ed (edvtl)
        const isEd = targetName.toLowerCase().includes('ed') ||
            targetUser?.username?.toLowerCase().includes('ed') ||
            targetUser?.displayName?.toLowerCase().includes('ed') ||
            reason.toLowerCase().includes('ed');

        if (isEd) {
            promptContent += `\nSPECIAL INSIDE LORE AGAINST ED:\n` +
                `- He is Bisaya (the whole server's favorite joke; bot status is 'Bisaya si Ed').\n` +
                `- He is a certified simp who immediately ditches, ghosts, and abandons his friends/homies the second his girlfriend breathes.\n` +
                `- He has zero loyalty to the squad, drops the boys mid-game or mid-call for his girl.\n` +
                `- Roast him brutally and specifically for abandoning his friends for his girl and being Bisaya.\n`;
        }

        promptContent += `Cook them with maximum pettiness.`;

        try {
            const response = await this.llmManager.chat([
                { role: 'system', content: roastSystemPrompt },
                { role: 'user', content: promptContent }
            ]);

            return await message.reply(response.content);
        } catch (error) {
            logger.error(`Roast generation failed: ${error.message}`);
            return await message.reply(`Failed to cook ${targetName}: ${error.message}`);
        }
    }

    async cmdSummarize(message, args) {
        const query = args.join(' ').trim();
        const limitMatch = query.match(/\b(\d{1,3})\b/);
        const limit = limitMatch ? parseInt(limitMatch[1], 10) : 35;

        // Strip numbers from query to isolate channel/guild names
        const searchPhrase = query.replace(/\b\d{1,3}\b/g, '').trim();

        // Resolve target channel (current channel or across connected servers)
        const targetChannel = this.channelHistory
            ? this.channelHistory.resolveTargetChannel(searchPhrase, message.channel)
            : message.channel;

        if (!targetChannel) {
            return await message.reply('Could not identify which channel to summarize. Usage: `!summarize [channel or server name] [count]`. Example: `!summarize banorant` or `!summarize 40`.');
        }

        try {
            await message.channel.sendTyping();
        } catch (e) {}

        const { transcript, messageCount, channelName, guildName, error } =
            await this.channelHistory.fetchRecentTranscript(targetChannel, limit);

        if (error) {
            return await message.reply(`Could not read messages from #${channelName}: ${error}`);
        }

        if (!transcript || messageCount === 0) {
            return await message.reply(`No recent messages found in #${channelName} (${guildName}).`);
        }

        const summaryPrompt = (
            `You are ZenBot. Summarize the following recent Discord chat transcript from #${channelName} in ${guildName}.\n\n` +
            `TRANSCRIPT (${messageCount} messages):\n` +
            `${transcript}\n\n` +
            `SUMMARY INSTRUCTIONS:\n` +
            `- Be compact, sharp, and Discord-friendly (peer dev/gamer tone).\n` +
            `- NEVER USE MARKDOWN TABLES. Always use clean bold headers and indented bullet points.\n` +
            `- Structure:\n` +
            `  • **Core Topics**: What was being talked about\n` +
            `  • **Key Highlights & Inputs**: Notable points from specific members\n` +
            `  • **Current Vibe / Next Steps**: Any plans, decisions, or ongoing banter\n` +
            `- Zero emoji spam. Maximum 1 subtle reaction emoji or none.\n` +
            `- Avoid generic opening fluff ("Sure, here is..."). Jump straight into the recap.`
        );

        try {
            const response = await this.llmManager.chat([
                { role: 'system', content: summaryPrompt },
                { role: 'user', content: `Summarize the recent discussion in #${channelName}.` }
            ]);

            const header = `**Chat Recap: #${channelName} (${guildName}) [Last ${messageCount} messages]**\n\n`;
            const chunks = splitMessage(header + response.content, 1950);
            for (const chunk of chunks) {
                await message.reply(chunk);
            }
        } catch (err) {
            logger.error(`Failed to summarize channel #${channelName}: ${err.message}`);
            return await message.reply(`Error generating summary for #${channelName}: ${err.message}`);
        }
    }

    async cmdRoll(message, args) {
        const raw = args.join(' ').trim();
        const diceRegex = /^(\d{1,2})?d(\d{1,4})(?:([+-])(\d{1,3}))?$/i;

        let count = 1;
        let sides = 20;
        let mod = 0;
        let action = '';

        if (args.length > 0 && diceRegex.test(args[0])) {
            const match = args[0].match(diceRegex);
            count = match[1] ? Math.min(parseInt(match[1], 10), 30) : 1;
            sides = Math.min(parseInt(match[2], 10), 1000);
            if (match[3] && match[4]) {
                const val = parseInt(match[4], 10);
                mod = match[3] === '-' ? -val : val;
            }
            action = args.slice(1).join(' ').trim();
        } else {
            action = raw;
            count = 1;
            sides = 20;
        }

        const rolls = [];
        for (let i = 0; i < count; i++) {
            rolls.push(Math.floor(Math.random() * sides) + 1);
        }
        const sum = rolls.reduce((a, b) => a + b, 0);
        const total = sum + mod;

        let tier = 'Standard';
        if (sides === 20 && count === 1) {
            if (rolls[0] === 20) tier = 'CRITICAL SUCCESS (Nat 20)';
            else if (rolls[0] === 1) tier = 'CRITICAL FAILURE (Nat 1)';
            else if (total >= 15) tier = 'SUCCESS';
            else if (total >= 10) tier = 'MIXED SUCCESS';
            else tier = 'FAILURE';
        }

        const modStr = mod !== 0 ? (mod > 0 ? `+${mod}` : `${mod}`) : '';
        const rollDisplay = count === 1 && mod === 0 ? `**${total}**` : `[${rolls.join(', ')}]${modStr ? ' ' + modStr : ''} = **${total}**`;

        // If no narrative action provided, return fast instant calculation
        if (!action) {
            let replyText = `🎲 Rolled **${count}d${sides}${modStr}**: ${rollDisplay}`;
            if (sides === 20 && count === 1) {
                replyText += ` — **${tier}**`;
            }
            return await message.reply(replyText);
        }

        // Narrative action provided: generate witty D&D DM adjudication
        try {
            await message.channel.sendTyping();
        } catch (e) {}

        const speakerName = message.member?.displayName || message.author.username;
        const dmPrompt = (
            `You are ZenBot acting as a witty, deadpan D&D Dungeon Master in a Discord chat. ` +
            `The player (${speakerName}) made a D&D check or decision on: "${action}". ` +
            `They rolled ${total} on a d${sides}${modStr} -> Result: ${tier}.\n\n` +
            `RULES:\n` +
            `- Describe the brief, hilarious consequence or verdict in 1 to 2 punchy sentences.\n` +
            `- Match the outcome to the roll (${tier}). A Nat 20 is legendary, a Nat 1 is a catastrophic backfire, a Mixed Success has an awkward catch.\n` +
            `- Deadpan, sharp Discord banter tone. Zero generic AI filler. Zero emoji spam.`
        );

        try {
            const response = await this.llmManager.chat([
                { role: 'system', content: dmPrompt },
                { role: 'user', content: `Adjudicate the outcome for: "${action}".` }
            ]);

            const header = `🎲 **D&D Check: "${action}"**\n` +
                `Rolled **${count}d${sides}${modStr}**: ${rollDisplay} — **${tier}**\n\n`;

            return await message.reply(header + response.content.trim());
        } catch (err) {
            logger.warn(`DM adjudication failed: ${err.message}`);
            return await message.reply(`🎲 Rolled **${count}d${sides}${modStr}**: ${rollDisplay} — **${tier}** for *"${action}"*`);
        }
    }

    async cmdChoose(message, args) {
        const raw = args.join(' ').trim();
        if (!raw) {
            return await message.reply('Usage: `!choose <option 1>, <option 2>, <option 3>` or `!choose sleep or code`');
        }

        let options = [];
        if (raw.includes(',')) {
            options = raw.split(',').map(s => s.trim()).filter(Boolean);
        } else if (/\s+or\s+/i.test(raw)) {
            options = raw.split(/\s+or\s+/i).map(s => s.trim()).filter(Boolean);
        } else {
            options = raw.split(/\s+/).filter(Boolean);
        }

        if (options.length < 2) {
            return await message.reply('Please give me at least 2 options to choose between. Example: `!choose valorant, sleep, code`');
        }

        const rollIdx = Math.floor(Math.random() * options.length);
        const chosen = options[rollIdx];

        return await message.reply(`🎲 **Fate has chosen**: **${chosen}** *(d${options.length} rolled ${rollIdx + 1})*`);
    }

    async cmdCoin(message) {
        const isHeads = Math.random() < 0.5;
        const flip = isHeads ? 'Heads' : 'Tails';
        return await message.reply(`🪙 The coin landed on: **${flip}**.`);
    }

    async cmdClear(message) {
        this.memoryManager.clearShortTerm(message.channel.id);
        return await message.reply('Short-term conversation history for this channel cleared.');
    }

    async cmdHumor(message, argText) {
        const levels = this.config.persona.humorLevels;
        const current = this.config.persona.humorIntensity ?? 2;

        if (!argText) {
            const curInfo = levels[current] || levels[2];
            const list = Object.entries(levels)
                .map(([lvl, info]) => `${lvl === String(current) ? '▶ ' : '  '}**Level ${lvl}**: ${info.label} — _${info.desc}_`)
                .join('\n');

            const embed = new EmbedBuilder()
                .setTitle('ZenBot Humor Intensity')
                .setColor(0x7209b7)
                .setDescription(
                    `Current Setting: **Level ${current} (${curInfo.label})**\n_${curInfo.desc}_\n\n` +
                    `**Available Levels:**\n${list}\n\n` +
                    `*Lance (bot owner) can change this with \`!humor <0-5>\`.*`
                )
                .setFooter({ text: 'Default: Level 2 (Naturally Humorous)' });

            return await message.reply({ embeds: [embed] });
        }

        if (!this.isOwner(message)) {
            const curInfo = levels[current] || levels[2];
            return await message.reply(`Only Lance (bot owner) can change the humor intensity. Current setting is **Level ${current}** (${curInfo.label}).`);
        }

        const targetLevel = parseInt(argText.trim(), 10);
        if (isNaN(targetLevel) || targetLevel < 0 || targetLevel > 5) {
            return await message.reply('Please specify a humor level between **0** and **5**. Example: `!humor 2` or `!humor 4`.');
        }

        // Update in-memory config
        this.config.persona.humorIntensity = targetLevel;

        // Persist to zen.env if present
        try {
            const zenEnvPath = path.join(this.config.paths.root, 'zen.env');
            if (fs.existsSync(zenEnvPath)) {
                let envContent = fs.readFileSync(zenEnvPath, 'utf8');
                if (/^HUMOR_INTENSITY=.*$/m.test(envContent)) {
                    envContent = envContent.replace(/^HUMOR_INTENSITY=.*$/m, `HUMOR_INTENSITY=${targetLevel}`);
                } else {
                    envContent = envContent.trimEnd() + `\nHUMOR_INTENSITY=${targetLevel}\n`;
                }
                fs.writeFileSync(zenEnvPath, envContent, 'utf8');
            }
        } catch (e) {
            logger.warn(`Could not persist HUMOR_INTENSITY to zen.env: ${e.message}`);
        }

        const newInfo = levels[targetLevel];
        return await message.reply(
            `Humor intensity set to **Level ${targetLevel}** (${newInfo.label}).\n` +
            `_${newInfo.desc}_`
        );
    }

    /**
     * Manages Lance's availability & inactivity detection status or manual override.
     */
    async cmdAvailability(message, argText, originalCmd = 'availability') {
        if (!this.ownerAvailability) {
            return await message.reply('Owner availability service is not initialized.');
        }

        const raw = (argText || '').trim();

        // Direct shortcuts: !away [reason/duration], !afk [reason/duration]
        if (originalCmd === 'away' || originalCmd === 'afk') {
            const result = this.ownerAvailability.setManualState('away', raw || null);
            return await message.reply(`✅ ${result.message}`);
        }

        // Direct shortcut: !sleep [duration]
        if (originalCmd === 'sleep') {
            const result = this.ownerAvailability.setManualState('sleep', raw || null);
            return await message.reply(`✅ ${result.message}`);
        }

        // Direct shortcut: !back
        if (originalCmd === 'back') {
            const result = this.ownerAvailability.setManualState('auto');
            return await message.reply(`✅ ${result.message}`);
        }

        // !availability or !avail without args -> show status embed + interactive buttons
        if (!raw || raw.toLowerCase() === 'status') {
            const embed = this.ownerAvailability.getStatusEmbed();
            const components = (this.isOwner(message) && this.ownerAvailability.buildStatusComponents)
                ? this.ownerAvailability.buildStatusComponents()
                : [];
            return await message.reply({ embeds: [embed], components });
        }

        const [action, ...restParts] = raw.split(/\s+/);
        const reasonOrDuration = restParts.join(' ').trim();
        const result = this.ownerAvailability.setManualState(action, reasonOrDuration || null);

        if (result.error) {
            return await message.reply(`⚠️ ${result.error}`);
        }

        return await message.reply(`✅ ${result.message}`);
    }

    /**
     * Interactive Acads & Flashcard Study System
     * Supports:
     * - !study notes <text> (Mode 1: Ingestion)
     * - !study quiz [deck] / !quiz [deck] (Mode 2: Review)
     * - !study stop / !quiz stop
     * - !study decks
     * - !study clear [deck]
     */
    /**
     * Interactive Acads & Flashcard Study System with Complete CRUD
     * Supports:
     * - !study use <deck> / !study switch <deck> (Set active deck)
     * - !study create <deck> (Create new deck)
     * - !study decks / !study list (List decks, showing active)
     * - !study view [deck] (Inspect deck cards with spoiler answers)
     * - !study rename <old> <new> (Rename deck)
     * - !study delete <deck> (Delete deck)
     * - !study clear [deck] (Clear cards in deck)
     * - !study addcard <answer> | <description> (Manual card add)
     * - !study remove <term_or_index> (Delete single card)
     * - !study notes <text> (Mode 1: Ingestion into active/named deck)
     * - !study quiz [deck] / !quiz [deck] (Mode 2: Review active/named deck)
     * - !study stop / !quiz stop (End session)
     */
    async cmdStudy(message, args = [], originalCmd = 'study') {
        if (!this.studyService) {
            return await message.reply('Study service is not initialized.');
        }

        const sub = (args[0] || '').toLowerCase();
        const rest = args.slice(1).join(' ').trim();
        const channelId = message.channel?.id;

        // Check if directly invoked as !quiz or !review
        if (originalCmd === 'quiz' || originalCmd === 'review') {
            if (sub === 'stop' || sub === 'quit' || sub === 'cancel' || sub === 'end') {
                if (!this.studyService.hasActiveSession(channelId)) {
                    return await message.reply('No active review session in this channel.');
                }
                const score = this.studyService.endSession(channelId);
                if (score && score.total > 0) {
                    return await message.reply(`🛑 **Study Session Ended.**\nScore: **${score.correct}/${score.total}** (${score.percentage}%)\nGood work!`);
                }
                return await message.reply('🛑 **Study Session Ended.**');
            }

            const deckName = sub || this.studyService.getActiveDeck(channelId);
            const review = this.studyService.startReview(channelId, message.author?.id || message.user?.id, deckName);
            if (!review.success) {
                return await message.reply(review.message);
            }
            return await message.reply(`📚 **Review Started** [Deck: *${review.deckName}* | ${review.totalCards} cards]\nType your answer directly in chat, or type **"stop"** to quit anytime.\n\n**${review.description}**`);
        }

        // 1. SET / SWITCH ACTIVE DECK
        if (sub === 'use' || sub === 'set' || sub === 'switch') {
            if (!rest) {
                const current = this.studyService.getActiveDeck(channelId);
                return await message.reply(`Current active deck is **${current}**. To switch: \`!study use <deck_name>\``);
            }
            const res = this.studyService.setActiveDeck(channelId, rest);
            return await message.reply(res.message);
        }

        // 2. CREATE DECK
        if (sub === 'create' || sub === 'new' || sub === 'adddeck') {
            if (!rest) {
                return await message.reply('Please specify a deck name: `!study create <name>`');
            }
            const res = this.studyService.createDeck(rest);
            return await message.reply(res.message);
        }

        // 3. RENAME DECK
        if (sub === 'rename') {
            const parts = rest.split(/\s+/);
            if (parts.length < 2) {
                return await message.reply('Usage: `!study rename <old_name> <new_name>`');
            }
            const res = this.studyService.renameDeck(parts[0], parts[1], channelId);
            return await message.reply(res.message);
        }

        // 4. DELETE DECK
        if (sub === 'delete' || sub === 'drop' || sub === 'removedeck') {
            if (!rest) {
                return await message.reply('Please specify the deck to delete: `!study delete <deck_name>`');
            }
            const res = this.studyService.deleteDeck(rest);
            return await message.reply(res.message);
        }

        // 5. VIEW / INSPECT DECK CARDS (PAGINATED EMBED WITH BUTTONS)
        if (sub === 'view' || sub === 'cards' || sub === 'inspect') {
            let deckName = null;
            let page = 1;
            const parts = rest.split(/\s+/).filter(Boolean);

            if (parts.length === 1) {
                if (/^\d+$/.test(parts[0])) {
                    page = parseInt(parts[0], 10);
                } else {
                    deckName = parts[0];
                }
            } else if (parts.length >= 2) {
                if (/^\d+$/.test(parts[parts.length - 1])) {
                    page = parseInt(parts[parts.length - 1], 10);
                    deckName = parts.slice(0, -1).join(' ');
                } else {
                    deckName = parts.join(' ');
                }
            }

            if (!deckName) {
                deckName = this.studyService.getActiveDeck(channelId);
            }

            const deckInfo = this.studyService.getDeck(deckName, channelId);
            if (!deckInfo.cards || deckInfo.cards.length === 0) {
                return await message.reply(`Deck **${deckInfo.name}** is empty. Ingest notes with \`!study notes <text>\` or add cards with \`!study addcard <answer> | <description>\`.`);
            }

            const PAGE_SIZE = 5;
            const totalCards = deckInfo.cards.length;
            const totalPages = Math.max(1, Math.ceil(totalCards / PAGE_SIZE));
            let currentPage = Math.min(Math.max(1, isNaN(page) ? 1 : page), totalPages);

            const buildEmbed = (p) => {
                const start = (p - 1) * PAGE_SIZE;
                const currentCards = deckInfo.cards.slice(start, start + PAGE_SIZE);

                const cardLines = currentCards.map((c, i) => {
                    const num = start + i + 1;
                    let desc = (c.description || '').trim();
                    if (desc.length > 350) desc = desc.slice(0, 347) + '...';
                    return `**${num}.** ${desc}\n↪ ||**${c.answer}**||`;
                });

                return new EmbedBuilder()
                    .setTitle(`📖 Deck: ${deckInfo.name} (${totalCards} card${totalCards === 1 ? '' : 's'})${deckInfo.isActive ? ' ⭐ [ACTIVE]' : ''}`)
                    .setDescription(cardLines.join('\n\n'))
                    .setColor(0x4361ee)
                    .setFooter({
                        text: `Page ${p} of ${totalPages} (Cards ${start + 1}–${Math.min(start + currentCards.length, totalCards)} of ${totalCards}) • Use !study view [page] or buttons`
                    });
            };

            const buildButtons = (p) => {
                if (totalPages <= 1) return [];
                return [
                    new ActionRowBuilder().addComponents(
                        new ButtonBuilder()
                            .setCustomId('study_view_prev')
                            .setLabel('◀️ Prev')
                            .setStyle(ButtonStyle.Secondary)
                            .setDisabled(p <= 1),
                        new ButtonBuilder()
                            .setCustomId('study_view_badge')
                            .setLabel(`${p} / ${totalPages}`)
                            .setStyle(ButtonStyle.Primary)
                            .setDisabled(true),
                        new ButtonBuilder()
                            .setCustomId('study_view_next')
                            .setLabel('Next ▶️')
                            .setStyle(ButtonStyle.Secondary)
                            .setDisabled(p >= totalPages)
                    )
                ];
            };

            const sentMsg = await message.reply({
                embeds: [buildEmbed(currentPage)],
                components: buildButtons(currentPage)
            });

            if (totalPages > 1 && sentMsg && typeof sentMsg.createMessageComponentCollector === 'function') {
                const authorId = message.author?.id || message.user?.id;
                const collector = sentMsg.createMessageComponentCollector({
                    filter: (i) => !authorId || i.user.id === authorId,
                    time: 180000 // 3 minutes
                });

                collector.on('collect', async (interaction) => {
                    if (interaction.customId === 'study_view_prev') {
                        currentPage = Math.max(1, currentPage - 1);
                    } else if (interaction.customId === 'study_view_next') {
                        currentPage = Math.min(totalPages, currentPage + 1);
                    }

                    try {
                        await interaction.update({
                            embeds: [buildEmbed(currentPage)],
                            components: buildButtons(currentPage)
                        });
                    } catch (e) {
                        logger.warn(`Could not update study view pagination: ${e.message}`);
                    }
                });

                collector.on('end', async () => {
                    try {
                        const disabledRow = new ActionRowBuilder().addComponents(
                            new ButtonBuilder().setCustomId('study_view_prev').setLabel('◀️ Prev').setStyle(ButtonStyle.Secondary).setDisabled(true),
                            new ButtonBuilder().setCustomId('study_view_badge').setLabel(`${currentPage} / ${totalPages}`).setStyle(ButtonStyle.Primary).setDisabled(true),
                            new ButtonBuilder().setCustomId('study_view_next').setLabel('Next ▶️').setStyle(ButtonStyle.Secondary).setDisabled(true)
                        );
                        await sentMsg.edit({ components: [disabledRow] });
                    } catch (e) {}
                });
            }

            return sentMsg;
        }

        // 6. ADD SINGLE CARD MANUALLY
        if (sub === 'addcard') {
            const parts = rest.split('|');
            if (parts.length < 2) {
                return await message.reply('Usage: `!study addcard <answer> | <description>`');
            }
            const answer = parts[0].trim();
            const description = parts.slice(1).join('|').trim();
            const activeDeck = this.studyService.getActiveDeck(channelId);
            const res = this.studyService.addCard(activeDeck, answer, description);
            return await message.reply(res.message);
        }

        // 7. DELETE SINGLE CARD
        if (sub === 'removecard' || sub === 'deletecard' || sub === 'remove') {
            if (!rest) {
                return await message.reply('Usage: `!study remove <term_or_number>` (removes matching card from active deck)');
            }
            const activeDeck = this.studyService.getActiveDeck(channelId);
            const res = this.studyService.deleteCard(activeDeck, rest);
            return await message.reply(res.message);
        }

        // 8. LIST DECKS
        if (sub === 'decks' || sub === 'list') {
            const decks = this.studyService.listDecks(channelId);
            if (decks.length === 0) {
                return await message.reply('No study decks found. Use `!study create <name>` or `!study notes <text>` to create your first deck!');
            }
            const lines = decks.map(d =>
                `• **${d.name}**: ${d.cardCount} card${d.cardCount === 1 ? '' : 's'}${d.isActive ? ' ⭐ **[ACTIVE]**' : ''}`
            );
            const content = `📂 **Study Decks**:\n${lines.join('\n')}\n\nSwitch active deck with \`!study use <name>\` or start review with \`!quiz\`!`;
            if (content.length <= 1900) {
                return await message.reply(content);
            }
            const chunks = splitMessage(content, 1900);
            for (const chunk of chunks) {
                await message.reply(chunk);
            }
            return;
        }

        // 9. CLEAR DECK CARDS
        if (sub === 'clear') {
            const deckName = rest || this.studyService.getActiveDeck(channelId);
            const res = this.studyService.clearDeck(deckName, channelId);
            return await message.reply(res.message);
        }

        // 10. INGEST NOTES
        if (sub === 'notes' || sub === 'ingest' || sub === 'add') {
            let attachmentText = null;
            if (message.attachments?.size > 0) {
                const textAtt = message.attachments.find(att =>
                    att.name?.endsWith('.txt') || att.name?.endsWith('.md')
                );
                if (textAtt && textAtt.size < 500000) {
                    try {
                        const res = await fetch(textAtt.url);
                        attachmentText = await res.text();
                    } catch (err) {
                        logger.warn(`Could not fetch attachment text: ${err.message}`);
                    }
                }
            }

            const content = attachmentText ? `${rest}\n\n${attachmentText}` : rest;
            if (!content || content.length < 5) {
                return await message.reply('Please provide your notes or attach a `.txt`/`.md` file: `!study notes <paste notes here>`');
            }

            try {
                if (typeof message.channel?.sendTyping === 'function') {
                    await message.channel.sendTyping();
                }
            } catch (e) {}

            const activeDeck = this.studyService.getActiveDeck(channelId);
            const res = await this.studyService.ingestNotes(content, activeDeck, channelId);
            if (res.success && res.addedCount > 0) {
                // MODE 1: Ingestion response rule:
                // "Reply ONLY with a brief confirmation of how many terms were saved and ask if the user is ready to begin the review. Do not list the terms."
                return await message.reply(`Saved **${res.addedCount}** terms to deck **${res.deckName}**! Ready to begin? (Reply **"Quiz me"** or type \`!quiz\` when you're ready)`);
            } else if (res.success) {
                return await message.reply('No distinct terms and definitions could be extracted from those notes. Make sure to provide concepts with descriptions or definitions!');
            } else {
                return await message.reply(`Failed to parse notes: ${res.error || 'Unknown error'}`);
            }
        }

        // 11. START REVIEW / QUIZ
        if (sub === 'quiz' || sub === 'start' || sub === 'review') {
            const deckName = rest || this.studyService.getActiveDeck(channelId);
            const review = this.studyService.startReview(channelId, message.author?.id || message.user?.id, deckName);
            if (!review.success) {
                return await message.reply(review.message);
            }
            return await message.reply(`📚 **Review Started** [Deck: *${review.deckName}* | ${review.totalCards} cards]\nType your answer directly in chat, or type **"stop"** to quit anytime.\n\n**${review.description}**`);
        }

        // 12. STOP REVIEW
        if (sub === 'stop' || sub === 'quit' || sub === 'cancel' || sub === 'end') {
            if (!this.studyService.hasActiveSession(channelId)) {
                return await message.reply('No active review session in this channel.');
            }
            const score = this.studyService.endSession(channelId);
            if (score && score.total > 0) {
                return await message.reply(`🛑 **Study Session Ended.**\nScore: **${score.correct}/${score.total}** (${score.percentage}%)\nGood effort!`);
            }
            return await message.reply('🛑 **Study Session Ended.**');
        }

        return await message.reply(
            '**Interactive Acads & Flashcard Commands:**\n' +
            '• `!study use <deck>` — Set active deck for notes & quizzes\n' +
            '• `!study create <deck>` — Create a new study deck\n' +
            '• `!study decks` — List all decks & view active deck\n' +
            '• `!study view [deck]` — Inspect flashcards in a deck\n' +
            '• `!study rename <old> <new>` — Rename a deck\n' +
            '• `!study delete <deck>` — Delete a deck completely\n' +
            '• `!study clear [deck]` — Clear cards in a deck\n' +
            '• `!study notes <text>` — Ingest raw notes into active deck\n' +
            '• `!quiz [deck]` — Start interactive review session\n' +
            '• `!study stop` or `stop` — End review session\n' +
            '• `!study remove <term>` — Delete a single card from active deck'
        );
    }

    /**
     * Owner-only command to manage bot profile details:
     * - !bot [info|profile]
     * - !bot status <text>
     * - !bot activity <watching|playing|listening|competing> <text>
     * - !bot presence <online|idle|dnd>
     * - !bot bio <text>
     * - !bot name <new_name>
     * - !bot avatar <url>
     * - !setstatus <text>
     * - !setbio <text>
     */
    async cmdBot(message, args = [], originalCmd = 'bot') {
        if (!this.botProfileService) {
            return await message.reply('Bot profile service is not initialized.');
        }

        const client = this.client || message.client;

        // Shortcut: !setstatus <text>
        if (originalCmd === 'setstatus') {
            const text = args.join(' ').trim();
            if (!text) {
                return await message.reply('Usage: `!setstatus <status text>` (e.g. `!setstatus Watching over Lance`)');
            }
            const res = await this.botProfileService.setActivity(text, 'Watching', client);
            return await message.reply(`✅ ${res.message}`);
        }

        // Shortcut: !setbio <text>
        if (originalCmd === 'setbio') {
            const bioText = args.join(' ').trim();
            if (!bioText) {
                return await message.reply('Usage: `!setbio <bio text>`');
            }
            const res = await this.botProfileService.setBio(bioText, client, this.config.discord.token);
            return await message.reply(res.success ? `✅ ${res.message}` : `❌ ${res.message}`);
        }

        const sub = (args[0] || '').toLowerCase();
        const rest = args.slice(1).join(' ').trim();

        // 1. STATUS / ACTIVITY NAME
        if (sub === 'status') {
            if (!rest) {
                const p = this.botProfileService.getProfile();
                return await message.reply(`Current status: **${p.activityType} "${p.activity}"**\nTo change: \`!bot status <new text>\``);
            }
            const res = await this.botProfileService.setActivity(rest, null, client);
            return await message.reply(`✅ ${res.message}`);
        }

        // 2. ACTIVITY TYPE & TEXT
        if (sub === 'activity') {
            const validTypes = ['watching', 'playing', 'listening', 'competing', 'streaming', 'custom'];
            const firstWord = (args[1] || '').toLowerCase();
            let type = 'Watching';
            let activityText = '';

            if (validTypes.includes(firstWord)) {
                type = firstWord;
                activityText = args.slice(2).join(' ').trim();
            } else {
                activityText = args.slice(1).join(' ').trim();
            }

            if (!activityText) {
                return await message.reply('Usage: `!bot activity <watching|playing|listening|competing> <text>`\nExample: `!bot activity playing Valorant`');
            }

            const res = await this.botProfileService.setActivity(activityText, type, client);
            return await message.reply(`✅ ${res.message}`);
        }

        // 3. PRESENCE STATUS
        if (sub === 'presence' || sub === 'state') {
            if (!rest) {
                const p = this.botProfileService.getProfile();
                return await message.reply(`Current presence: **${p.presence.toUpperCase()}** (Options: \`online\`, \`idle\`, \`dnd\`)`);
            }
            const res = await this.botProfileService.setPresenceStatus(rest, client);
            return await message.reply(`✅ ${res.message}`);
        }

        // 4. BIO / ABOUT ME
        if (sub === 'bio' || sub === 'aboutme' || sub === 'desc' || sub === 'description') {
            if (!rest) {
                const currentBio = await this.botProfileService.fetchBio(this.config.discord.token);
                return await message.reply(`Current About Me bio:\n>>> ${currentBio || '_No bio set_'}\n\nTo update: \`!bot bio <new bio text>\``);
            }
            const res = await this.botProfileService.setBio(rest, client, this.config.discord.token);
            return await message.reply(res.success ? `✅ ${res.message}` : `❌ ${res.message}`);
        }

        // 5. USERNAME
        if (sub === 'name' || sub === 'username') {
            if (!rest) {
                return await message.reply(`Current username: **${client?.user?.username || 'ZenBot'}**\nTo change: \`!bot name <new_name>\` *(Discord limits this to 2 changes per hour)*`);
            }
            const res = await this.botProfileService.setUsername(rest, client);
            return await message.reply(res.success ? `✅ ${res.message}` : `❌ ${res.message}`);
        }

        // 6. AVATAR
        if (sub === 'avatar' || sub === 'icon' || sub === 'pfp') {
            let avatarUrl = rest;
            if (message.attachments?.size > 0) {
                const img = message.attachments.find(a => a.contentType?.startsWith('image/'));
                if (img) avatarUrl = img.url;
            }

            if (!avatarUrl) {
                return await message.reply('Please provide an image URL or attach an image: `!bot avatar <url>`');
            }

            const res = await this.botProfileService.setAvatar(avatarUrl, client);
            return await message.reply(res.success ? `✅ ${res.message}` : `❌ ${res.message}`);
        }

        // 7. DEFAULT: INFO / PROFILE EMBED
        const profile = this.botProfileService.getProfile();
        const user = client?.user;
        const uptimeSec = Math.floor(process.uptime());
        const uptimeStr = `${Math.floor(uptimeSec / 3600)}h ${Math.floor((uptimeSec % 3600) / 60)}m ${uptimeSec % 60}s`;

        const embed = new EmbedBuilder()
            .setTitle(`🤖 ${user?.username || 'ZenBot'} Profile & Presence`)
            .setColor(0x7209b7)
            .setThumbnail(user?.displayAvatarURL({ dynamic: true, size: 256 }) || null)
            .addFields(
                {
                    name: 'Status & Activity',
                    value: (
                        `• Presence: **${(profile.presence || 'online').toUpperCase()}**\n` +
                        `• Activity: **${profile.activityType || 'Watching'}** "${profile.activity || 'None'}"`
                    ),
                    inline: false
                },
                {
                    name: 'About Me (Bio)',
                    value: profile.bio ? `>>> ${profile.bio.slice(0, 800)}` : '_No bio set on application._',
                    inline: false
                },
                {
                    name: 'Client Details',
                    value: (
                        `• Tag: **${user?.tag || 'ZenBot#0000'}**\n` +
                        `• Bot ID: \`${user?.id || 'Unknown'}\`\n` +
                        `• Uptime: **${uptimeStr}**\n` +
                        `• Guilds: **${client?.guilds?.cache?.size || 0}** connected`
                    ),
                    inline: false
                },
                {
                    name: 'Owner Commands',
                    value: (
                        '`!bot status <text>` — Change status/activity\n' +
                        '`!bot activity <watching|playing|listening|competing> <text>`\n' +
                        '`!bot presence <online|idle|dnd>` — Online presence\n' +
                        '`!bot bio <text>` — Update Discord "About Me"\n' +
                        '`!bot name <name>` — Change username (2/hr limit)\n' +
                        '`!bot avatar <url>` — Change profile picture'
                    ),
                    inline: false
                }
            )
            .setFooter({ text: 'ZenBot Profile Manager • Persistent across restarts' })
            .setTimestamp();

        return await message.reply({ embeds: [embed] });
    }

    /**
     * Handles Discord Slash Commands, Interactive Buttons, and Modals.
     */
    async handleInteraction(interaction) {
        if (interaction.isButton()) {
            return await this.handleButtonInteraction(interaction);
        }
        if (interaction.isModalSubmit()) {
            return await this.handleModalSubmit(interaction);
        }
        if (!interaction.isChatInputCommand()) return;

        // Strict DM restriction: only the owner can interact with the bot in DMs
        if (!interaction.guild && !this.isOwner(interaction.user)) {
            logger.warn(`Rejected DM slash command from unauthorized user ${interaction.user.tag} (${interaction.user.id})`);
            return await interaction.reply({
                content: 'ZenBot direct messages are private and restricted to the bot owner.',
                flags: MessageFlags.Ephemeral
            });
        }

        const cmd = interaction.commandName.toLowerCase();
        logger.info(`Slash command /${cmd} from ${interaction.user.tag}`);

        // Record owner activity if Lance invoked a slash command
        if (this.ownerAvailability && this.isOwner(interaction.user)) {
            this.ownerAvailability.recordActivity({
                type: 'bot_interaction',
                channelId: interaction.channelId,
                guildId: interaction.guildId
            });
        }

        let isDeferred = false;
        const targetUserOption = interaction.options.getUser('target');
        const usersMap = new Map();
        if (targetUserOption) usersMap.set(targetUserOption.id, targetUserOption);

        const adapter = {
            author: interaction.user,
            member: interaction.member,
            channel: interaction.channel,
            guild: interaction.guild,
            client: interaction.client,
            createdTimestamp: interaction.createdTimestamp,
            mentions: {
                users: {
                    filter: (fn) => {
                        const arr = Array.from(usersMap.values()).filter(fn);
                        return {
                            first: () => arr[0] || null
                        };
                    }
                }
            },
            async reply(options) {
                const payload = typeof options === 'string' ? { content: options } : options;
                if (interaction.replied) {
                    return await interaction.followUp(payload);
                } else if (isDeferred || interaction.deferred) {
                    return await interaction.editReply(payload);
                } else {
                    const res = await interaction.reply({ ...payload, withResponse: true });
                    return res?.resource?.message || res;
                }
            }
        };

        const defer = async () => {
            if (!isDeferred && !interaction.replied && !interaction.deferred) {
                await interaction.deferReply();
                isDeferred = true;
            }
        };

        try {
            switch (cmd) {
                case 'help':
                    return await this.cmdHelp(adapter);

                case 'status':
                    return await this.cmdStatus(adapter);

                case 'limits':
                case 'usage':
                    return await this.cmdLimits(adapter);

                case 'humor':
                case 'intensity': {
                    const level = interaction.options.getInteger('level');
                    return await this.cmdHumor(adapter, level !== null ? String(level) : '');
                }

                case 'roast':
                case 'cook':
                case 'petty': {
                    await defer();
                    const target = interaction.options.getUser('target');
                    const name = interaction.options.getString('name') || '';
                    const topic = interaction.options.getString('topic') || '';

                    const roastArgs = [];
                    if (target) {
                        roastArgs.push(`<@${target.id}>`);
                    } else if (name) {
                        roastArgs.push(name);
                    }
                    if (topic) {
                        roastArgs.push(topic);
                    }
                    return await this.cmdRoast(adapter, roastArgs);
                }

                case 'roll':
                case 'r':
                case 'dice': {
                    const query = interaction.options.getString('query') || '';
                    const parts = query.split(/\s+/).filter(Boolean);
                    if (parts.length > 1 || (parts.length === 1 && !/^(\d{1,2})?d(\d{1,4})/i.test(parts[0]))) {
                        await defer();
                    }
                    return await this.cmdRoll(adapter, parts);
                }

                case 'choose': {
                    const opts = interaction.options.getString('options') || '';
                    return await this.cmdChoose(adapter, [opts]);
                }

                case 'coin':
                    return await this.cmdCoin(adapter);

                case 'summarize': {
                    await defer();
                    const target = interaction.options.getString('channel') || '';
                    const count = interaction.options.getInteger('count');
                    const args = [];
                    if (target) args.push(target);
                    if (count) args.push(String(count));
                    return await this.cmdSummarize(adapter, args);
                }

                case 'projects':
                    return await this.cmdProjects(adapter);

                case 'project': {
                    const name = interaction.options.getString('name') || '';
                    return await this.cmdProject(adapter, name.split(/\s+/));
                }

                case 'standup':
                    return await this.cmdStandup(adapter);

                case 'facts':
                case 'memories': {
                    const search = interaction.options.getString('search') || '';
                    return await this.cmdListFacts(adapter, search);
                }

                case 'profile':
                    return await this.cmdProfile(adapter);

                case 'ping':
                    return await this.cmdPing(adapter);

                case 'clear':
                    return await this.cmdClear(adapter);

                case 'goal': {
                    if (!this.isOwner(adapter)) {
                        return await adapter.reply('Only Lance (bot owner) can assign autonomous goals.');
                    }
                    const action = interaction.options.getString('action') || 'status';
                    const prompt = interaction.options.getString('prompt') || '';
                    if (action === 'start') {
                        if (!prompt) return await adapter.reply('Please provide a prompt for the goal.');
                        return await this.cmdGoal(adapter, [], prompt);
                    }
                    return await this.cmdGoal(adapter, [action], action);
                }

                case 'web': {
                    await defer();
                    const query = interaction.options.getString('query') || '';
                    return await this.cmdWeb(adapter, query);
                }

                case 'learn': {
                    if (!this.isOwner(adapter)) {
                        return await adapter.reply('Only Lance (bot owner) can manage learned preferences.');
                    }
                    const rule = interaction.options.getString('rule') || '';
                    return await this.cmdPreferences(adapter, [], rule, 'learn');
                }

                case 'preferences': {
                    if (!this.isOwner(adapter)) {
                        return await adapter.reply('Only Lance (bot owner) can view learned preferences.');
                    }
                    return await this.cmdPreferences(adapter, [], '', 'preferences');
                }

                case 'automate': {
                    if (!this.isOwner(adapter)) {
                        return await adapter.reply('Only Lance (bot owner) can schedule background automations.');
                    }
                    const sched = interaction.options.getString('schedule') || '';
                    const task = interaction.options.getString('task') || '';
                    return await this.cmdAutomate(adapter, [], `${sched} do ${task}`);
                }

                case 'automations': {
                    if (!this.isOwner(adapter)) {
                        return await adapter.reply('Only Lance (bot owner) can view background automations.');
                    }
                    return await this.cmdListAutomations(adapter);
                }

                case 'provider': {
                    if (!this.isOwner(adapter)) {
                        return await adapter.reply('Only Lance (bot owner) can switch active AI providers.');
                    }
                    const name = interaction.options.getString('name') || '';
                    return await this.cmdProvider(adapter, name);
                }

                case 'model': {
                    if (!this.isOwner(adapter)) {
                        return await adapter.reply('Only Lance (bot owner) can change LLM models.');
                    }
                    const name = interaction.options.getString('name') || '';
                    return await this.cmdModel(adapter, name);
                }

                case 'availability': {
                    if (!this.isOwner(adapter)) {
                        return await adapter.reply('Only Lance (bot owner) can manage availability status.');
                    }
                    const action = interaction.options.getString('action') || 'status';
                    const duration = interaction.options.getString('duration') || '';
                    const argStr = `${action} ${duration}`.trim();
                    return await this.cmdAvailability(adapter, argStr);
                }

                case 'study': {
                    const sub = interaction.options.getSubcommand(false) || 'quiz';
                    if (sub === 'use') {
                        const deck = interaction.options.getString('deck') || '';
                        return await this.cmdStudy(adapter, ['use', deck]);
                    } else if (sub === 'create') {
                        const name = interaction.options.getString('name') || '';
                        return await this.cmdStudy(adapter, ['create', name]);
                    } else if (sub === 'delete') {
                        const deck = interaction.options.getString('deck') || '';
                        return await this.cmdStudy(adapter, ['delete', deck]);
                    } else if (sub === 'rename') {
                        const oldName = interaction.options.getString('old') || '';
                        const newName = interaction.options.getString('new') || '';
                        return await this.cmdStudy(adapter, ['rename', `${oldName} ${newName}`]);
                    } else if (sub === 'view') {
                        const deck = interaction.options.getString('deck') || '';
                        const page = interaction.options.getInteger('page') || 1;
                        const args = ['view'];
                        if (deck) args.push(deck);
                        if (page > 1) args.push(String(page));
                        return await this.cmdStudy(adapter, args);
                    } else if (sub === 'notes') {
                        await defer();
                        const text = interaction.options.getString('text') || '';
                        return await this.cmdStudy(adapter, ['notes', text]);
                    } else if (sub === 'quiz') {
                        const deck = interaction.options.getString('deck') || '';
                        return await this.cmdStudy(adapter, ['quiz', deck]);
                    } else if (sub === 'stop') {
                        return await this.cmdStudy(adapter, ['stop']);
                    } else if (sub === 'decks') {
                        return await this.cmdStudy(adapter, ['decks']);
                    } else if (sub === 'clear') {
                        const deck = interaction.options.getString('deck') || '';
                        return await this.cmdStudy(adapter, ['clear', deck]);
                    }
                    return await this.cmdStudy(adapter, []);
                }

                case 'quiz': {
                    const deck = interaction.options.getString('deck') || 'acads';
                    return await this.cmdStudy(adapter, ['quiz', deck], 'quiz');
                }

                case 'bot': {
                    if (!this.isOwner(adapter)) {
                        return await adapter.reply('Only Lance (bot owner) can manage bot profile details.');
                    }
                    const sub = interaction.options.getSubcommand(false) || 'profile';
                    if (sub === 'status') {
                        const text = interaction.options.getString('text') || '';
                        const type = interaction.options.getString('type') || '';
                        return await this.cmdBot(adapter, ['activity', type || 'watching', text]);
                    } else if (sub === 'bio') {
                        await defer();
                        const text = interaction.options.getString('text') || '';
                        return await this.cmdBot(adapter, ['bio', text]);
                    } else if (sub === 'presence') {
                        const status = interaction.options.getString('status') || 'online';
                        return await this.cmdBot(adapter, ['presence', status]);
                    } else if (sub === 'username') {
                        await defer();
                        const name = interaction.options.getString('name') || '';
                        return await this.cmdBot(adapter, ['name', name]);
                    } else if (sub === 'avatar') {
                        await defer();
                        const url = interaction.options.getString('url') || '';
                        return await this.cmdBot(adapter, ['avatar', url]);
                    }
                    return await this.cmdBot(adapter, ['profile']);
                }

                default:
                    return await adapter.reply(`Unknown slash command \`/${cmd}\`.`);
            }
        } catch (err) {
            logger.error(`Error executing slash command /${cmd}:`, err);
            const errReply = { content: `Error executing command: ${err.message}`, flags: MessageFlags.Ephemeral };
            if (interaction.deferred || isDeferred) {
                return await interaction.editReply(errReply);
            } else if (!interaction.replied) {
                return await interaction.reply(errReply);
            }
        }
    }

    // ==========================================
    // REMINDER & LIFE CADENCE COMMANDS
    // ==========================================

    _formatOwnerDateTime(ms) {
        const timezone = this.config?.ownerTimezone || 'Asia/Manila';
        const parts = zonedParts(Number(ms), timezone);
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const hour12 = parts.hour % 12 || 12;
        const suffix = parts.hour >= 12 ? 'PM' : 'AM';
        const clock = `${hour12}:${String(parts.minute).padStart(2, '0')} ${suffix}`;
        return `${months[parts.month - 1]} ${parts.day}, ${clock}`;
    }

    async cmdRemind(message, argText, nowMs = Date.now()) {
        if (!this.reminderService) {
            return await message.reply('ReminderService is not initialized.');
        }

        if (!argText || !argText.trim()) {
            return await message.reply(
                `⏰ **Reminder Usage:**\n` +
                `• \`!remind in 30m to check oven\`\n` +
                `• \`!remind in 2h to review code\`\n` +
                `• \`!remind tomorrow at 9am to submit clearance\`\n` +
                `• \`!remind at 5:30pm to walk dogs\`\n` +
                `• \`!remind every weekday at 8am to stretch\`\n` +
                `• \`!remind every weekend at 9am to clean room\`\n` +
                `*(Or just say "Zen, remind me in 10m to stretch" in DM!)*`
            );
        }

        const parsed = this.reminderService.parseNaturalInput(argText, nowMs);
        if (!parsed) {
            return await message.reply(`Could not understand the time expression in: "${argText}".\nTry format: \`!remind <time> to <task>\` (e.g. \`!remind in 15m to take a break\`).`);
        }

        const isDM = !message.guild || (typeof message.channel.isDMBased === 'function' && message.channel.isDMBased());
        const reminder = this.reminderService.addReminder({
            userId: message.author.id,
            channelId: message.channel.id,
            isDM,
            task: parsed.task,
            dueAt: parsed.timestamp,
            dueTimeStr: parsed.dueStr,
            repeat: parsed.repeat || null
        }, nowMs);
        const repeatLine = reminder.repeat
            ? `• **Repeats:** ${this.reminderService.describeRepeat(reminder.repeat)}\n`
            : '';

        return await message.reply(
            `⏰ **Reminder Scheduled!**\n` +
            `• **Task:** ${reminder.task}\n` +
            `• **Due:** ${reminder.dueTimeStr}\n` +
            repeatLine +
            `• **ID:** \`${reminder.id}\`\n\n` +
            `*(I will notify you via ${isDM ? 'DM' : 'this channel'} when time is up.)*`
        );
    }

    _buildReminderListPayload(userId) {
        const list = this.reminderService.listReminders(userId);
        if (list.length === 0) {
            return { content: '⏰ You have no active upcoming reminders. Set one with `!remind <time> to <task>`.', embeds: [], components: [] };
        }

        const desc = list.map((r, i) => `**${i + 1}.**${r.repeat ? ' 🔁' : ''} [${r.dueTimeStr}] ${r.task} \`[${r.id}]\``).join('\n');
        const embed = new EmbedBuilder()
            .setTitle(`⏰ Active Reminders (${list.length})`)
            .setDescription(desc)
            .setColor(0x00b4d8)
            .setFooter({ text: 'Use buttons below or !delremind <id or number>' });

        const components = [];
        const doneRow = new ActionRowBuilder();
        const snoozeRow = new ActionRowBuilder();
        for (let i = 0; i < Math.min(list.length, 4); i++) {
            const rem = list[i];
            doneRow.addComponents(
                new ButtonBuilder()
                    .setCustomId(`zen_rem_done:${rem.id}`)
                    .setLabel(`Done #${i + 1}`)
                    .setEmoji('✅')
                    .setStyle(ButtonStyle.Success)
            );
            snoozeRow.addComponents(
                new ButtonBuilder()
                    .setCustomId(`zen_rem_snooze:${rem.id}:15`)
                    .setLabel(`Snooze #${i + 1}`)
                    .setEmoji('⏰')
                    .setStyle(ButtonStyle.Secondary)
            );
        }
        if (doneRow.components.length > 0) components.push(doneRow, snoozeRow);
        return { embeds: [embed], components };
    }

    async cmdListReminders(message) {
        if (!this.reminderService) return await message.reply('ReminderService is not initialized.');
        const payload = this._buildReminderListPayload(message.author.id);
        return await message.reply(payload);
    }

    async cmdCommitments(message, nowMs = Date.now()) {
        if (!this.dailyStore) {
            return await message.reply('DailyStore is not initialized.');
        }
        const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
        let rows = [];
        try {
            rows = this.dailyStore.listOpenCommitments() || [];
        } catch (err) {
            return await message.reply(`❌ Failed to load commitments: ${err.message}`);
        }
        if (rows.length === 0) {
            return await message.reply('✅ No open commitments right now.');
        }

        const dueOf = (row) => {
            if (row?.due_at === null || row?.due_at === undefined || row?.due_at === '') return null;
            const due = Number(row.due_at);
            return Number.isFinite(due) ? due : null;
        };
        const ordered = [...rows].sort((a, b) => {
            const aDue = dueOf(a);
            const bDue = dueOf(b);
            const aBucket = aDue === null ? 2 : (aDue <= now ? 0 : 1);
            const bBucket = bDue === null ? 2 : (bDue <= now ? 0 : 1);
            if (aBucket !== bBucket) return aBucket - bBucket;
            if (aDue !== null && bDue !== null && aDue !== bDue) return aDue - bDue;
            const aCreated = Number(a.created_at) || 0;
            const bCreated = Number(b.created_at) || 0;
            if (aCreated !== bCreated) return aCreated - bCreated;
            return String(a.id || '').localeCompare(String(b.id || ''));
        });

        const lines = ordered.map((row, index) => {
            const what = String(row.what || '').replace(/\s+/g, ' ').trim() || '(untitled commitment)';
            const due = dueOf(row);
            let dueText = 'no due date';
            if (due !== null) {
                const overdue = due <= now;
                dueText = `due <t:${Math.floor(due / 1000)}:f> (${this._formatOwnerDateTime(due)})${overdue ? ' ⚠️ overdue' : ''}`;
            }
            return `**${index + 1}.** ${what} — ${dueText}`;
        });
        const hasOverdue = ordered.some(row => {
            const due = dueOf(row);
            return due !== null && due <= now;
        });
        const embed = new EmbedBuilder()
            .setTitle(`📌 Open Commitments (${ordered.length})`)
            .setColor(hasOverdue ? 0xf59e0b : 0x3b82f6)
            .setDescription(lines.join('\n').slice(0, 4000))
            .setFooter({ text: `${ordered.length} open • Overdue first • Times in owner timezone` })
            .setTimestamp(now);

        const components = [];
        for (const row of ordered.slice(0, 5)) {
            if (!row?.id) continue;
            const labelName = String(row.what || 'commitment').replace(/\s+/g, ' ').trim();
            components.push(new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId(`zen_commit_done:${row.id}`)
                    .setLabel(`Done: ${labelName}`.slice(0, 80))
                    .setStyle(ButtonStyle.Success),
                new ButtonBuilder()
                    .setCustomId(`zen_commit_snooze:${row.id}:60`)
                    .setLabel('Snooze 1h')
                    .setStyle(ButtonStyle.Secondary)
            ));
        }

        return await message.reply({
            embeds: [embed],
            components
        });
    }

    async cmdDeleteReminder(message, argText) {
        if (!this.reminderService) return await message.reply('ReminderService is not initialized.');
        if (!argText || !argText.trim()) {
            return await message.reply('Usage: `!delremind <id or number>` (e.g. `!delremind 1` or `!delremind rem_123456`)');
        }

        const res = this.reminderService.deleteReminder(argText.trim(), message.author.id);
        if (res.success) {
            return await message.reply(`✓ Deleted reminder: **"${res.removed.task}"**`);
        } else {
            return await message.reply(res.message);
        }
    }

    // ==========================================
    // WORKSPACE HANDS & SAFE SHELL COMMANDS
    // ==========================================

    async _runVaultReadCommand(message, op, args) {
        if (this.config?.deployment?.isCloud) {
            if (!this.pcBridgeServer || !this.pcBridgeServer.isConnected()) {
                throw new Error('Laptop PC Companion is offline right now (ZenBot is running in Cloud Mode).');
            }
            const isDM = !message.guild || (typeof message.channel?.isDMBased === 'function' && message.channel.isDMBased());
            return await this.pcBridgeServer.callRemote(op, args, {
                userId: message.author.id,
                username: message.author.username,
                isDM
            });
        }
        if (!this.workspaceService) throw new Error('WorkspaceService is not initialized.');
        if (op === 'read_file') return await this.workspaceService.readFile(args.filePath, args.maxLines);
        if (op === 'list_directory') return await this.workspaceService.listDirectory(args.dirPath, args.depth);
        if (op === 'search_files') return await this.workspaceService.searchFiles(args.query, args.dirPath);
        throw new Error(`Unsupported operation: ${op}`);
    }

    async cmdReadFile(message, args) {
        const filePath = args[0];
        if (!filePath) return await message.reply('Usage: `!readfile <path> [lines]` (e.g. `!readfile package.json`)');

        const maxLines = parseInt(args[1], 10) || 80;
        try {
            const file = await this._runVaultReadCommand(message, 'read_file', { filePath, maxLines });
            let output = `📄 **File:** \`${file.path}\` (${file.totalLines} lines total, showing lines ${file.startLine}-${file.endLine})\n\`\`\`\n${file.content}\n\`\`\``;
            if (file.truncated) {
                output += `\n_...more lines remaining. Use offset or higher limit to read._`;
            }
            const chunks = splitMessage(output, 1950);
            for (const c of chunks) {
                await message.reply(c);
            }
        } catch (err) {
            return await message.reply(`✗ Error reading file: ${err.message}`);
        }
    }

    async cmdWriteFile(message, args, argText) {
        if (this.config?.deployment?.isCloud) {
            return await message.reply('🔒 **Cloud Security Policy:** File writes are disabled in `DEPLOYMENT_MODE=cloud`.');
        }
        if (!this.workspaceService) return await message.reply('WorkspaceService is not initialized.');
        const filePath = args[0];
        if (!filePath) return await message.reply('Usage: `!writefile <path> <content>`');

        const content = argText.slice(filePath.length).trim();
        if (!content) return await message.reply('Please provide file content to write.');

        try {
            const res = await this.workspaceService.writeFile(filePath, content);
            return await message.reply(`✓ File written to \`${res.path}\` (${res.linesCount} lines, ${res.bytesWritten} bytes).`);
        } catch (err) {
            return await message.reply(`✗ Error writing file: ${err.message}`);
        }
    }

    async cmdEditFile(message, argText) {
        if (this.config?.deployment?.isCloud) {
            return await message.reply('🔒 **Cloud Security Policy:** File edits are disabled in `DEPLOYMENT_MODE=cloud`.');
        }
        if (!this.workspaceService) return await message.reply('WorkspaceService is not initialized.');
        const parts = argText.split('|||').map(s => s.trim());
        if (parts.length < 3) {
            return await message.reply('Usage: `!editfile <path> ||| <targetContent> ||| <replacementContent>`');
        }

        const [filePath, target, replacement] = parts;
        try {
            const res = await this.workspaceService.editFile(filePath, target, replacement);
            return await message.reply(`✓ Successfully modified \`${res.path}\`.`);
        } catch (err) {
            return await message.reply(`✗ Error editing file: ${err.message}`);
        }
    }

    async cmdListDir(message, args) {
        const dirPath = args[0] || '.';
        const depth = parseInt(args[1], 10) || 1;

        try {
            const res = await this._runVaultReadCommand(message, 'list_directory', { dirPath, depth });
            let formatted = `📁 **Directory:** \`${res.directory}\` (${res.entries.length} items)\n\`\`\`\n`;
            for (const entry of res.entries) {
                const icon = entry.type === 'dir' ? '[DIR] ' : '      ';
                const sizeStr = entry.size ? ` (${entry.size} B)` : '';
                formatted += `${icon} ${entry.path}${sizeStr}\n`;
            }
            formatted += '```';
            const chunks = splitMessage(formatted, 1950);
            for (const c of chunks) {
                await message.reply(c);
            }
        } catch (err) {
            return await message.reply(`✗ Error listing directory: ${err.message}`);
        }
    }

    async cmdSearch(message, args, argText) {
        const query = args[0];
        if (!query) return await message.reply('Usage: `!search <query> [dirPath]` (e.g. `!search ReminderService`)');

        const dirPath = args[1] || '.';
        try {
            const res = await this._runVaultReadCommand(message, 'search_files', { query, dirPath });
            if (res.matches.length === 0) {
                return await message.reply(`No matches found for "${query}".`);
            }

            let text = `🔍 **Search Results for "${query}"** (${res.totalMatches} matches):\n\`\`\`\n`;
            for (const m of res.matches.slice(0, 15)) {
                text += `${m.file}:${m.line} -> ${m.text}\n`;
            }
            text += '```';
            return await message.reply(text);
        } catch (err) {
            return await message.reply(`✗ Error searching files: ${err.message}`);
        }
    }

    async cmdRun(message, argText) {
        if (this.config?.deployment?.isCloud) {
            return await message.reply('🔒 **Cloud Security Policy:** Terminal command execution is disabled in `DEPLOYMENT_MODE=cloud`.');
        }
        if (!this.workspaceService) return await message.reply('WorkspaceService is not initialized.');
        if (!argText || !argText.trim()) {
            return await message.reply('Usage: `!run <command>` (e.g. `!run git status` or `!run node -v`)');
        }

        try {
            await message.channel.sendTyping();
        } catch (e) {}

        try {
            const res = await this.workspaceService.runCommand(argText.trim());
            let reply = `💻 **Command:** \`${res.command}\` [Exit: ${res.exitCode}]\n`;
            if (res.stdout) {
                reply += `**Output:**\n\`\`\`\n${res.stdout.slice(0, 1500)}\n\`\`\`\n`;
            }
            if (res.stderr) {
                reply += `**Stderr:**\n\`\`\`\n${res.stderr.slice(0, 1000)}\n\`\`\`\n`;
            }
            if (!res.stdout && !res.stderr) {
                reply += `*(No output returned)*`;
            }

            const chunks = splitMessage(reply, 1950);
            for (const c of chunks) {
                await message.reply(c);
            }
        } catch (err) {
            return await message.reply(`✗ Command execution failed: ${err.message}`);
        }
    }

    // ==========================================
    // AUTONOMOUS AGENT & GOAL ORCHESTRATION
    // ==========================================

    async cmdGoal(message, args, argText) {
        if (!this.goalService) {
            return await message.reply('GoalService is not initialized.');
        }

        const sub = (args[0] || '').toLowerCase();

        if (sub === 'pause') {
            const res = await this.goalService.pauseGoal();
            return await message.reply(res.message);
        }

        if (sub === 'resume') {
            const res = await this.goalService.resumeGoal();
            return await message.reply(res.message);
        }

        if (sub === 'cancel' || sub === 'stop') {
            const res = await this.goalService.cancelGoal();
            return await message.reply(res.message);
        }

        if (sub === 'status' || !argText) {
            if (this.goalService.hasActiveGoal()) {
                const goal = this.goalService.getActiveGoal();
                const embed = this.goalService._renderProgressEmbed(goal);
                return await message.reply({ embeds: [embed] });
            }

            const history = this.goalService.goalsHistory || [];
            const embed = new EmbedBuilder()
                .setTitle('🎯 Autonomous Goals Manager')
                .setColor(0x3a86ff)
                .setDescription(
                    history.length === 0
                        ? 'No active or past goals found. Start an autonomous agent job with:\n`!goal <job description>`'
                        : `**Recent Goals:**\n` + history.slice(0, 5).map((g, i) => {
                            const icon = g.status === 'completed' ? '✅' : (g.status === 'failed' ? '❌' : '⏸️');
                            const time = new Date(g.startTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                            return `${icon} **[${time}]** ${g.prompt.slice(0, 70)} (${g.plan?.length || 0} steps)`;
                        }).join('\n')
                )
                .addFields(
                    {
                        name: 'Commands',
                        value: (
                            '`!goal <prompt>` — Launch autonomous agent to accomplish a task\n' +
                            '`!goal status` — Inspect current progress & step details\n' +
                            '`!goal pause` / `!goal resume` — Temporarily halt or resume\n' +
                            '`!goal cancel` — Stop and discard active job'
                        )
                    }
                )
                .setFooter({ text: 'ZenBot Autonomous Agent' })
                .setTimestamp();

            return await message.reply({ embeds: [embed] });
        }

        if (sub === 'history' || sub === 'list') {
            const history = this.goalService.goalsHistory || [];
            if (!history.length) {
                return await message.reply('No past goals in history.');
            }
            const list = history.slice(0, 10).map((g, i) => {
                const icon = g.status === 'completed' ? '✅' : (g.status === 'failed' ? '❌' : '⏸️');
                const date = new Date(g.startTime).toLocaleDateString();
                return `**${i + 1}.** ${icon} [${date}] "${g.prompt.slice(0, 60)}" - *${g.status.toUpperCase()}*`;
            }).join('\n');
            return await message.reply(`📋 **Goal History:**\n${list}`);
        }

        // Start new goal
        const goalPrompt = argText.trim();
        try {
            await this.goalService.startGoal({
                prompt: goalPrompt,
                userId: message.author.id,
                channelId: message.channel.id,
                discordMessage: message
            });
        } catch (err) {
            return await message.reply(`⚠️ Could not launch goal: ${err.message}`);
        }
    }

    // ==========================================
    // LEARNED PREFERENCES & HABITS
    // ==========================================

    async cmdPreferences(message, args, argText, cmd) {
        if (!this.memoryManager.preferences) {
            return await message.reply('PreferenceStore is not initialized.');
        }

        if (cmd === 'learn' || cmd === 'rule' || args[0]?.toLowerCase() === 'add') {
            const ruleText = (cmd === 'learn' || cmd === 'rule') ? argText : args.slice(1).join(' ').trim();
            if (!ruleText) {
                return await message.reply('Usage: `!learn <rule or habit>` (e.g. `!learn Always run npm test before committing`)');
            }
            const pref = this.memoryManager.preferences.addPreference(ruleText, 'workflow', 'manual');
            if (pref) {
                return await message.reply(`✓ Learned new preference rule:\n> "${pref.rule}"\n*(ID: \`${pref.id}\` • Category: \`${pref.category}\`)*`);
            } else {
                return await message.reply('Rule could not be saved (minimum 5 characters required).');
            }
        }

        const prefs = this.memoryManager.preferences.listPreferences();
        if (!prefs.length) {
            return await message.reply('No learned preferences yet. Teach me with `!learn <rule>` (e.g. `!learn Prefer TypeScript over JavaScript`)');
        }

        const embed = new EmbedBuilder()
            .setTitle(`🧠 Learned Agent Preferences (${prefs.length} Rules)`)
            .setColor(0x7209b7)
            .setDescription(
                prefs.map((p, i) => `**${i + 1}.** [${p.category.toUpperCase()}] "${p.rule}"\n└ ID: \`${p.id}\` • Source: \`${p.source}\``).join('\n\n')
            )
            .setFooter({ text: 'Use !learn <rule> to add or !delrule <id|index> to remove' })
            .setTimestamp();

        return await message.reply({ embeds: [embed] });
    }

    async cmdDeletePreference(message, argText) {
        if (!this.memoryManager.preferences) {
            return await message.reply('PreferenceStore is not initialized.');
        }
        if (!argText || !argText.trim()) {
            return await message.reply('Usage: `!delrule <id|index>` (e.g. `!delrule 1` or `!delrule pref_12345`)');
        }

        const res = this.memoryManager.preferences.deletePreference(argText.trim());
        if (res.success) {
            return await message.reply(`✓ Deleted preference rule:\n> "${res.removed.rule}"`);
        } else {
            return await message.reply(`✗ ${res.message}`);
        }
    }

    // ==========================================
    // WEB SEARCH (ZERO-KEY DUCKDUCKGO)
    // ==========================================

    async cmdWeb(message, argText) {
        if (!this.webSearchService) {
            return await message.reply('WebSearchService is not initialized.');
        }
        if (!argText || !argText.trim()) {
            return await message.reply('Usage: `!web <search query>` (e.g. `!web latest nodejs 22 features`)');
        }

        try {
            await message.channel.sendTyping();
        } catch (e) {}

        try {
            const searchRes = await this.webSearchService.search(argText.trim(), 5);
            const results = searchRes.results || [];
            if (!results || results.length === 0) {
                return await message.reply(`No web results found for "${argText}".`);
            }

            const embed = new EmbedBuilder()
                .setTitle(`🔍 Web Search: ${argText.slice(0, 100)}`)
                .setColor(0x2a9d8f)
                .setTimestamp();

            const fields = results.slice(0, 5).map(r => ({
                name: r.title.slice(0, 250),
                value: `[Open Page](${r.url})\n${(r.snippet || 'No preview available').slice(0, 300)}`
            }));
            embed.addFields(fields);
            embed.setFooter({ text: 'DuckDuckGo Web Search • ZenBot' });

            return await message.reply({ embeds: [embed] });
        } catch (err) {
            return await message.reply(`✗ Web search failed: ${err.message}`);
        }
    }

    // ==========================================
    // HERMES BACKGROUND AUTOMATIONS & WATCHERS
    // ==========================================

    async cmdAutomate(message, args, argText) {
        if (!this.automationService) {
            return await message.reply('AutomationService is not initialized.');
        }

        if (!argText || !argText.trim()) {
            return await message.reply(
                'Usage: `!automate <schedule> do <task/prompt>`\n' +
                'Examples:\n' +
                '• `!automate daily at 8am do morning standup`\n' +
                '• `!automate every 2 hours do check https://example.com for price drops`\n' +
                '• `!automate every 4h do check git status and alert me if uncommitted changes`'
            );
        }

        let schedulePart = '';
        let taskPart = '';

        if (/\s+(?:do|to)\s+/i.test(argText)) {
            const split = argText.split(/\s+(?:do|to)\s+/i);
            schedulePart = split[0].trim();
            taskPart = split.slice(1).join(' do ').trim();
        } else {
            const tokens = argText.trim().split(/\s+/);
            if (tokens[0].toLowerCase() === 'every') {
                schedulePart = tokens.slice(0, 3).join(' ');
                taskPart = tokens.slice(3).join(' ');
            } else if (tokens[0].toLowerCase() === 'daily') {
                schedulePart = tokens.slice(0, 3).join(' ');
                taskPart = tokens.slice(3).join(' ');
            } else {
                schedulePart = tokens.slice(0, 2).join(' ');
                taskPart = tokens.slice(2).join(' ');
            }
        }

        if (!taskPart) {
            return await message.reply('Please specify the task or condition to monitor. Example: `!automate daily at 8am do morning standup`');
        }

        let actionType = 'agent_task';
        let url = null;
        const urlMatch = taskPart.match(/https?:\/\/[^\s]+/i);
        if (urlMatch) {
            url = urlMatch[0];
            actionType = 'web_watch';
        } else if (taskPart.toLowerCase().includes('standup') || taskPart.toLowerCase().includes('briefing')) {
            actionType = 'standup';
        }

        const name = taskPart.slice(0, 35);
        try {
            const auto = this.automationService.addAutomation({
                name,
                scheduleStr: schedulePart,
                actionType,
                prompt: taskPart,
                url,
                userId: message.author.id,
                channelId: message.channel.id,
                isDM: !message.guild
            });

            const embed = new EmbedBuilder()
                .setTitle(`⚙️ Hermes Automation Scheduled!`)
                .setColor(0x06d6a0)
                .setDescription(`ZenBot will run this background surveillance task autonomously.`)
                .addFields(
                    { name: 'Name', value: auto.name, inline: true },
                    { name: 'Schedule', value: auto.scheduleStr, inline: true },
                    { name: 'Next Trigger', value: new Date(auto.scheduleMeta.nextRun).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }), inline: true },
                    { name: 'Task', value: auto.prompt, inline: false }
                )
                .setFooter({ text: `ID: ${auto.id} • Use !automations to list or !delauto ${auto.id} to cancel` })
                .setTimestamp();

            return await message.reply({ embeds: [embed] });
        } catch (err) {
            return await message.reply(`⚠️ Could not schedule automation: ${err.message}`);
        }
    }

    _buildAutomationListPayload(userId) {
        const list = this.automationService.listAutomations(userId);
        if (list.length === 0) {
            return {
                content: (
                    'No active background automations.\n' +
                    'Set one up with: `!automate <schedule> do <task>`\n' +
                    '*(e.g. `!automate daily at 8am do morning standup` or `!automate every 2 hours do check https://... for updates`)*'
                ),
                embeds: [],
                components: []
            };
        }

        const embed = new EmbedBuilder()
            .setTitle(`⏱️ Active Hermes Automations (${list.length})`)
            .setColor(0x118ab2)
            .setDescription(
                list.map((a, i) => {
                    const nextStr = a.scheduleMeta?.nextRun ? new Date(a.scheduleMeta.nextRun).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Pending';
                    const lastRunStr = a.lastRun ? new Date(a.lastRun).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Never';
                    return (
                        `**${i + 1}. [${a.scheduleStr}]** "${a.name}"\n` +
                        `└ Next: **${nextStr}** • Last: ${lastRunStr} (${a.lastStatus || 'pending'})\n` +
                        `└ ID: \`${a.id}\``
                    );
                }).join('\n\n')
            )
            .setFooter({ text: 'Use buttons below or !triggerauto <id> / !delauto <id>' })
            .setTimestamp();

        const components = [];
        const runRow = new ActionRowBuilder();
        const muteRow = new ActionRowBuilder();
        for (let i = 0; i < Math.min(list.length, 4); i++) {
            const auto = list[i];
            runRow.addComponents(
                new ButtonBuilder()
                    .setCustomId(`zen_auto_run:${auto.id}`)
                    .setLabel(`Run #${i + 1}`)
                    .setEmoji('▶️')
                    .setStyle(ButtonStyle.Primary)
            );
            muteRow.addComponents(
                new ButtonBuilder()
                    .setCustomId(`zen_auto_mute:${auto.id}:3600000`)
                    .setLabel(`Mute 1h #${i + 1}`)
                    .setEmoji('🔕')
                    .setStyle(ButtonStyle.Secondary)
            );
        }
        if (runRow.components.length > 0) components.push(runRow, muteRow);
        return { embeds: [embed], components };
    }

    async cmdListAutomations(message) {
        if (!this.automationService) return await message.reply('AutomationService is not initialized.');
        const payload = this._buildAutomationListPayload(message.author.id);
        return await message.reply(payload);
    }

    async cmdDeleteAutomation(message, argText) {
        if (!this.automationService) return await message.reply('AutomationService is not initialized.');
        if (!argText || !argText.trim()) {
            return await message.reply('Usage: `!delauto <id|index>` (e.g. `!delauto 1` or `!delauto auto_123`)');
        }

        const res = this.automationService.deleteAutomation(argText.trim(), message.author.id);
        if (res.success) {
            return await message.reply(`✓ Cancelled background automation: "${res.removed.name}"`);
        } else {
            return await message.reply(`✗ ${res.message}`);
        }
    }

    async cmdTriggerAutomation(message, argText) {
        if (!this.automationService) return await message.reply('AutomationService is not initialized.');
        if (!argText || !argText.trim()) {
            return await message.reply('Usage: `!triggerauto <id|index>`');
        }

        const query = argText.trim().toLowerCase();
        const list = this.automationService.listAutomations(message.author.id);
        let target = list.find(a => a.id.toLowerCase() === query);

        if (!target && /^\d+$/.test(query)) {
            const idx = parseInt(query, 10) - 1;
            if (idx >= 0 && idx < list.length) target = list[idx];
        }

        if (!target) {
            return await message.reply(`No automation found matching "${argText}". Use \`!automations\` to check IDs.`);
        }

        try {
            await message.reply(`🚀 Triggering automation **"${target.name}"** immediately...`);
            await this.automationService.executeAutomation(target);
            return await message.reply(`✓ Execution finished for **"${target.name}"**! (Status: ${target.lastStatus})`);
        } catch (err) {
            return await message.reply(`✗ Failed to execute automation: ${err.message}`);
        }
    }

    // ==========================================
    // SELF-UPGRADE PERMISSION GATE COMMANDS
    // ==========================================

    async cmdListUpgrades(message) {
        if (!this.selfUpgradeService) return await message.reply('SelfUpgradeService is not initialized.');
        const pending = this.selfUpgradeService.getPendingProposals();
        if (pending.length === 0) {
            return await message.reply('No pending self-upgrade proposals right now.');
        }
        const embed = this.selfUpgradeService.buildProposalEmbed(pending);
        const components = this.selfUpgradeService.buildProposalComponents(pending);
        return await message.reply({ embeds: [embed], components });
    }

    async cmdApproveUpgrade(message, argText) {
        if (!this.selfUpgradeService) return await message.reply('SelfUpgradeService is not initialized.');
        const res = await this.selfUpgradeService.approve(argText?.trim() || null, {
            notifyChannelId: message.channel?.id || null,
            notifyUserId: message.author?.id || null
        });
        if (!res.success && (!res.failed || res.failed.length === 0)) {
            return await message.reply(`⚠️ ${res.message}`);
        }

        const lines = [];
        if (res.applied?.length > 0) {
            lines.push(`✅ **Approved & Applied (${res.applied.length}):**`);
            for (const p of res.applied) {
                lines.push(`• \`${p.filePath}\` (\`${p.id}\`) — *${p.reason}* (Syntax verified ✓)`);
            }
            if (res.restarting) {
                lines.push(`\n🔄 **Restarting ZenBot automatically** to load the upgraded code — I'll confirm here once I'm back online.`);
            }
        }
        if (res.failed?.length > 0) {
            lines.push(`\n❌ **Failed & Auto-Rolled Back (${res.failed.length}):**`);
            for (const f of res.failed) {
                lines.push(`• \`${f.filePath}\` (\`${f.id}\`): ${f.error}`);
            }
        }

        return await message.reply(lines.join('\n'));
    }

    async cmdRejectUpgrade(message, argText) {
        if (!this.selfUpgradeService) return await message.reply('SelfUpgradeService is not initialized.');
        const res = this.selfUpgradeService.reject(argText?.trim() || null);
        if (!res.success) {
            return await message.reply(`⚠️ ${res.message}`);
        }
        const names = res.rejected.map(p => `\`${p.filePath}\` (\`${p.id}\`)`).join(', ');
        return await message.reply(`🛑 Rejected and discarded pending self-upgrade proposal(s): ${names}`);
    }

    async cmdPost(message, args, argText) {
        if (!argText || args.length === 0) {
            return await message.reply(
                '**Usage:** `!post <server or channel> <message>`\n' +
                '**Examples:**\n' +
                '• `!post banorant #general Hello everyone!`\n' +
                '• `!post banorant Hello Banorant server!` *(defaults to #general)*\n' +
                '• `!post #testing Hello testing channel`\n' +
                '• `!post 1484106877708013608 Alert from Lance`'
            );
        }

        let targetChannel = null;
        let messageBody = '';

        // Check if first 2 tokens specify a guild + channel (e.g. "banorant #general" or "col testing")
        if (args.length >= 2 && this.channelHistory && this.client?.guilds?.cache) {
            const firstGuild = Array.from(this.client.guilds.cache.values()).find(g => {
                const gLow = g.name.toLowerCase();
                const aLow = args[0].toLowerCase();
                return gLow.includes(aLow) || aLow.includes(gLow) ||
                    (gLow.length >= 4 && aLow.includes(gLow.slice(0, Math.min(4, gLow.length))));
            });

            if (firstGuild && firstGuild.channels?.cache) {
                const rawChName = args[1].toLowerCase().replace(/^#/, '');
                const chValues = typeof firstGuild.channels.cache.values === 'function'
                    ? Array.from(firstGuild.channels.cache.values())
                    : [];
                const matchingCh = chValues.find(c => c.isTextBased() && !c.isVoiceBased() && c.name.toLowerCase() === rawChName);
                if (matchingCh) {
                    targetChannel = matchingCh;
                    messageBody = args.slice(2).join(' ').trim();
                }
            }
        }

        // Check if first token alone is the target (e.g. "banorant", "#general", or raw channel/guild ID)
        if (!targetChannel && args.length >= 1 && this.channelHistory) {
            const oneTokenTarget = args[0];
            const chCandidate = this.channelHistory.resolveTargetChannel(oneTokenTarget);
            if (chCandidate) {
                targetChannel = chCandidate;
                messageBody = args.slice(1).join(' ').trim();
            }
        }

        if (!targetChannel) {
            return await message.reply(
                `Could not find a channel matching \`${args[0]}\`.\n` +
                `Connected servers: **BANORANTTT** (1484106877708013608), **col** (873791689939107861), **rodericks** (1422544961597083712).`
            );
        }

        if (!messageBody) {
            const serverName = targetChannel.guild ? targetChannel.guild.name : 'Direct Messages';
            return await message.reply(`Target channel resolved to **#${targetChannel.name}** in **${serverName}**, but no message content was provided! Usage: \`!post ${args[0]} <your message>\``);
        }

        try {
            await targetChannel.send(messageBody);
            const serverName = targetChannel.guild ? targetChannel.guild.name : 'Direct Messages';
            return await message.reply(`✅ Sent to **#${targetChannel.name}** in **${serverName}**:\n> ${messageBody.slice(0, 150)}${messageBody.length > 150 ? '...' : ''}`);
        } catch (err) {
            logger.error(`Failed to post message to #${targetChannel.name}: ${err.message}`);
            return await message.reply(`❌ Failed to send message to #${targetChannel.name}: ${err.message}`);
        }
    }

    // ==========================================
    // DAILY JARVIS COMMANDS (ZERO-LLM)
    // ==========================================

    _formatRoutineReset(routine) {
        const rawHour = Number(routine?.reset_hour ?? routine?.resetHour ?? 4);
        const rawMinute = Number(routine?.reset_minute ?? routine?.resetMinute ?? 0);
        const hour = ((Number.isFinite(rawHour) ? rawHour : 4) % 24 + 24) % 24;
        const minute = ((Number.isFinite(rawMinute) ? rawMinute : 0) % 60 + 60) % 60;
        return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} PHT`;
    }

    _isRoutineCompletedToday(routine, nowMs = Date.now()) {
        try {
            const { getCycleKey, isActiveDayForCycle } = require('../core/dailyStore');
            const cycleKey = getCycleKey(routine, nowMs);
            if (!isActiveDayForCycle(routine, cycleKey)) return false;
            return routine?.last_completed_cycle === cycleKey;
        } catch (e) {
            return false;
        }
    }

    async cmdBrief(message) {
        if (!this.dailyBriefService) {
            return await message.reply('DailyBriefService is not initialized.');
        }
        try {
            const payload = await this.dailyBriefService.buildBriefPayload(Date.now());
            return await message.reply({
                embeds: payload?.embeds || [],
                components: payload?.components || []
            });
        } catch (err) {
            logger.error(`Failed to build daily brief: ${err.message}`);
            return await message.reply(`❌ Failed to build daily brief: ${err.message}`);
        }
    }

    async cmdRoutines(message, cmd = 'routines') {
        if (!this.dailyStore) {
            return await message.reply('DailyStore is not initialized.');
        }
        const now = Date.now();
        let routines = [];
        let pending = [];
        try {
            routines = this.dailyStore.listRoutines({ includeDisabled: true }) || [];
        } catch (err) {
            return await message.reply(`❌ Failed to load routines: ${err.message}`);
        }
        try {
            if (typeof this.dailyStore.getPendingRoutinesForNow === 'function') {
                pending = this.dailyStore.getPendingRoutinesForNow(now) || [];
            }
        } catch (e) {
            pending = [];
        }
        if (routines.length === 0) {
            return await message.reply('No routines configured yet. Add one with `!routine add <id> <name> | <category> | <HH:MM> | <days>`.');
        }

        const pendingIds = new Set(pending.map(r => r.id));
        const ordered = [
            ...routines.filter(r => pendingIds.has(r.id)),
            ...routines.filter(r => !pendingIds.has(r.id))
        ];
        const lines = ordered.map(r => {
            const streak = Number(r.streak) || 0;
            const streakText = streak > 0 ? `🔥 ${streak}d streak` : 'no streak yet';
            const resetText = `reset ${this._formatRoutineReset(r)}`;
            let status;
            if (!r.enabled) {
                status = '⏸️ disabled';
            } else if (pendingIds.has(r.id)) {
                const snoozedUntil = Number(r.snoozed_until) || 0;
                status = snoozedUntil > now
                    ? `⏰ snoozed until <t:${Math.floor(snoozedUntil / 1000)}:t>`
                    : '⏳ pending';
            } else if (this._isRoutineCompletedToday(r, now)) {
                status = '✅ completed today';
            } else {
                status = '➖ not scheduled today';
            }
            return `• \`${r.id}\` **${r.name}** (${r.category || 'general'}) — ${status} • ${streakText} • ${resetText}`;
        });

        const embed = new EmbedBuilder()
            .setTitle('📋 Daily Routines')
            .setColor(pending.length > 0 ? 0xf59e0b : 0x22c55e)
            .setDescription(lines.join('\n').slice(0, 4000))
            .setFooter({ text: `${pending.length} pending • Use !done <id> or tap a button • All times PHT` })
            .setTimestamp(now);

        const components = [];
        const buttonRoutines = ordered.slice(0, 5);
        for (const r of buttonRoutines) {
            if (!r.enabled) continue;
            const labelName = String(r.name || r.id);
            const doneLabel = `Done: ${labelName}`.slice(0, 80);
            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId(`zen_routine_done:${r.id}`)
                    .setLabel(doneLabel)
                    .setStyle(ButtonStyle.Success),
                new ButtonBuilder()
                    .setCustomId(`zen_routine_snooze:${r.id}`)
                    .setLabel('Snooze 2h')
                    .setStyle(ButtonStyle.Secondary)
            );
            components.push(row);
        }

        return await message.reply({
            embeds: [embed],
            components: components.slice(0, 5)
        });
    }

    async cmdDoneRoutine(message, args = []) {
        if (!this.dailyStore) {
            return await message.reply('DailyStore is not initialized.');
        }
        const id = String(args[0] || '').trim();
        if (!id) {
            return await message.reply('Usage: `!done <routine_id>` (see `!routines` for IDs).');
        }
        let routine;
        try {
            routine = this.dailyStore.completeRoutine(id);
        } catch (err) {
            return await message.reply(`❌ Failed to complete routine: ${err.message}`);
        }
        if (!routine) {
            return await message.reply(`⚠️ Routine \`${id}\` not found. Use \`!routines\` to list IDs.`);
        }
        const streak = Number(routine.streak) || 0;
        return await message.reply(`✅ Completed **${routine.name || id}** — 🔥 **${streak}-day streak**.`);
    }

    async cmdRoutine(message, args = [], argText = '') {
        if (!this.dailyStore) {
            return await message.reply('DailyStore is not initialized.');
        }
        const sub = String(args[0] || '').toLowerCase();
        const usage = (
            'Usage:\n' +
            '`!routine add <id> <name> | <category> | <HH:MM> | <days>`\n' +
            '`!routine toggle <id>`\n' +
            '`!routine delete <id>`'
        );
        if (!sub) return await message.reply(usage);

        if (sub === 'add') {
            const rest = argText.replace(/^add\s*/i, '').trim();
            const firstSpace = rest.search(/\s/);
            const id = (firstSpace === -1 ? rest : rest.slice(0, firstSpace)).trim();
            const remainder = firstSpace === -1 ? '' : rest.slice(firstSpace + 1).trim();
            if (!id || !remainder) {
                return await message.reply(usage);
            }
            const parts = remainder.split('|').map(p => p.trim());
            const name = parts[0] || '';
            if (!name) return await message.reply('Routine name is required. ' + usage);
            const category = parts[1] || 'general';
            const timeText = parts[2] || '04:00';
            const timeMatch = /^(\d{1,2}):(\d{2})$/.exec(timeText);
            if (!timeMatch) {
                return await message.reply('Invalid reset time. Use 24-hour `HH:MM`, e.g. `04:00`.');
            }
            const resetHour = Number(timeMatch[1]);
            const resetMinute = Number(timeMatch[2]);
            if (resetHour > 23 || resetMinute > 59) {
                return await message.reply('Invalid reset time. Use 24-hour `HH:MM` between `00:00` and `23:59`.');
            }
            const daysOfWeek = parts[3] || '*';
            try {
                const routine = this.dailyStore.upsertRoutine({
                    id,
                    name,
                    category,
                    resetHour,
                    resetMinute,
                    daysOfWeek,
                    timezone: this.config?.ownerTimezone || 'Asia/Manila'
                });
                if (!routine) return await message.reply('⚠️ Could not save routine (DailyStore unavailable).');
                return await message.reply(
                    `✅ Saved routine **${routine.name}** (\`${routine.id}\`) — category **${routine.category}**, reset **${this._formatRoutineReset(routine)}**, days \`${routine.days_of_week}\`.`
                );
            } catch (err) {
                return await message.reply(`❌ Failed to add routine: ${err.message}`);
            }
        }

        if (sub === 'toggle') {
            const id = String(args[1] || '').trim();
            if (!id) return await message.reply('Usage: `!routine toggle <id>`');
            const routine = this.dailyStore.toggleRoutine(id);
            if (!routine) return await message.reply(`⚠️ Routine \`${id}\` not found.`);
            return await message.reply(`✅ Routine **${routine.name}** (\`${routine.id}\`) is now **${routine.enabled ? 'enabled' : 'disabled'}**.`);
        }

        if (sub === 'delete' || sub === 'remove') {
            const id = String(args[1] || '').trim();
            if (!id) return await message.reply('Usage: `!routine delete <id>`');
            const deleted = this.dailyStore.deleteRoutine(id);
            if (!deleted) return await message.reply(`⚠️ Routine \`${id}\` not found.`);
            return await message.reply(`🗑️ Deleted routine \`${id}\`.`);
        }

        return await message.reply(usage);
    }

    async cmdVip(message, args = []) {
        if (!this.dailyStore) {
            return await message.reply('DailyStore is not initialized.');
        }
        const sub = String(args[0] || 'list').toLowerCase();
        const usage = (
            'Usage:\n' +
            '`!vip list`\n' +
            '`!vip add @user [mins]` (or Discord ID/username)\n' +
            '`!vip add messenger <name> [mins]`\n' +
            '`!vip remove <id>`'
        );

        if (sub === 'list') {
            let contacts = [];
            try {
                contacts = this.dailyStore.listVipContacts() || [];
            } catch (err) {
                return await message.reply(`❌ Failed to list VIP contacts: ${err.message}`);
            }
            if (contacts.length === 0) {
                return await message.reply('No VIP contacts configured. Add one with `!vip add @user` or `!vip add messenger <name>`.');
            }
            const lines = contacts.map(c => {
                const bits = [`\`${c.id}\` — **${c.name}**`, `(${c.source})`];
                if (c.discord_user_id) bits.push(`discord:\`${c.discord_user_id}\``);
                if (c.channel_id) bits.push(`channel:\`${c.channel_id}\``);
                bits.push(`nudge ${c.nudge_delay_mins ?? 45}m`);
                return `• ${bits.join(' • ')}`;
            });
            const embed = new EmbedBuilder()
                .setTitle('⭐ VIP Contacts')
                .setColor(0xf59e0b)
                .setDescription(lines.join('\n').slice(0, 4000))
                .setFooter({ text: `${contacts.length} VIP contact(s)` });
            return await message.reply({ embeds: [embed] });
        }

        if (sub === 'add') {
            const rest = args.slice(1);
            if (rest.length === 0) return await message.reply(usage);

            let delayMins = 45;
            const parseDelay = (tokens) => {
                if (tokens.length >= 2 && /^\d+$/.test(tokens[tokens.length - 1])) {
                    const n = parseInt(tokens[tokens.length - 1], 10);
                    if (n > 0) {
                        delayMins = n;
                        tokens.pop();
                    }
                }
                return tokens;
            };

            if (rest[0].toLowerCase() === 'messenger') {
                const tokens = parseDelay(rest.slice(1));
                const name = tokens.join(' ').trim();
                if (!name) return await message.reply('Usage: `!vip add messenger <name> [mins]`');
                try {
                    const contact = this.dailyStore.upsertVipContact({
                        name,
                        source: 'messenger',
                        nudgeDelayMins: delayMins
                    });
                    if (!contact) return await message.reply('⚠️ Could not save VIP contact.');
                    return await message.reply(`✅ Added VIP **${contact.name}** (\`${contact.id}\`) on **messenger** — nudge after **${contact.nudge_delay_mins}m**.`);
                } catch (err) {
                    return await message.reply(`❌ Failed to add VIP contact: ${err.message}`);
                }
            }

            const tokens = parseDelay([...rest]);
            const target = (tokens[0] || '').trim();
            if (!target) return await message.reply(usage);

            let discordUserId = null;
            let name = '';
            let channelId = null;

            const mentionUser =
                (message.mentions?.users?.first ? message.mentions.users.first() : null) ||
                (message.mentions?.users?.find ? message.mentions.users.find(() => true) : null);

            const mentionMatch = /^<@!?(\d+)>$/.exec(target);
            if (mentionMatch) {
                discordUserId = mentionMatch[1];
                const mentioned = mentionUser && String(mentionUser.id) === discordUserId ? mentionUser : null;
                let user = mentioned;
                if (!user && this.client?.users?.fetch) {
                    try { user = await this.client.users.fetch(discordUserId); } catch (e) {}
                }
                name = tokens.slice(1).join(' ').trim() || user?.username || user?.tag || discordUserId;
            } else if (/^\d{15,22}$/.test(target)) {
                discordUserId = target;
                let user = null;
                if (this.client?.users?.fetch) {
                    try { user = await this.client.users.fetch(discordUserId); } catch (e) {}
                }
                name = tokens.slice(1).join(' ').trim() || user?.username || user?.tag || discordUserId;
            } else {
                name = tokens.join(' ').trim();
                const lookup = name.replace(/^@/, '').toLowerCase();
                if (this.client?.users?.cache) {
                    const cached = this.client.users.cache.find(u =>
                        String(u?.username || '').toLowerCase() === lookup ||
                        String(u?.tag || '').toLowerCase() === lookup ||
                        String(u?.globalName || '').toLowerCase() === lookup
                    );
                    if (cached) discordUserId = cached.id;
                }
            }

            if (!name && !discordUserId) return await message.reply(usage);

            try {
                const contact = this.dailyStore.upsertVipContact({
                    name: name || discordUserId,
                    source: 'discord',
                    discordUserId,
                    channelId,
                    nudgeDelayMins: delayMins
                });
                if (!contact) return await message.reply('⚠️ Could not save VIP contact.');
                return await message.reply(
                    `✅ Added VIP **${contact.name}** (\`${contact.id}\`) on **discord**` +
                    `${contact.discord_user_id ? ` (user \`${contact.discord_user_id}\`)` : ''} — nudge after **${contact.nudge_delay_mins}m**.`
                );
            } catch (err) {
                return await message.reply(`❌ Failed to add VIP contact: ${err.message}`);
            }
        }

        if (sub === 'remove' || sub === 'delete') {
            const id = String(args[1] || '').trim();
            if (!id) return await message.reply('Usage: `!vip remove <id>`');
            const removed = this.dailyStore.removeVipContact(id);
            if (!removed) return await message.reply(`⚠️ VIP contact \`${id}\` not found.`);
            return await message.reply(`🗑️ Removed VIP contact \`${id}\`.`);
        }

        return await message.reply(usage);
    }

    async cmdUnanswered(message) {
        if (!this.dailyStore) {
            return await message.reply('DailyStore is not initialized.');
        }
        const now = Date.now();
        let items = [];
        try {
            items = this.dailyStore.getPendingUnanswered(now) || [];
        } catch (err) {
            return await message.reply(`❌ Failed to load unanswered messages: ${err.message}`);
        }
        if (items.length === 0) {
            return await message.reply('✅ No pending unanswered VIP messages — inbox clear.');
        }

        const lines = items.slice(0, 15).map(item => {
            const sender = item.sender_name || item.senderName || 'Unknown';
            const source = item.source || 'discord';
            const snippet = String(item.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 100);
            const received = Number(item.received_at || item.receivedAt) || now;
            return `• \`${item.id}\` — **${sender}** (${source}) <t:${Math.floor(received / 1000)}:R>${snippet ? `\n> ${snippet}` : ''}`;
        });
        const extra = items.length > 15 ? `\n…and ${items.length - 15} more` : '';

        const embed = new EmbedBuilder()
            .setTitle(`⏳ Pending Unanswered VIP Messages (${items.length})`)
            .setColor(0xf59e0b)
            .setDescription(lines.join('\n').slice(0, 3800) + extra)
            .setFooter({ text: 'Reply, mark as replied, snooze 1h, or dismiss' })
            .setTimestamp(now);

        const components = [];
        for (const item of items.slice(0, 5)) {
            if (!item?.id) continue;
            if (this.unansweredService?.buildNudgeComponents) {
                components.push(this.unansweredService.buildNudgeComponents(item));
            } else {
                components.push(new ActionRowBuilder().addComponents(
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
                ));
            }
        }

        return await message.reply({
            embeds: [embed],
            components: components.slice(0, 5)
        });
    }

    _listRecentVaultFiles(limit = 5) {
        const vaultDirs = this.workspaceService?.vaultDirs || [];
        const found = [];
        let scanned = 0;
        const scan = (dir, depth) => {
            if (depth > 2 || scanned >= 500) return;
            let entries = [];
            try {
                entries = fs.readdirSync(dir, { withFileTypes: true });
            } catch (e) {
                return;
            }
            for (const entry of entries) {
                if (scanned >= 500) return;
                scanned++;
                const entryPath = path.join(dir, entry.name);
                if (this.workspaceService?.isSensitiveFile?.(entryPath)) continue;
                if (entry.isDirectory()) {
                    scan(entryPath, depth + 1);
                } else if (entry.isFile()) {
                    try {
                        const stat = fs.statSync(entryPath);
                        const vaultName = path.basename(dir);
                        const rel = path.relative(dir, entryPath).replace(/\\/g, '/');
                        const rootVault = vaultDirs.find(v => {
                            const r = path.relative(v, entryPath);
                            return r && !r.startsWith('..') && !path.isAbsolute(r);
                        });
                        const displayPath = rootVault
                            ? `${path.basename(rootVault)}/${path.relative(rootVault, entryPath).replace(/\\/g, '/')}`
                            : `${vaultName}/${rel}`;
                        found.push({
                            name: entry.name,
                            path: displayPath,
                            sizeBytes: stat.size,
                            sizeFormatted: stat.size < 1024 ? `${stat.size} B` : stat.size < 1024 * 1024 ? `${(stat.size / 1024).toFixed(1)} KB` : `${(stat.size / (1024 * 1024)).toFixed(1)} MB`,
                            sendableToDiscord: stat.size > 0 && stat.size <= 25 * 1024 * 1024,
                            mtimeMs: stat.mtimeMs || 0
                        });
                    } catch (e) {}
                }
            }
        };
        for (const dir of vaultDirs) scan(dir, 0);
        found.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
        return found.slice(0, limit);
    }

    async cmdFiles(message, argText = '') {
        const isDM = !message.guild || (typeof message.channel?.isDMBased === 'function' && message.channel.isDMBased());
        if (!isDM) {
            return await message.reply('🔒 The Vault File Picker is DM-only. Run `!files [query]` in a direct message with ZenBot.');
        }
        if (!this.workspaceService) {
            return await message.reply('WorkspaceService is not initialized.');
        }

        const query = String(argText || '').trim();
        const now = Date.now();
        for (const [tok, entry] of this._recentFileTokens) {
            if (!entry || entry.expiresAt <= now) this._recentFileTokens.delete(tok);
        }

        let matches = [];
        try {
            if (query) {
                const res = await this.workspaceService.findFilesByName(query, 'all', 5);
                matches = Array.isArray(res?.matches) ? res.matches : (Array.isArray(res) ? res : []);
            } else {
                matches = this._listRecentVaultFiles(5);
                if (matches.length === 0) {
                    const res = await this.workspaceService.findFilesByName('', 'all', 5);
                    matches = Array.isArray(res?.matches) ? res.matches : (Array.isArray(res) ? res : []);
                }
            }
        } catch (err) {
            return await message.reply(`❌ Failed to search files: ${err.message}`);
        }

        matches = matches.slice(0, 5);
        if (matches.length === 0) {
            return await message.reply(query
                ? `No vault files found matching \`${query}\`.`
                : 'No recent files found in your Vault folders (Downloads / Documents / Desktop).');
        }

        const lines = [];
        const row = new ActionRowBuilder();
        matches.forEach((match, idx) => {
            const filePath = match.path || match.filePath || match.name;
            const name = match.name || path.basename(String(filePath || 'file'));
            let token = crypto.randomBytes(6).toString('hex');
            while (this._recentFileTokens.has(token)) token = crypto.randomBytes(6).toString('hex');
            this._recentFileTokens.set(token, {
                filePath,
                name,
                expiresAt: now + 15 * 60 * 1000
            });

            const sizeText = match.sizeFormatted || (match.sizeBytes ? `${(match.sizeBytes / 1024).toFixed(1)} KB` : '');
            const tooBig = match.sendableToDiscord === false || Number(match.sizeBytes) > 25 * 1024 * 1024;
            lines.push(`${idx + 1}. **${name}** — \`${filePath}\`${sizeText ? ` (${sizeText})` : ''}${tooBig ? ' ⚠️ >25MB' : ''}`);
            row.addComponents(
                new ButtonBuilder()
                    .setCustomId(`zen_file_send:${token}`)
                    .setLabel(`Send: ${name}`.slice(0, 80))
                    .setStyle(ButtonStyle.Primary)
            );
        });

        const embed = new EmbedBuilder()
            .setTitle(query ? `📂 Vault Files matching “${query.slice(0, 60)}”` : '📂 Recent Vault Files')
            .setColor(0x3b82f6)
            .setDescription(lines.join('\n').slice(0, 3800))
            .setFooter({ text: 'Tap a button to send straight to DM • 0 LLM tokens • buttons expire in 15 min' })
            .setTimestamp(now);

        return await message.reply({
            embeds: [embed],
            components: [row]
        });
    }

    // ==========================================
    // INTERACTIVE BUTTON & MODAL HANDLERS
    // ==========================================

    async handleButtonInteraction(interaction, nowMs = Date.now()) {
        if (!this.isOwner(interaction)) {
            return await interaction.reply({
                content: 'Only Lance (bot owner) can use ZenBot interactive controls.',
                flags: MessageFlags.Ephemeral
            });
        }

        const customId = interaction.customId || '';
        const parts = customId.split(':');
        const action = parts[0];
        const ephFlags = interaction.guild ? { flags: MessageFlags.Ephemeral } : {};

        try {
            if (action === 'zen_reply_modal') {
                const targetChannelId = parts[1];
                let chLabel = 'channel';
                try {
                    const ch = await this.client.channels.fetch(targetChannelId);
                    if (ch?.name) chLabel = `#${ch.name}`.slice(0, 25);
                } catch (e) {}

                const modal = new ModalBuilder()
                    .setCustomId(`zen_reply_submit:${targetChannelId}`)
                    .setTitle(`Quick Reply to ${chLabel}`);

                const input = new TextInputBuilder()
                    .setCustomId('reply_text')
                    .setLabel('Message to send via ZenBot')
                    .setStyle(TextInputStyle.Paragraph)
                    .setPlaceholder('Type your reply here...')
                    .setRequired(true)
                    .setMaxLength(1800);

                modal.addComponents(new ActionRowBuilder().addComponents(input));
                return await interaction.showModal(modal);
            }

            if (action === 'zen_upg_approve' || action === 'zen_upg_reject') {
                if (!this.selfUpgradeService) {
                    return await interaction.reply({ content: 'SelfUpgradeService is not initialized.', flags: MessageFlags.Ephemeral });
                }
                await interaction.deferReply();
                const targetId = parts[1] || 'all';

                if (action === 'zen_upg_approve') {
                    const res = await this.selfUpgradeService.approve(targetId, {
                        notifyChannelId: interaction.channelId || null,
                        notifyUserId: interaction.user?.id || null
                    });
                    if (!res.success && (!res.failed || res.failed.length === 0)) {
                        return await interaction.editReply(`⚠️ ${res.message}`);
                    }
                    const lines = [];
                    if (res.applied?.length > 0) {
                        lines.push(`✅ **Approved & Applied (${res.applied.length}):**`);
                        res.applied.forEach(p => lines.push(`• \`${p.filePath}\` (\`${p.id}\`) — *${p.reason}* (Syntax verified ✓)`));
                        if (res.restarting) {
                            lines.push(`\n🔄 **Restarting ZenBot automatically** to load the upgraded code — I'll confirm here once I'm back online.`);
                        }
                    }
                    if (res.failed?.length > 0) {
                        lines.push(`\n❌ **Failed & Auto-Rolled Back (${res.failed.length}):**`);
                        res.failed.forEach(f => lines.push(`• \`${f.filePath}\` (\`${f.id}\`): ${f.error}`));
                    }
                    try { await interaction.message.edit({ components: [] }); } catch (e) {}
                    return await interaction.editReply(lines.join('\n'));
                } else {
                    const res = this.selfUpgradeService.reject(targetId);
                    if (!res.success) return await interaction.editReply(`⚠️ ${res.message}`);
                    const names = res.rejected.map(p => `\`${p.filePath}\` (\`${p.id}\`)`).join(', ');
                    try { await interaction.message.edit({ components: [] }); } catch (e) {}
                    return await interaction.editReply(`🛑 Rejected and discarded pending proposal(s): ${names}`);
                }
            }

            if (action === 'zen_avail_online' || action === 'zen_avail_mute') {
                if (!this.ownerAvailability) {
                    return await interaction.reply({ content: 'OwnerAvailabilityService is not initialized.', flags: MessageFlags.Ephemeral });
                }
                const targetChannelId = parts[1] || 'global';
                if (action === 'zen_avail_online') {
                    this.ownerAvailability.suppressChannel('global', 60 * 60 * 1000);
                    this.ownerAvailability.setManualState('on', 'Confirmed online via quick button');
                    return await interaction.reply({
                        content: '🟢 Status set to **AVAILABLE** and AFK auto-replies muted globally for **1 hour**.',
                        flags: MessageFlags.Ephemeral
                    });
                } else {
                    this.ownerAvailability.suppressChannel(targetChannelId, 60 * 60 * 1000);
                    return await interaction.reply({
                        content: `🔕 Muted AFK auto-replies for channel \`${targetChannelId}\` for **1 hour**.`,
                        flags: MessageFlags.Ephemeral
                    });
                }
            }

            if (action === 'zen_auto_mute' || action === 'zen_auto_del') {
                if (!this.automationService) {
                    return await interaction.reply({ content: 'AutomationService is not initialized.', flags: MessageFlags.Ephemeral });
                }
                const autoId = parts[1];
                if (action === 'zen_auto_mute') {
                    const durationMs = parseInt(parts[2] || '3600000', 10) || 3600000;
                    const res = this.automationService.muteAutomation(autoId, durationMs);
                    if (!res.success) return await interaction.reply({ content: `⚠️ ${res.message}`, flags: MessageFlags.Ephemeral });
                    return await interaction.reply({
                        content: `🔕 Snoozed **"${res.automation.name}"** for **${Math.round(durationMs / 60000)}m**.`,
                        flags: MessageFlags.Ephemeral
                    });
                } else {
                    const res = this.automationService.deleteAutomation(autoId, interaction.user.id);
                    if (!res.success) return await interaction.reply({ content: `⚠️ ${res.message}`, flags: MessageFlags.Ephemeral });
                    try { await interaction.message.edit({ components: [] }); } catch (e) {}
                    return await interaction.reply({
                        content: `🗑️ Disabled & deleted automation **"${res.removed.name}"**.`,
                        flags: MessageFlags.Ephemeral
                    });
                }
            }

            if (action === 'zen_rem_snooze' || action === 'zen_rem_done' || action === 'zen_rem_stop') {
                if (!this.reminderService) {
                    return await interaction.reply({ content: 'ReminderService is not initialized.', flags: MessageFlags.Ephemeral });
                }
                const remId = parts[1];
                if (action === 'zen_rem_snooze') {
                    const mins = parseInt(parts[2] || '15', 10) || 15;
                    const res = this.reminderService.snoozeReminder(remId, mins, interaction.user.id, nowMs);
                    if (!res.success) return await interaction.reply({ content: `⚠️ ${res.message}`, flags: MessageFlags.Ephemeral });
                    return await interaction.reply({
                        content: `⏰ Snoozed **"${res.reminder.task}"** for **${mins}m** (next alert: **${res.reminder.dueTimeStr}**).`,
                        flags: MessageFlags.Ephemeral
                    });
                } else if (action === 'zen_rem_stop') {
                    const res = this.reminderService.deleteReminder(remId, interaction.user.id);
                    if (!res.success) {
                        return await interaction.reply({ content: `⚠️ ${res.message}`, flags: MessageFlags.Ephemeral });
                    }
                    try { await interaction.message.edit({ components: [] }); } catch (e) {}
                    return await interaction.reply({
                        content: `🛑 Stopped repeating reminder **"${res.removed.task}"**.`,
                        flags: MessageFlags.Ephemeral
                    });
                } else {
                    const res = this.reminderService.completeReminder(remId, interaction.user.id, nowMs);
                    if (!res.success) {
                        return await interaction.reply({ content: `⚠️ ${res.message}`, flags: MessageFlags.Ephemeral });
                    }
                    try { await interaction.message.edit({ components: [] }); } catch (e) {}
                    if (res.repeating) {
                        const nextDue = Number(res.reminder.dueAt);
                        const nextText = Number.isFinite(nextDue)
                            ? `${this._formatOwnerDateTime(nextDue)} (<t:${Math.floor(nextDue / 1000)}:f>)`
                            : 'the next scheduled time';
                        return await interaction.reply({
                            content: `✅ Done — this reminder repeats. Next: **${nextText}**. To stop it, use \`!delremind ${res.reminder.id}\` or tap **Stop repeating** on the next alert.`,
                            flags: MessageFlags.Ephemeral
                        });
                    }
                    return await interaction.reply({
                        content: `✅ Marked reminder **"${res.reminder.task}"** complete.`,
                        flags: MessageFlags.Ephemeral
                    });
                }
            }

            if (action === 'zen_commit_done' || action === 'zen_commit_snooze' || action === 'zen_commit_drop') {
                if (!this.dailyStore) {
                    return await interaction.reply({ content: 'DailyStore is not initialized.', flags: MessageFlags.Ephemeral });
                }
                const commitId = parts[1];
                if (!commitId) {
                    return await interaction.reply({ content: '⚠️ Commitment not found or already closed.', flags: MessageFlags.Ephemeral });
                }
                if (action === 'zen_commit_done') {
                    const isOpen = (this.dailyStore.listOpenCommitments() || []).some(row => row.id === commitId);
                    const commitment = isOpen ? this.dailyStore.completeCommitment(commitId, nowMs) : null;
                    if (!commitment) {
                        return await interaction.reply({ content: `⚠️ Commitment \`${commitId}\` not found or already closed.`, flags: MessageFlags.Ephemeral });
                    }
                    try {
                        this.notifyService?.recordFeedback?.(interaction.message?.id || commitId, 'done');
                    } catch (e) {}
                    try { await interaction.message.edit({ components: [] }); } catch (e) {}
                    return await interaction.reply({
                        content: `✅ Completed commitment **${commitment.what}**.`,
                        flags: MessageFlags.Ephemeral
                    });
                }
                if (action === 'zen_commit_snooze') {
                    const mins = Math.max(1, parseInt(parts[2] || '60', 10) || 60);
                    const commitment = this.dailyStore.snoozeCommitment(commitId, mins * 60 * 1000, nowMs);
                    if (!commitment) {
                        return await interaction.reply({ content: `⚠️ Commitment \`${commitId}\` not found or already closed.`, flags: MessageFlags.Ephemeral });
                    }
                    try {
                        this.notifyService?.recordFeedback?.(interaction.message?.id || commitId, 'snoozed');
                    } catch (e) {}
                    return await interaction.reply({
                        content: `⏰ Snoozed commitment **${commitment.what}** for **${mins}m**.`,
                        flags: MessageFlags.Ephemeral
                    });
                }
                const commitment = this.dailyStore.cancelCommitment(commitId, nowMs);
                if (!commitment) {
                    return await interaction.reply({ content: `⚠️ Commitment \`${commitId}\` not found or already closed.`, flags: MessageFlags.Ephemeral });
                }
                try {
                    this.notifyService?.recordFeedback?.(interaction.message?.id || commitId, 'dropped');
                } catch (e) {}
                try { await interaction.message.edit({ components: [] }); } catch (e) {}
                return await interaction.reply({
                    content: `🗑️ Dropped commitment **${commitment.what}**.`,
                    flags: MessageFlags.Ephemeral
                });
            }

            if (action === 'zen_avail_set') {
                if (!this.ownerAvailability) {
                    return await interaction.reply({ content: 'OwnerAvailabilityService is not initialized.', flags: MessageFlags.Ephemeral });
                }
                const targetMode = (parts[1] || 'auto').toLowerCase();
                const mapMode = { online: 'on', afk: 'away', sleep: 'sleep', auto: 'auto' };
                const res = this.ownerAvailability.setManualState(mapMode[targetMode] || 'auto', targetMode === 'online' ? 'Confirmed online via button' : null);
                if (res?.error) {
                    return await interaction.reply({ content: `⚠️ ${res.error}`, flags: MessageFlags.Ephemeral });
                }
                if (targetMode === 'online') {
                    this.ownerAvailability.suppressChannel('global', 60 * 60 * 1000);
                }
                const embed = this.ownerAvailability.getStatusEmbed();
                const components = this.ownerAvailability.buildStatusComponents ? this.ownerAvailability.buildStatusComponents() : [];
                return await interaction.reply({
                    content: `✅ ${res.message}`,
                    embeds: [embed],
                    components,
                    ...ephFlags
                });
            }

            if (action === 'zen_panel') {
                const section = (parts[1] || 'availability').toLowerCase();
                if (section === 'availability') {
                    if (!this.ownerAvailability) return await interaction.reply({ content: 'OwnerAvailabilityService is not initialized.', flags: MessageFlags.Ephemeral });
                    return await interaction.reply({
                        embeds: [this.ownerAvailability.getStatusEmbed()],
                        components: this.ownerAvailability.buildStatusComponents ? this.ownerAvailability.buildStatusComponents() : [],
                        ...ephFlags
                    });
                }
                if (section === 'automations') {
                    if (!this.automationService) return await interaction.reply({ content: 'AutomationService is not initialized.', flags: MessageFlags.Ephemeral });
                    return await interaction.reply({ ...this._buildAutomationListPayload(interaction.user.id), ...ephFlags });
                }
                if (section === 'reminders') {
                    if (!this.reminderService) return await interaction.reply({ content: 'ReminderService is not initialized.', flags: MessageFlags.Ephemeral });
                    return await interaction.reply({ ...this._buildReminderListPayload(interaction.user.id), ...ephFlags });
                }
            }

            if (action === 'zen_lifecycle') {
                const mode = (parts[1] || 'standby').toLowerCase();
                if (mode === 'standby') {
                    const res = lifecycle.applyStandbyMode(this.config, { client: this.client });
                    return await interaction.reply({ content: `⏸️ ${res.message}`, components: this.buildLifecycleComponents(), ...ephFlags });
                }
                if (mode === 'maintenance') {
                    const res = lifecycle.applyMaintenanceMode(this.config, { client: this.client });
                    return await interaction.reply({ content: res.message, components: this.buildLifecycleComponents(), ...ephFlags });
                }
                if (mode === 'wake') {
                    const res = lifecycle.applyWakeMode(this.config, { client: this.client, botProfileService: this.botProfileService });
                    return await interaction.reply({ content: `🟢 ${res.message}`, components: this.buildLifecycleComponents(), ...ephFlags });
                }
                if (mode === 'shutdown') {
                    const res = lifecycle.scheduleShutdown(this.config, {
                        client: this.client,
                        ownerAvailability: this.ownerAvailability,
                        reminderService: this.reminderService,
                        automationService: this.automationService
                    });
                    return await interaction.reply({ content: `🛑 ${res.message}`, ...ephFlags });
                }
                if (mode === 'restart') {
                    const res = lifecycle.scheduleRestart(this.config, {
                        client: this.client,
                        ownerAvailability: this.ownerAvailability,
                        reminderService: this.reminderService,
                        automationService: this.automationService
                    });
                    return await interaction.reply({ content: `🔄 ${res.message}`, ...ephFlags });
                }
            }

            if (action === 'zen_auto_run') {
                if (!this.automationService) {
                    return await interaction.reply({ content: 'AutomationService is not initialized.', flags: MessageFlags.Ephemeral });
                }
                const autoId = parts[1];
                const list = this.automationService.listAutomations(interaction.user.id);
                const target = list.find(a => a.id === autoId);
                if (!target) {
                    return await interaction.reply({ content: `⚠️ Automation \`${autoId}\` not found.`, flags: MessageFlags.Ephemeral });
                }
                await interaction.deferReply(ephFlags);
                await this.automationService.executeAutomation(target);
                return await interaction.editReply(`▶️ Executed **"${target.name}"** — Status: \`${target.lastStatus || 'done'}\``);
            }

            if (action === 'zen_routine_done') {
                if (!this.dailyStore) {
                    return await interaction.reply({ content: 'DailyStore is not initialized.', flags: MessageFlags.Ephemeral });
                }
                const routineId = customId.slice('zen_routine_done:'.length);
                const routine = this.dailyStore.completeRoutine(routineId);
                if (!routine) {
                    return await interaction.reply({ content: `⚠️ Routine \`${routineId}\` not found.`, flags: MessageFlags.Ephemeral });
                }
                const streak = Number(routine.streak) || 0;
                try {
                    this.notifyService?.recordFeedback?.(interaction.message?.id || routineId, 'routine_done');
                } catch (e) {}
                return await interaction.reply({
                    content: `✅ Completed **${routine.name || routineId}** — 🔥 **${streak}-day streak**.`,
                    flags: MessageFlags.Ephemeral
                });
            }

            if (action === 'zen_routine_snooze') {
                if (!this.dailyStore) {
                    return await interaction.reply({ content: 'DailyStore is not initialized.', flags: MessageFlags.Ephemeral });
                }
                const routineId = customId.slice('zen_routine_snooze:'.length);
                const routine = this.dailyStore.snoozeRoutine(routineId, 2 * 60 * 60 * 1000);
                if (!routine) {
                    return await interaction.reply({ content: `⚠️ Routine \`${routineId}\` not found.`, flags: MessageFlags.Ephemeral });
                }
                try {
                    this.notifyService?.recordFeedback?.(interaction.message?.id || routineId, 'snoozed');
                } catch (e) {}
                return await interaction.reply({
                    content: `⏰ Snoozed **${routine.name || routineId}** for **2 hours**.`,
                    flags: MessageFlags.Ephemeral
                });
            }

            if (action === 'zen_unanswered_done' || action === 'zen_unanswered_snooze' || action === 'zen_unanswered_dismiss') {
                if (!this.dailyStore) {
                    return await interaction.reply({ content: 'DailyStore is not initialized.', flags: MessageFlags.Ephemeral });
                }
                const itemId = customId.slice(`${action}:`.length);
                if (action === 'zen_unanswered_done') {
                    const item = this.dailyStore.markUnansweredStatus(itemId, 'replied');
                    if (!item) {
                        return await interaction.reply({ content: `⚠️ Unanswered message \`${itemId}\` not found.`, flags: MessageFlags.Ephemeral });
                    }
                    try {
                        this.notifyService?.recordFeedback?.(interaction.message?.id || itemId, 'replied');
                    } catch (e) {}
                    return await interaction.reply({
                        content: `✅ Marked **${item.sender_name || item.senderName || 'message'}** as already replied.`,
                        flags: MessageFlags.Ephemeral
                    });
                }
                if (action === 'zen_unanswered_snooze') {
                    const item = this.dailyStore.snoozeUnanswered(itemId, 60 * 60 * 1000);
                    if (!item) {
                        return await interaction.reply({ content: `⚠️ Unanswered message \`${itemId}\` not found.`, flags: MessageFlags.Ephemeral });
                    }
                    try {
                        this.notifyService?.recordFeedback?.(interaction.message?.id || itemId, 'snoozed');
                    } catch (e) {}
                    return await interaction.reply({
                        content: `⏰ Snoozed unanswered nudge from **${item.sender_name || item.senderName || 'sender'}** for **1 hour**.`,
                        flags: MessageFlags.Ephemeral
                    });
                }
                const item = this.dailyStore.markUnansweredStatus(itemId, 'dismissed');
                if (!item) {
                    return await interaction.reply({ content: `⚠️ Unanswered message \`${itemId}\` not found.`, flags: MessageFlags.Ephemeral });
                }
                try {
                    this.notifyService?.recordFeedback?.(interaction.message?.id || itemId, 'dismissed');
                } catch (e) {}
                return await interaction.reply({
                    content: `🗑️ Dismissed unanswered message from **${item.sender_name || item.senderName || 'sender'}**.`,
                    flags: MessageFlags.Ephemeral
                });
            }

            if (action === 'zen_brief_refresh') {
                if (!this.dailyBriefService) {
                    return await interaction.reply({ content: 'DailyBriefService is not initialized.', flags: MessageFlags.Ephemeral });
                }
                const payload = await this.dailyBriefService.buildBriefPayload(Date.now());
                const updatePayload = {
                    embeds: payload?.embeds || [],
                    components: payload?.components || []
                };
                try {
                    return await interaction.update(updatePayload);
                } catch (e) {
                    return await interaction.reply({ ...updatePayload, flags: MessageFlags.Ephemeral });
                }
            }

            if (action === 'zen_file_send') {
                const isDM = !interaction.guild || (typeof interaction.channel?.isDMBased === 'function' && interaction.channel.isDMBased());
                if (this.config?.security?.verifyFileAccess) {
                    const access = this.config.security.verifyFileAccess({
                        userId: interaction.user?.id,
                        username: interaction.user?.username,
                        isDM
                    });
                    if (!access.allowed) {
                        return await interaction.reply({ content: `🔒 **High-Security Vault Lock:** ${access.reason}`, flags: MessageFlags.Ephemeral });
                    }
                }
                if (!isDM) {
                    return await interaction.reply({ content: '🔒 The Vault File Picker is DM-only.', flags: MessageFlags.Ephemeral });
                }
                if (!this.workspaceService) {
                    return await interaction.reply({ content: 'WorkspaceService is not initialized.', flags: MessageFlags.Ephemeral });
                }
                const token = customId.slice('zen_file_send:'.length);
                const entry = this._recentFileTokens.get(token);
                if (!entry || entry.expiresAt <= Date.now()) {
                    if (entry) this._recentFileTokens.delete(token);
                    return await interaction.reply({ content: '⌛ This file picker button expired. Run `!files` again.', flags: MessageFlags.Ephemeral });
                }

                let fullPath;
                try {
                    fullPath = this.workspaceService.resolveReadPath(entry.filePath);
                } catch (err) {
                    return await interaction.reply({ content: `🔒 ${err.message}`, flags: MessageFlags.Ephemeral });
                }
                if (!fs.existsSync(fullPath)) {
                    return await interaction.reply({ content: `⚠️ File not found: \`${entry.filePath}\`.`, flags: MessageFlags.Ephemeral });
                }
                const stat = fs.statSync(fullPath);
                if (!stat.isFile()) {
                    return await interaction.reply({ content: `⚠️ \`${entry.filePath}\` is not a file.`, flags: MessageFlags.Ephemeral });
                }
                const maxBytes = 25 * 1024 * 1024;
                if (stat.size > maxBytes) {
                    return await interaction.reply({
                        content: `⚠️ **${entry.name}** is ${(stat.size / (1024 * 1024)).toFixed(2)} MB, exceeding Discord's 25 MB upload limit.`,
                        flags: MessageFlags.Ephemeral
                    });
                }

                try {
                    const ownerUser = await this.client.users.fetch(interaction.user.id);
                    const attachment = new AttachmentBuilder(fullPath, { name: entry.name });
                    await ownerUser.send({
                        content: `📎 \`${entry.name}\``,
                        files: [attachment]
                    });
                } catch (err) {
                    logger.error(`Vault file picker send failed (${entry.filePath}): ${err.message}`);
                    return await interaction.reply({ content: `❌ Failed to send file: ${err.message}`, flags: MessageFlags.Ephemeral });
                }
                return await interaction.reply({
                    content: `📎 Sent \`${entry.name}\` straight to your DM.`,
                    flags: MessageFlags.Ephemeral
                });
            }

            if (action === 'zen_send_file') {
                const isDM = !interaction.guild;
                if (this.config?.security?.verifyFileAccess) {
                    const access = this.config.security.verifyFileAccess({
                        userId: interaction.user?.id,
                        username: interaction.user?.username,
                        isDM
                    });
                    if (!access.allowed) {
                        return await interaction.reply({ content: `🔒 **High-Security Vault Lock:** ${access.reason}`, flags: MessageFlags.Ephemeral });
                    }
                }
                const filePath = customId.slice('zen_send_file:'.length);
                await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                const { executeTool } = require('../services/llm/toolDefinitions');
                const res = await executeTool('send_file_to_owner', { filePath }, {
                    config: this.config,
                    workspaceService: this.workspaceService,
                    pcBridgeServer: this.pcBridgeServer,
                    client: this.client,
                    userId: interaction.user.id,
                    username: interaction.user.username,
                    isDM
                });
                if (res?.error) {
                    return await interaction.editReply(`⚠️ Could not send file: ${res.error}`);
                }
                return await interaction.editReply(`📎 Sent \`${res.fileName}\` directly to your DM.`);
            }
        } catch (err) {
            logger.error(`Button interaction error (${customId}): ${err.message}`);
            if (interaction.deferred || interaction.replied) {
                return await interaction.editReply({ content: `Error: ${err.message}` }).catch(() => {});
            }
            return await interaction.reply({ content: `Error: ${err.message}`, flags: MessageFlags.Ephemeral }).catch(() => {});
        }
    }

    async handleModalSubmit(interaction) {
        if (!this.isOwner(interaction)) {
            return await interaction.reply({ content: 'Only Lance can submit this modal.', flags: MessageFlags.Ephemeral });
        }

        const customId = interaction.customId || '';
        if (customId.startsWith('zen_reply_submit:')) {
            const targetChannelId = customId.slice('zen_reply_submit:'.length);
            const text = interaction.fields.getTextInputValue('reply_text')?.trim();
            if (!text) {
                return await interaction.reply({ content: 'Reply message cannot be empty.', flags: MessageFlags.Ephemeral });
            }
            try {
                const targetChannel = await this.client.channels.fetch(targetChannelId);
                if (!targetChannel || !targetChannel.isTextBased()) {
                    return await interaction.reply({ content: `Channel \`${targetChannelId}\` not found or not text-based.`, flags: MessageFlags.Ephemeral });
                }
                await targetChannel.send(text);
                const loc = targetChannel.guild ? `#${targetChannel.name} (${targetChannel.guild.name})` : `#${targetChannel.name || targetChannelId}`;
                return await interaction.reply({
                    content: `✅ Sent to **${loc}**:\n> ${text.slice(0, 300)}`,
                    flags: MessageFlags.Ephemeral
                });
            } catch (err) {
                return await interaction.reply({ content: `❌ Failed to send message: ${err.message}`, flags: MessageFlags.Ephemeral });
            }
        }
    }
}

module.exports = CommandHandler;
