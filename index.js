/**
 * ZenBot — Personal AI Assistant
 * Entrypoint with fatal crash & rejection guards for 24/7 systemd/Docker supervision.
 */

const ZenBot = require('./src/bot');
const logger = require('./src/utils/logger');

const bot = new ZenBot();

process.on('unhandledRejection', (reason) => {
    const msg = reason?.stack || reason?.message || String(reason);
    logger.error(`Unhandled Promise Rejection: ${msg}`);
});

process.on('uncaughtException', (err) => {
    logger.error(`Uncaught Exception: ${err?.stack || err?.message || err}`);
    // Exit non-zero so systemd/Docker Restart=always brings a clean instance back online
    setTimeout(() => process.exit(1), 500).unref();
});

// Handle graceful termination
process.on('SIGINT', () => bot.stop());
process.on('SIGTERM', () => bot.stop());

bot.start().catch((err) => {
    logger.error('Failed to start ZenBot:', err.message);
    process.exit(1);
});
