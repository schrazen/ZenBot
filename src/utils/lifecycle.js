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

function _stopServices({ ownerAvailability, reminderService, automationService }) {
    try { ownerAvailability?.stopHardwareMonitor?.(); } catch (e) {}
    try { reminderService?.stop?.(); } catch (e) {}
    try { automationService?.stop?.(); } catch (e) {}
}

function scheduleShutdown(config, { client = null, rootDir = null, ownerAvailability = null, reminderService = null, automationService = null, withMaintenance = false, reason = null, delayMs = 1500, skipExit = false } = {}) {
    if (config) {
        config.runtime = config.runtime || {};
        config.runtime.shuttingDown = true;
    }

    const workDir = rootDir || config?.paths?.root || path.resolve(__dirname, '../..');
    const maintReason = reason || 'Upgrading systems & applying maintenance';
    logger.info(`ZenBot full process shutdown scheduled by owner (withMaintenance=${withMaintenance})...`);

    if (!skipExit) {
        const t = setTimeout(() => {
            _stopServices({ ownerAvailability, reminderService, automationService });
            try { client?.destroy?.(); } catch (e) {}
            if (withMaintenance) {
                try {
                    const child = spawn('node', ['scripts/maintenance-mode.js', '--reason', maintReason], {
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

function scheduleRestart(config, { client = null, rootDir = null, ownerAvailability = null, reminderService = null, automationService = null, delayMs = 1500, skipExit = false } = {}) {
    if (config) {
        config.runtime = config.runtime || {};
        config.runtime.shuttingDown = true;
    }

    const workDir = rootDir || config?.paths?.root || path.resolve(__dirname, '../..');
    logger.info('ZenBot process restart scheduled by owner...');

    if (!skipExit) {
        const t = setTimeout(() => {
            _stopServices({ ownerAvailability, reminderService, automationService });
            try { client?.destroy?.(); } catch (e) {}
            try {
                const child = spawn('node', ['index.js'], {
                    cwd: workDir,
                    detached: true,
                    stdio: 'ignore',
                    windowsHide: true
                });
                child.unref();
            } catch (e) {
                logger.error(`Failed to spawn restarted ZenBot process: ${e.message}`);
            }
            process.exit(0);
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
    scheduleRestart
};
