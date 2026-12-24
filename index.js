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

// Handle graceful termination with lifecycle logging
let shutdownRequested = false;
const handleShutdownSignal = (signal) => {
    if (shutdownRequested) {
        logger.warn(`Lifecycle: received duplicate ${signal}; shutdown already in progress.`);
        return;
    }
    shutdownRequested = true;
    logger.bot(`Lifecycle: received ${signal}; stopping ZenBot gracefully...`);
    try {
        const result = bot.stop();
        if (result && typeof result.catch === 'function') {
            result.catch((err) => logger.error(`Lifecycle: error during ${signal} shutdown: ${err?.stack || err?.message || err}`));
        }
    } catch (err) {
        logger.error(`Lifecycle: error during ${signal} shutdown: ${err?.stack || err?.message || err}`);
    }
};

process.on('SIGINT', () => handleShutdownSignal('SIGINT'));
process.on('SIGTERM', () => handleShutdownSignal('SIGTERM'));

process.on('beforeExit', (code) => {
    logger.warn(`Lifecycle: beforeExit (code=${code}) — event loop drained.`);
});

process.on('exit', (code) => {
    logger.bot(`Lifecycle: exit (code=${code}).`);
});

bot.start().catch((err) => {
    logger.error('Failed to start ZenBot:', err.message);
    process.exit(1);
});
