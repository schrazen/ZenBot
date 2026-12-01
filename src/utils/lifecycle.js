const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const logger = require('./logger');

/**
 * Shared ZenBot lifecycle transitions (Standby, Maintenance, Wake, Shutdown, Restart)
 * used by natural-language tools, prefix/slash commands, and Discord buttons.
 */
function applyStandbyMode(config, { client = null, reason = null } = {}) {
    if (!config) return { error: 'Config unavailable.' };
    config.runtime = config.runtime || {};
    config.runtime.standbyMode = true;
    config.runtime.standbyReason = reason || 'Standby mode requested by Lance';
    config.runtime.standbySince = Date.now();
    config.runtime.maintenanceMode = false;
    config.runtime.maintenanceReason = null;
    config.runtime.maintenanceSince = null;

    try {
        if (client?.user?.setPresence) {
            client.user.setPresence({
                status: 'idle',
                activities: [{ name: "Standby Mode (DM 'wake')" }]
            });
        }
    } catch (e) {}

    logger.info(`ZenBot entered STANDBY mode (${config.runtime.standbyReason}).`);
    return {
        success: true,
        mode: 'STANDBY',
        message: 'ZenBot is now in **Standby Mode**. Background automations, reminders, and server replies are paused. Send **"wake"** or `!wake` in DM anytime to resume.'
    };
}

function applyMaintenanceMode(config, { client = null, reason = null } = {}) {
    if (!config) return { error: 'Config unavailable.' };
    config.runtime = config.runtime || {};
    config.runtime.maintenanceMode = true;
    config.runtime.maintenanceReason = reason || 'Scheduled maintenance by Lance';
    config.runtime.maintenanceSince = Date.now();
    config.runtime.standbyMode = false;
    config.runtime.standbyReason = null;
    config.runtime.standbySince = null;

    try {
        if (client?.user?.setPresence) {
            client.user.setPresence({
                status: 'dnd',
                activities: [{ name: '🛠️ Under Maintenance — Back soon!' }]
            });
        }
    } catch (e) {}

    logger.info(`ZenBot entered MAINTENANCE mode (${config.runtime.maintenanceReason}).`);
    return {
        success: true,
        mode: 'MAINTENANCE',
        reason: config.runtime.maintenanceReason,
        message: `🛠️ ZenBot is now in **Maintenance Mode** (*${config.runtime.maintenanceReason}*). Background automations are paused and mentions/DMs will receive a maintenance notice until you send \`!wake\` or \`!maintenance off\`.`
    };
}

function applyWakeMode(config, { client = null, botProfileService = null } = {}) {
    if (!config) return { error: 'Config unavailable.' };
    config.runtime = config.runtime || {};
    config.runtime.standbyMode = false;
    config.runtime.standbyReason = null;
    config.runtime.standbySince = null;
    config.runtime.maintenanceMode = false;
    config.runtime.maintenanceReason = null;
    config.runtime.maintenanceSince = null;

    try {
        if (botProfileService?.applyPresence && client) {
            botProfileService.applyPresence(client);
        } else if (client?.user?.setPresence) {
            client.user.setPresence({
                status: 'online',
                activities: [{ name: 'trying my best | !help' }]
            });
        }
    } catch (e) {}

    logger.info('ZenBot resumed ONLINE mode.');
    return {
        success: true,
        mode: 'ONLINE',
        message: 'ZenBot is back **ONLINE**. Background automations, reminders, and availability monitoring have resumed.'
    };
}

function _stopServices({ ownerAvailability, reminderService, automationService, pcBridgeServer }) {
    try { ownerAvailability?.stopHardwareMonitor?.(); } catch (e) {}
    try { reminderService?.stop?.(); } catch (e) {}
    try { automationService?.stop?.(); } catch (e) {}
    try { pcBridgeServer?.stop?.(); } catch (e) {}
}

function writeRestartNotice(dataDir, { channelId = null, userId = null, reason = null } = {}) {
    if (!dataDir || (!channelId && !userId)) return null;
    try {
        if (!fs.existsSync(dataDir)) {
            fs.mkdirSync(dataDir, { recursive: true });
        }
        const noticePath = path.join(dataDir, 'restart_notice.json');
        const payload = {
            channelId: channelId || null,
            userId: userId || null,
            reason: reason || 'Manual restart requested by Lance',
            ts: Date.now()
        };
        fs.writeFileSync(noticePath, JSON.stringify(payload, null, 2), 'utf8');
        return payload;
    } catch (e) {
        logger.warn(`Failed to write restart_notice.json: ${e.message}`);
        return null;
    }
}

function consumeRestartNotice(dataDir, maxAgeMs = 180000) {
    if (!dataDir) return null;
    const noticePath = path.join(dataDir, 'restart_notice.json');
    if (!fs.existsSync(noticePath)) return null;
    try {
        const raw = fs.readFileSync(noticePath, 'utf8');
        fs.unlinkSync(noticePath);
        const parsed = JSON.parse(raw);
        if (!parsed || !parsed.ts || (Date.now() - parsed.ts) > maxAgeMs) {
            return null;
        }
        return parsed;
    } catch (e) {
        try { fs.unlinkSync(noticePath); } catch (unlinkErr) {}
        return null;
    }
}

function scheduleShutdown(config, { client = null, rootDir = null, ownerAvailability = null, reminderService = null, automationService = null, pcBridgeServer = null, withMaintenance = false, reason = null, delayMs = 1500, skipExit = false } = {}) {
    if (config) {
        config.runtime = config.runtime || {};
        config.runtime.shuttingDown = true;
    }

    const workDir = rootDir || config?.paths?.root || path.resolve(__dirname, '../..');
    const maintReason = reason || 'Upgrading systems & applying maintenance';
    logger.info(`ZenBot full process shutdown scheduled by owner (withMaintenance=${withMaintenance})...`);

    if (!skipExit) {
        const t = setTimeout(() => {
            _stopServices({ ownerAvailability, reminderService, automationService, pcBridgeServer });
            try { client?.destroy?.(); } catch (e) {}
            const finalize = setTimeout(() => {
                if (withMaintenance) {
                    try {
                        const maintScript = path.join(workDir, 'scripts', 'maintenance-mode.js');
                        const child = spawn(process.execPath, [maintScript, '--reason', maintReason], {
                            cwd: workDir,
                            detached: true,
                            stdio: 'ignore',
                            windowsHide: true
                        });
                        child.unref();
                    } catch (e) {
                        logger.error(`Failed to launch standalone maintenance responder: ${e.message}`);
                    }
                }
                process.exit(0);
            }, 250);
            if (typeof finalize.unref === 'function') finalize.unref();
        }, delayMs);
        if (typeof t.unref === 'function') t.unref();
    }

    return {
        success: true,
        mode: withMaintenance ? 'SHUTDOWN_MAINTENANCE' : 'SHUTDOWN',
        message: withMaintenance
            ? `Shutting down the main ZenBot process and switching to standalone **Maintenance Mode** (*${maintReason}*).`
            : 'Shutting down the ZenBot Node process cleanly now. You will need to start ZenBot from your PC to turn it back on.'
    };
}

function scheduleRestart(config, { client = null, rootDir = null, ownerAvailability = null, reminderService = null, automationService = null, pcBridgeServer = null, notifyChannelId = null, notifyUserId = null, restartReason = null, delayMs = 1500, skipExit = false } = {}) {
    if (config) {
        config.runtime = config.runtime || {};
        config.runtime.shuttingDown = true;
    }

    const workDir = rootDir || config?.paths?.root || path.resolve(__dirname, '../..');
    const dataDir = config?.paths?.data || path.join(workDir, 'data');
    logger.info('ZenBot process restart scheduled by owner...');

    if (notifyChannelId || notifyUserId) {
        writeRestartNotice(dataDir, {
            channelId: notifyChannelId,
            userId: notifyUserId,
            reason: restartReason || 'Manual restart requested by Lance'
        });
    }

    if (!skipExit) {
        const t = setTimeout(() => {
            _stopServices({ ownerAvailability, reminderService, automationService, pcBridgeServer });
            try { client?.destroy?.(); } catch (e) {}
            const spawnTimer = setTimeout(() => {
                try {
                    const entryScript = path.join(workDir, 'index.js');
                    const child = spawn(process.execPath, [entryScript], {
                        cwd: workDir,
                        detached: true,
                        stdio: 'ignore',
                        windowsHide: true
                    });
                    if (child.pid) {
                        try {
                            if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
                            fs.writeFileSync(path.join(dataDir, 'zenbot.pid'), String(child.pid), 'utf8');
                        } catch (pidErr) {}
                    }
                    child.unref();
                } catch (e) {
                    logger.error(`Failed to spawn restarted ZenBot process: ${e.message}`);
                }
                process.exit(0);
            }, 250);
            if (typeof spawnTimer.unref === 'function') spawnTimer.unref();
        }, delayMs);
        if (typeof t.unref === 'function') t.unref();
    }

    return {
        success: true,
        mode: 'RESTARTING',
        message: 'Restarting ZenBot process cleanly now. Expect ZenBot back online in a few seconds.'
    };
}

module.exports = {
    applyStandbyMode,
    applyMaintenanceMode,
    applyWakeMode,
    scheduleShutdown,
    scheduleRestart,
    consumeRestartNotice
};
