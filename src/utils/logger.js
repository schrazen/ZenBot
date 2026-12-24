const fs = require('fs');
const path = require('path');

/**
 * Simple, formatted console logger with timestamps, levels, and persistent log file teeing.
 */

const LOG_FILE_PATH = path.resolve(__dirname, '../../data/zenbot.log');
const MAX_LOG_BYTES = 1.5 * 1024 * 1024;
const KEEP_LOG_BYTES = 1024 * 1024;
const ANSI_REGEX = /\x1B\[[0-9;]*m/g;
let _writesSinceTrim = 0;

function formatTime() {
    return new Date().toLocaleTimeString('en-US', { hour12: false });
}

function formatDateTime() {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd} ${formatTime()}`;
}

function formatArg(arg) {
    if (arg instanceof Error) return arg.stack || arg.message;
    if (typeof arg === 'string') return arg;
    try { return JSON.stringify(arg); } catch (e) { return String(arg); }
}

function appendToLogFile(level, msg, args = []) {
    if (process.env.ZENBOT_NO_FILE_LOG === '1') return;
    try {
        const dir = path.dirname(LOG_FILE_PATH);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        const extra = args.length > 0 ? ' ' + args.map(formatArg).join(' ') : '';
        const source = String(process.env.ZENBOT_LOG_SOURCE || 'bot').trim().toLowerCase() || 'bot';
        const cleanMsg = String(msg).replace(ANSI_REGEX, '');
        const cleanExtra = extra.replace(ANSI_REGEX, '');
        const cleanLine = `[${formatDateTime()}] [${level}] [${source}] ${cleanMsg}${cleanExtra}\n`;
        fs.appendFileSync(LOG_FILE_PATH, cleanLine, 'utf8');

        _writesSinceTrim++;
        if (_writesSinceTrim >= 50) {
            _writesSinceTrim = 0;
            const stats = fs.statSync(LOG_FILE_PATH);
            if (stats.size > MAX_LOG_BYTES) {
                const buf = fs.readFileSync(LOG_FILE_PATH);
                const sliced = buf.subarray(Math.max(0, buf.length - KEEP_LOG_BYTES));
                const text = sliced.toString('utf8');
                const firstNewline = text.indexOf('\n');
                fs.writeFileSync(LOG_FILE_PATH, firstNewline !== -1 ? text.slice(firstNewline + 1) : text, 'utf8');
            }
        }
    } catch (e) {}
}

const colors = {
    reset: '\x1b[0m',
    dim: '\x1b[2m',
    bright: '\x1b[1m',
    blue: '\x1b[34m',
    cyan: '\x1b[36m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    red: '\x1b[31m',
    magenta: '\x1b[35m'
};

const logger = {
    info(msg, ...args) {
        console.log(`${colors.dim}[${formatTime()}]${colors.reset} ${colors.blue}[INFO]${colors.reset} ${msg}`, ...args);
        appendToLogFile('INFO', msg, args);
    },
    success(msg, ...args) {
        console.log(`${colors.dim}[${formatTime()}]${colors.reset} ${colors.green}[SUCCESS]${colors.reset} ${msg}`, ...args);
        appendToLogFile('SUCCESS', msg, args);
    },
    warn(msg, ...args) {
        console.warn(`${colors.dim}[${formatTime()}]${colors.reset} ${colors.yellow}[WARN]${colors.reset} ${msg}`, ...args);
        appendToLogFile('WARN', msg, args);
    },
    error(msg, ...args) {
        console.error(`${colors.dim}[${formatTime()}]${colors.reset} ${colors.red}[ERROR]${colors.reset} ${msg}`, ...args);
        appendToLogFile('ERROR', msg, args);
    },
    bot(msg, ...args) {
        console.log(`${colors.dim}[${formatTime()}]${colors.reset} ${colors.cyan}[ZENBOT]${colors.reset} ${msg}`, ...args);
        appendToLogFile('ZENBOT', msg, args);
    },
    debug(msg, ...args) {
        if (process.env.DEBUG === 'true') {
            console.log(`${colors.dim}[${formatTime()}]${colors.reset} ${colors.magenta}[DEBUG]${colors.reset} ${msg}`, ...args);
            appendToLogFile('DEBUG', msg, args);
        }
    }
};

module.exports = logger;
