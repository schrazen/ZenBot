/**
 * Per-request trust state for agent tool execution.
 * Once a context reads untrusted content it is "tainted" for the rest of its
 * life, and tools that can change the machine, the bot, or Discord are refused.
 */

const UNTRUSTED_SOURCE_TOOLS = new Set([
    'read_discord_channel',
    'fetch_web_page',
    'web_search'
]);

const TAINT_BLOCKED_TOOLS = new Set([
    'run_command',
    'write_file',
    'edit_file',
    'propose_self_upgrade',
    'post_discord_message',
    'delete_discord_message',
    'edit_discord_message',
    'control_bot_lifecycle',
    'send_file_to_owner',
    // These persist past the request, so injected instructions could outlive it
    'schedule_automation',
    'delete_automation',
    'delete_reminder',
    'remember_fact',
    'save_preference',
    'update_project_task',
    'set_owner_availability',
    'set_persona_mode'
]);

// Refused after a local file read, so file contents cannot leave in a URL or query
const SENSITIVE_READ_BLOCKED_TOOLS = new Set([
    'fetch_web_page',
    'web_search'
]);

class TrustContext {
    // Private so that nothing outside this class can clear the taint.
    #tainted = false;
    #taintReasons = [];
    #sensitiveRead = false;

    constructor({
        principal = 'unknown',
        origin = 'unknown',
        isDM = false,
        isOwner = false,
        tainted = false,
        taintReason
    } = {}) {
        this.principal = principal;
        this.origin = origin;
        this.isDM = isDM === true;
        this.isOwner = isOwner === true;

        if (tainted) {
            this.taint(taintReason || `created tainted (origin: ${origin})`);
        }
    }

    get tainted() {
        return this.#tainted;
    }

    get taintReasons() {
        return [...this.#taintReasons];
    }

    taint(reason = 'unspecified untrusted content') {
        this.#tainted = true;
        this.#taintReasons.push(String(reason));
        return this;
    }

    get sensitiveRead() {
        return this.#sensitiveRead;
    }

    /** Call after any tool returns local file contents. One-way, like taint(). */
    markSensitiveRead() {
        this.#sensitiveRead = true;
        return this;
    }

    isUntrustedSourceTool(toolName) {
        return UNTRUSTED_SOURCE_TOOLS.has(toolName);
    }

    canUseTool(toolName) {
        if (typeof toolName !== 'string' || !toolName) {
            return { allowed: false, reason: 'Missing or invalid tool name.' };
        }

        if (this.#tainted && TAINT_BLOCKED_TOOLS.has(toolName)) {
            return {
                allowed: false,
                reason: `"${toolName}" is blocked because this request has handled untrusted content (${this.#taintReasons[0]}).`
            };
        }

        if (this.#sensitiveRead && SENSITIVE_READ_BLOCKED_TOOLS.has(toolName)) {
            return {
                allowed: false,
                reason: `"${toolName}" is blocked because this request has read local files.`
            };
        }

        return { allowed: true, reason: null };
    }
}

function createTrustContext(options = {}) {
    return new TrustContext(options);
}

module.exports = {
    TrustContext,
    createTrustContext,
    UNTRUSTED_SOURCE_TOOLS,
    TAINT_BLOCKED_TOOLS
};
