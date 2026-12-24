const { Client, GatewayIntentBits, Partials, ActivityType, Events } = require('discord.js');
const config = require('./config');
const LLMManager = require('./services/llm');
const MemoryManager = require('./services/memory');
const CommandHandler = require('./handlers/commandHandler');
const MessageHandler = require('./handlers/messageHandler');
const ChannelHistoryService = require('./services/channelHistory');
const OwnerAvailabilityService = require('./services/ownerAvailability');
const StudyService = require('./services/studyService');
const BotProfileService = require('./services/botProfileService');
const WorkspaceService = require('./services/workspaceService');
const ReminderService = require('./services/reminderService');
const WebSearchService = require('./services/webSearchService');
const GoalService = require('./services/goalService');
const AutomationService = require('./services/automationService');
const MessageQueueService = require('./services/messageQueueService');
const SelfUpgradeService = require('./services/selfUpgradeService');
const { PcBridgeServer } = require('./services/pcBridgeServer');
const DailyStore = require('./core/dailyStore');
const NotifyService = require('./core/notifyService');
const UnansweredService = require('./services/unansweredService');
const DailyBriefService = require('./services/dailyBriefService');
const NudgeService = require('./services/nudgeService');
const { registerSlashCommands } = require('./handlers/slashCommands');
const lifecycle = require('./utils/lifecycle');
const { startLocalControl, PIPE_NAMES } = require('./utils/localControl');
const logger = require('./utils/logger');
const { writeJsonAtomicSync } = require('./utils/atomicWrite');
const fs = require('fs');
const path = require('path');

class ZenBot {
    constructor() {
        this.config = config;
        this.client = new Client({
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.MessageContent,
                GatewayIntentBits.DirectMessages,
                GatewayIntentBits.GuildVoiceStates,
                GatewayIntentBits.GuildMessageReactions,
                GatewayIntentBits.GuildMessageTyping,
                GatewayIntentBits.DirectMessageTyping
            ],
            partials: [
                Partials.Channel,
                Partials.Message,
                Partials.Reaction
            ]
        });

        this.llmManager = new LLMManager(this.config);
        this.memoryManager = new MemoryManager(this.config);
        this.channelHistory = new ChannelHistoryService(this.client, this.config);
        this.ownerAvailability = new OwnerAvailabilityService({
            config: this.config,
            client: this.client
        });
        this.studyService = new StudyService({
            config: this.config,
            llmManager: this.llmManager
        });
        this.botProfileService = new BotProfileService({
            config: this.config
        });
        this.workspaceService = new WorkspaceService({
            rootDir: this.config.paths.root,
            vaultDirs: this.config.paths.vaultPaths
        });
        this.selfUpgradeService = new SelfUpgradeService({
            config: this.config,
            workspaceService: this.workspaceService,
            client: this.client
        });
        this.reminderService = new ReminderService({
            config: this.config,
            storagePath: this.config.paths.reminders
        });
        this.webSearchService = new WebSearchService();
        this.goalService = new GoalService({
            config: this.config,
            llmManager: this.llmManager,
            workspaceService: this.workspaceService,
            webSearchService: this.webSearchService,
            reminderService: this.reminderService,
            selfUpgradeService: this.selfUpgradeService,
            channelHistory: this.channelHistory,
            automationService: this.automationService,
            ownerAvailability: this.ownerAvailability,
            memoryManager: this.memoryManager,
            client: this.client
        });
        this.automationService = new AutomationService({
            config: this.config,
            llmManager: this.llmManager,
            webSearchService: this.webSearchService,
            workspaceService: this.workspaceService,
            memoryManager: this.memoryManager,
            selfUpgradeService: this.selfUpgradeService,
            channelHistory: this.channelHistory,
            reminderService: this.reminderService,
            ownerAvailability: this.ownerAvailability,
            client: this.client,
            storagePath: this.config.paths.automations
        });
        this.goalService.automationService = this.automationService;
        this.messageQueueService = new MessageQueueService(1800);
        this.dailyStore = new DailyStore(this.config.paths.data);
        this.dailyStore.seedDefaultRoutinesIfEmpty();
        this.notifyService = new NotifyService({
            config: this.config,
            client: this.client,
            dailyStore: this.dailyStore
        });
        this.unansweredService = new UnansweredService({
            config: this.config,
            dailyStore: this.dailyStore,
            notifyService: this.notifyService,
            ownerAvailability: this.ownerAvailability,
            client: this.client
        });
        this.dailyBriefService = new DailyBriefService({
            config: this.config,
            dailyStore: this.dailyStore,
            notifyService: this.notifyService,
            reminderService: this.reminderService,
            ownerAvailability: this.ownerAvailability,
            client: this.client
        });
        this.nudgeService = new NudgeService({
            config: this.config,
            dailyStore: this.dailyStore,
            notifyService: this.notifyService
        });
        this.pcBridgeServer = new PcBridgeServer({
            config: this.config,
            ownerAvailability: this.ownerAvailability,
            onCapture: (deviceName, payload) => this._handleCapture(deviceName, payload),
            getHealthMeta: () => this._getDiscordHealth()
        });
        this.localControl = null;
        this.deadmanTimer = null;
        this.gatewayWatchdog = null;
        this._unhealthyTicks = 0;

        this.commandHandler = new CommandHandler({
            config: this.config,
            llmManager: this.llmManager,
            memoryManager: this.memoryManager,
            channelHistory: this.channelHistory,
            ownerAvailability: this.ownerAvailability,
            studyService: this.studyService,
            botProfileService: this.botProfileService,
            workspaceService: this.workspaceService,
            selfUpgradeService: this.selfUpgradeService,
            reminderService: this.reminderService,
            webSearchService: this.webSearchService,
            goalService: this.goalService,
            automationService: this.automationService,
            pcBridgeServer: this.pcBridgeServer,
            dailyStore: this.dailyStore,
            notifyService: this.notifyService,
            unansweredService: this.unansweredService,
            dailyBriefService: this.dailyBriefService,
            client: this.client
        });

        this.messageHandler = new MessageHandler({
            config: this.config,
            llmManager: this.llmManager,
            memoryManager: this.memoryManager,
            commandHandler: this.commandHandler,
            channelHistory: this.channelHistory,
            ownerAvailability: this.ownerAvailability,
            studyService: this.studyService,
            workspaceService: this.workspaceService,
            selfUpgradeService: this.selfUpgradeService,
            reminderService: this.reminderService,
            webSearchService: this.webSearchService,
            goalService: this.goalService,
            automationService: this.automationService,
            pcBridgeServer: this.pcBridgeServer,
            dailyStore: this.dailyStore,
            notifyService: this.notifyService,
            unansweredService: this.unansweredService,
            dailyBriefService: this.dailyBriefService,
            client: this.client
        });

        this.commandHandler.messageHandler = this.messageHandler;

        this.setupEventHandlers();
    }

    setupEventHandlers() {
        this.client.once(Events.ClientReady || 'ready', () => {
            logger.success(`=============================================`);
            logger.success(`ZenBot online as: ${this.client.user.tag}`);
            logger.info(`Active Provider: ${this.llmManager.currentProviderName.toUpperCase()}`);
            logger.info(`Channel lock: ${this.config.discord.channelIds?.join(', ') || this.config.discord.channelId || 'Any'}`);
            logger.info(`Authorized Owners: ${this.config.discord.allowedUserIds.join(', ') || 'All'}`);
            const servers = this.client.guilds.cache.map(g => `${g.name} (${g.id})`);
            logger.info(`Connected Servers (${servers.length}): ${servers.join(', ') || 'None'}`);
            logger.success(`=============================================`);

            this.botProfileService.applyPresence(this.client);
            this.botProfileService.watchProfile(this.client);
            this.reminderService.start(this.client);
            this.automationService.start(this.client);
            this.automationService.markEventsHooked?.();
            if (!this.config?.deployment?.isCloud) {
                this.ownerAvailability.startHardwareMonitor?.();
            } else {
                logger.info('Cloud mode active: host shell & source mutations disabled; awaiting PC Companion telemetry.');
            }
            this.ownerAvailability.syncRecentActivityFromGuilds(this.client).catch(() => {});
            this._startGatewayWatchdog();
            this._clearStaleMaintenanceState();
            this.unansweredService.start();
            this.dailyBriefService.start();
            this.nudgeService.start();
            this._startDeadmanHeartbeat();

            if (!this.botProfileService.getProfile().bio) {
                this.botProfileService.fetchBio(this.config.discord.token).catch(() => {});
            }

            // Ensure slash commands are synced with Discord on startup
            registerSlashCommands(this.config).catch(err => {
                logger.error('Background slash command registration error:', err.message);
            });

            // Send post-restart confirmation if a self-upgrade or owner restart wrote restart_notice.json
            const restartNotice = lifecycle.consumeRestartNotice(this.config.paths.data);
            if (restartNotice) {
                (async () => {
                    try {
                        const msg = `🟢 **ZenBot restarted and is back online!**\n> ${restartNotice.reason}`;
                        if (restartNotice.channelId) {
                            const ch = this.client.channels.cache.get(restartNotice.channelId) || await this.client.channels.fetch(restartNotice.channelId).catch(() => null);
                            if (ch && typeof ch.send === 'function') {
                                await ch.send(msg);
                                return;
                            }
                        }
                        const fallbackUserId = restartNotice.userId || this.config.security?.ownerId;
                        if (fallbackUserId) {
                            const user = await this.client.users.fetch(fallbackUserId).catch(() => null);
                            if (user) await user.send(msg);
                        }
                    } catch (e) {
                        logger.warn(`Could not deliver post-restart confirmation: ${e.message}`);
                    }
                })();
            }
        });

        this.client.on('messageCreate', async (message) => {
            try {
                if (message.author?.bot) return;
                this.automationService?.recordWatchedGuildEvent?.(message);
                // Zero-LLM VIP unanswered tracking; must see every message before queue debouncing
                this.unansweredService.onDiscordMessage(message).catch(() => {});
                this.messageQueueService.enqueue(message, async (finalMsg) => {
                    await this.messageHandler.handle(finalMsg);
                });
            } catch (err) {
                logger.error('Unhandled error in messageCreate event:', err);
            }
        });

        this.client.on(Events.InteractionCreate, async (interaction) => {
            try {
                await this.commandHandler.handleInteraction(interaction);
            } catch (err) {
                logger.error('Unhandled error in interactionCreate event:', err);
            }
        });

        this.client.on('voiceStateUpdate', (oldState, newState) => {
            try {
                this.ownerAvailability.updateVoiceState(oldState, newState);
            } catch (err) {
                logger.error('Error in voiceStateUpdate event:', err);
            }
        });

        this.client.on('messageReactionAdd', async (reaction, user) => {
            try {
                if (this.ownerAvailability.isOwner(user?.id)) {
                    this.ownerAvailability.recordActivity({
                        type: 'reaction',
                        channelId: reaction.message?.channel?.id,
                        guildId: reaction.message?.guild?.id
                    });
                }
            } catch (err) {
                logger.error('Error in messageReactionAdd event:', err);
            }
        });

        this.client.on('typingStart', (typing) => {
            try {
                if (this.ownerAvailability.isOwner(typing?.user?.id)) {
                    this.ownerAvailability.recordActivity({
                        type: 'typing',
                        channelId: typing.channel?.id,
                        guildId: typing.guild?.id
                    });
                }
            } catch (err) {
                logger.error('Error in typingStart event:', err);
            }
        });

        this.client.on('presenceUpdate', (oldPresence, newPresence) => {
            try {
                if (this.ownerAvailability.isOwner(newPresence?.userId)) {
                    if (['online', 'idle', 'dnd'].includes(newPresence.status)) {
                        this.ownerAvailability.recordActivity({
                            type: 'presence',
                            guildId: newPresence.guild?.id
                        });
                    }
                }
            } catch (err) {}
        });

        this.client.on('error', (err) => {
            logger.error('Discord client error:', err);
        });
    }

    _startGatewayWatchdog() {
        if (this.gatewayWatchdog) clearInterval(this.gatewayWatchdog);
        this._unhealthyTicks = 0;
        this.gatewayWatchdog = setInterval(() => {
            if (this.config?.runtime?.shuttingDown || this.config?.runtime?.standbyMode) return;
            const wsStatus = this.client?.ws?.status;
            // Status.Ready === 0 in discord.js
            if (wsStatus !== 0) {
                this._unhealthyTicks += 1;
                logger.warn(`Gateway Watchdog: WebSocket status=${wsStatus} (unhealthy checks: ${this._unhealthyTicks}/5)`);
                if (this._unhealthyTicks >= 5) {
                    logger.error('Gateway Watchdog: Discord connection stalled >5m. Exiting cleanly for supervisor auto-restart.');
                    process.exit(1);
                }
            } else {
                this._unhealthyTicks = 0;
            }
        }, 60 * 1000);
        if (typeof this.gatewayWatchdog.unref === 'function') this.gatewayWatchdog.unref();
    }

    /** Inbox-only ingestion for PC Bridge quick-capture requests. */
    _handleCapture(deviceName, payload) {
        if (payload.type === 'unanswered') {
            const rec = this.unansweredService.recordExternalUnanswered({
                app: payload.app || 'messenger',
                sender: payload.sender,
                snippet: payload.text
            });
            if (!rec?.id) throw new Error('Failed to record unanswered message.');
            return { id: rec.id };
        }
        if (payload.type === 'commitment') {
            const rec = this.dailyStore.addCommitment({
                what: payload.text,
                dueAt: payload.due ? Date.parse(payload.due) || null : null,
                source: deviceName || 'capture',
                origin: 'capture_api',
                sensitivity: 'private',
                tainted: false
            });
            if (!rec?.id) throw new Error('Failed to save commitment.');
            return { id: rec.id };
        }
        if (payload.type === 'routine_done') {
            const rec = this.dailyStore.completeRoutine(payload.routineId);
            if (!rec) throw new Error(`Routine "${payload.routineId}" not found.`);
            return { id: rec.id || payload.routineId };
        }
        throw new Error(`Unsupported capture type "${payload.type}".`);
    }

    /**
     * Marks maintenance_state.json inactive when the standalone responder that wrote it is gone.
     * In-process maintenance mode (config.runtime) is not stored in this file and is unaffected.
     */
    _clearStaleMaintenanceState() {
        const statePath = path.join(this.config.paths.data, 'maintenance_state.json');
        try {
            if (!fs.existsSync(statePath)) return;
            const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
            if (parsed?.active !== true || !parsed.pid || parsed.pid === process.pid) return;

            try {
                process.kill(parsed.pid, 0); // Signal 0 only checks existence
                logger.warn(`Maintenance state left as-is: PID ${parsed.pid} is still running.`);
                return;
            } catch (err) {
                if (err.code !== 'ESRCH') {
                    logger.warn(`Maintenance state left as-is: could not check PID ${parsed.pid} (${err.code}).`);
                    return;
                }
            }

            writeJsonAtomicSync(statePath, { active: false, pid: null, reason: null, endedAt: Date.now() });
            logger.info(`Cleared stale maintenance_state.json: responder PID ${parsed.pid} is no longer running (reason was "${parsed.reason}").`);
        } catch (err) {
            logger.warn(`Could not check maintenance_state.json: ${err.message}`);
        }
    }

    /** Optional external Dead-Man's Switch ping. The URL is never logged since it may embed a token. */
    _startDeadmanHeartbeat() {
        const url = this.config.monitoring?.deadmanPingUrl;
        if (!url) return;
        if (this.deadmanTimer) clearInterval(this.deadmanTimer);

        const ping = async () => {
            try {
                const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
                await res.body?.cancel();
                if (!res.ok) logger.warn(`Dead-man's switch ping failed: HTTP ${res.status}`);
            } catch (err) {
                logger.warn(`Dead-man's switch ping failed: ${err.cause?.code || err.name}`);
            }
        };

        ping();
        this.deadmanTimer = setInterval(ping, this.config.monitoring.deadmanIntervalMs || 300000);
        this.deadmanTimer.unref();
    }

    _getDiscordHealth() {
        return {
            discordReady: this.client?.ws?.status === 0 && Boolean(this.client?.user),
            discordTag: this.client?.user?.tag || null,
            wsStatus: this.client?.ws?.status ?? null
        };
    }

    /** Status payload for the local control pipe (desktop launcher / ctl). */
    _getControlStatus() {
        const runtime = this.config.runtime;
        const provider = this.llmManager?.getActiveProviderName?.()
            || this.llmManager?.currentProviderName
            || this.config.llm.defaultProvider;
        return {
            mode: runtime.maintenanceMode ? 'maintenance' : (runtime.standbyMode ? 'standby' : 'online'),
            ...this._getDiscordHealth(),
            provider,
            model: this.config.llm[provider]?.model || '',
            maintenanceReason: runtime.maintenanceReason || null,
            healthPort: this.pcBridgeServer?.port || 0,
            bridgeEnabled: Boolean(this.pcBridgeServer?.isEnabled?.()),
            bridgeConnected: Boolean(this.pcBridgeServer?.isConnected?.())
        };
    }

    _wakeFromStandby() {
        this.config.runtime.standbyMode = false;
        this.config.runtime.standbyReason = null;
        this.config.runtime.standbySince = null;
        try {
            this.botProfileService?.applyPresence?.(this.client);
        } catch (err) {
            logger.warn(`Could not refresh presence after wake: ${err.message}`);
        }
        logger.info('ZenBot woken from standby via local control.');
    }

    async start() {
        if (!this.config.discord.token) {
            throw new Error('DISCORD_TOKEN is missing in environment / zen.env!');
        }

        // Claimed first so a duplicate instance fails before binding ports or logging in
        this.localControl = await startLocalControl({
            pipeName: PIPE_NAMES.BOT,
            role: 'bot',
            getStatus: () => this._getControlStatus(),
            onStop: () => this.stop().catch((err) => {
                logger.error(`Shutdown via local control failed: ${err.message}`);
                process.exit(1);
            }),
            onWake: () => this._wakeFromStandby()
        });

        if (this.pcBridgeServer && (this.config.deployment?.healthPort > 0 || this.config.deployment?.isCloud)) {
            await this.pcBridgeServer.start().catch((err) => {
                logger.warn(`Health/PC Bridge server failed to start: ${err.message}`);
            });
        }

        logger.info(`Logging into Discord (${this.config.deployment?.isCloud ? 'CLOUD' : 'LOCAL'} mode)...`);
        await this.client.login(this.config.discord.token);
    }

    async stop() {
        // The control pipe, signals and commands can all request a stop
        if (this._stopping) return;
        this._stopping = true;
        logger.info('Shutting down ZenBot gracefully...');
        if (this.gatewayWatchdog) {
            clearInterval(this.gatewayWatchdog);
            this.gatewayWatchdog = null;
        }
        if (this.ownerAvailability) {
            this.ownerAvailability.stopHardwareMonitor?.();
        }
        if (this.reminderService) {
            this.reminderService.stop();
        }
        if (this.automationService) {
            this.automationService.stop();
        }
        this.unansweredService?.stop();
        this.dailyBriefService?.stop();
        this.nudgeService?.stop();
        if (this.deadmanTimer) {
            clearInterval(this.deadmanTimer);
            this.deadmanTimer = null;
        }
        if (this.pcBridgeServer) {
            await this.pcBridgeServer.stop().catch(() => {});
        }
        // Closed after the bridge so no capture request can write to a closed store
        this.dailyStore?.close();
        this.client.destroy();
        // Released last so a replacement instance cannot start while this one is still closing
        await this.localControl?.close?.().catch(() => {});
        this.localControl = null;
        process.exit(0);
    }
}

module.exports = ZenBot;
