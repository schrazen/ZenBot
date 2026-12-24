const GroqProvider = require('./groq');
const GeminiProvider = require('./gemini');
const HermesProvider = require('./hermes');
const CerebrasProvider = require('./cerebras');
const CloudflareProvider = require('./cloudflare');
const OpenRouterProvider = require('./openrouter');
const { filterProvidersForSensitivity } = require('../../core/modelPolicy');
const logger = require('../../utils/logger');

// Loop guards for one agent turn. Reads may repeat once the workspace has changed.
const REPEATABLE_TOOLS = new Set([
    'read_file', 'list_directory', 'search_files', 'find_files', 'search_memory', 'read_discord_channel',
    'web_search', 'fetch_web_page', 'list_reminders', 'list_automations', 'get_daily_brief', 'run_command'
]);
const TOOL_CALL_CAPS = { set_owner_availability: 2, set_persona_mode: 1, remember_fact: 3, save_preference: 2 };
const MAX_STALLED_STEPS = 3;

function parseToolArgs(rawArgs) {
    try {
        const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
        return args && typeof args === 'object' ? args : {};
    } catch (e) {
        return { unparsed: rawArgs };
    }
}

/** Identity of a call, ignoring key order and number-vs-string differences. */
function toolCallKey(name, args) {
    const pairs = Object.keys(args).sort()
        .map(k => [k, args[k] && typeof args[k] === 'object' ? JSON.stringify(args[k]) : String(args[k]).trim()]);
    return `${name}:${JSON.stringify(pairs)}`;
}

function isRepeatableCall(name, args) {
    return REPEATABLE_TOOLS.has(name) || /^(?:list|status)$/i.test(args.action || '');
}

/** Whether a successful call can make an earlier read stale. Chat-state tools and unlocks cannot. */
function refreshesReads(name, args) {
    return name === 'run_command' ||
        !(isRepeatableCall(name, args) || name in TOOL_CALL_CAPS || name === 'unlock_tools');
}

class LLMManager {
    constructor(config) {
        this.config = config;
        this.providers = new Map();

        // Initialize providers (cloud private backups before local Hermes; Gemini last)
        this.providers.set('groq', new GroqProvider(config.llm.groq));
        this.providers.set('cloudflare', new CloudflareProvider(config.llm.cloudflare || {}));
        this.providers.set('cerebras', new CerebrasProvider(config.llm.cerebras || {}));
        this.providers.set('openrouter', new OpenRouterProvider(config.llm.openrouter || {}));
        this.providers.set('hermes', new HermesProvider(config.llm.hermes || {}));
        this.providers.set('gemini', new GeminiProvider(config.llm.gemini));

        // Determine default provider
        let preferred = config.llm.defaultProvider;
        if (!this.providers.get(preferred)?.isConfigured()) {
            // Find first configured provider
            for (const [name, provider] of this.providers.entries()) {
                if (provider.isConfigured()) {
                    preferred = name;
                    break;
                }
            }
        }

        this.currentProviderName = preferred;
        this.providerCooldownUntil = new Map();
        this.groqRecentTokens = [];
        logger.info(`LLMManager initialized. Active provider: ${this.currentProviderName}`);
    }

    _isConnectionOrUnreachableError(err) {
        return /(?:cannot connect|econnrefused|fetch failed|enotfound|etimedout)/i.test(err?.message || '');
    }

    /**
     * Tracks rolling 60-second Groq token usage to avoid hitting 8,000 TPM limits.
     */
    _pruneGroqTokens(now = Date.now()) {
        const cutoff = now - 60 * 1000;
        this.groqRecentTokens = this.groqRecentTokens.filter(entry => entry.ts > cutoff);
    }

    _getRecentGroqTokens() {
        this._pruneGroqTokens();
        return this.groqRecentTokens.reduce((sum, entry) => sum + entry.tokens, 0);
    }

    _recordGroqTokens(tokens) {
        const count = Math.max(0, Number(tokens) || 0);
        if (count <= 0) return null;
        const now = Date.now();
        this._pruneGroqTokens(now);
        const entry = { ts: now, tokens: count };
        this.groqRecentTokens.push(entry);
        return entry;
    }

    /**
     * Rough token count estimator (chars / 3.8) including tool schemas.
     */
    estimateTokens(messages, options = {}) {
        let chars = 0;
        if (Array.isArray(messages)) {
            for (const m of messages) {
                if (typeof m.content === 'string') chars += m.content.length;
                if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
            }
        }
        if (options.tools) {
            chars += JSON.stringify(options.tools).length;
        }
        return Math.ceil(chars / 3.8);
    }

    /**
     * Resolves the optimal free specialist model for a specific agentic sub-job.
     * Prevents rate-limit saturation by distributing load across providers.
     */
    getSpecialist(taskType) {
        switch (taskType) {
            case 'planning':
            case 'orchestration':
                // High intelligence, complex step breakdown
                return {
                    provider: this.providers.get('groq'),
                    model: 'openai/gpt-oss-120b',
                    temperature: 0.3
                };

            case 'subtask':
            case 'evaluation':
            case 'grading':
                // Fast execution, high RPM & daily quota (14.4k RPD / fast fallback)
                return {
                    provider: this.providers.get('groq'),
                    model: 'openai/gpt-oss-20b',
                    temperature: 0.2
                };

            case 'web_research':
            case 'synthesis':
                // Massive token window (1M TPM)
                return {
                    provider: this.providers.get('gemini'),
                    model: 'gemini-3.5-flash-lite',
                    temperature: 0.5
                };

            case 'offline':
            case 'local':
                return {
                    provider: this.providers.get('hermes'),
                    model: 'hermes3:8b',
                    temperature: 0.7
                };

            default:
                return {
                    provider: this.getCurrentProvider(),
                    model: this.getCurrentProvider()?.model,
                    temperature: 0.7
                };
        }
    }

    getProvider(name) {
        return this.providers.get(name?.toLowerCase());
    }

    getCurrentProvider() {
        return this.providers.get(this.currentProviderName);
    }

    setProvider(name) {
        const target = name?.toLowerCase();
        if (!this.providers.has(target)) {
            throw new Error(`Unknown provider "${name}". Supported providers: ${Array.from(this.providers.keys()).join(', ')}`);
        }

        const provider = this.providers.get(target);
        if (!provider.isConfigured()) {
            throw new Error(`Provider "${name}" is not configured. Please add its API key to zen.env.`);
        }

        this.currentProviderName = target;
        logger.info(`Switched active provider to: ${this.currentProviderName}`);
        return this.currentProviderName;
    }

    setModel(modelName) {
        const provider = this.getCurrentProvider();
        if (!provider) throw new Error('No active provider.');
        provider.model = modelName.trim();
        logger.info(`Updated model for ${this.currentProviderName} to: ${provider.model}`);
        return provider.model;
    }

    getStatus() {
        const result = {
            activeProvider: this.currentProviderName,
            providers: {}
        };

        for (const [name, provider] of this.providers.entries()) {
            result.providers[name] = {
                configured: provider.isConfigured(),
                currentModel: provider.model,
                fallbackModel: provider.fallbackModel
            };
        }

        return result;
    }

    /**
     * Detects whether an LLM response was cut off mid-thought or hit token limits.
     * Checks both API finishReason ('length' / 'MAX_TOKENS') and syntactic cutoff patterns.
     */
    isResponseIncomplete(content, finishReason) {
        if (finishReason === 'length' || finishReason === 'MAX_TOKENS') {
            return true;
        }
        if (!content || !content.trim()) {
            return false;
        }

        const trimmed = content.trim();

        // 1. Unclosed markdown code fence (odd number of ```)
        const fenceCount = (trimmed.match(/```/g) || []).length;
        if (fenceCount % 2 !== 0) {
            return true;
        }

        // 2. Unclosed inline backtick on the final line
        const lines = trimmed.split('\n');
        const lastLine = lines[lines.length - 1] || '';
        const inlineBackticks = (lastLine.replace(/```/g, '').match(/`/g) || []).length;
        if (inlineBackticks % 2 !== 0) {
            return true;
        }

        // 3. Ends with dangling punctuation or an empty list item marker
        if (/[:,;\-—\(\[]$/.test(trimmed) || /(?:^|\n)\s*(?:\d+\.|[-*•])\s*$/.test(trimmed)) {
            return true;
        }

        // 4. Ends with a dangling preposition, auxiliary verb, article, conjunction, or pronoun
        if (/\b(?:is|are|was|were|will|would|can|could|should|shall|may|might|must|have|has|had|the|a|an|to|for|of|in|on|at|by|with|from|against|into|onto|upon|between|among|through|during|before|after|above|below|under|over|and|or|but|nor|so|yet|because|although|though|since|unless|until|while|where|whether|that|which|who|whom|whose|this|these|those|my|your|his|her|its|our|their)$/i.test(trimmed)) {
            return true;
        }

        return false;
    }

    /**
     * Transcribes an audio buffer via Groq Whisper when Groq is configured.
     */
    async transcribeAudio(audioBuffer, filename = 'voice.ogg', mimeType = 'audio/ogg') {
        const groq = this.providers.get('groq');
        if (!groq?.isConfigured()) {
            throw new Error('Groq API key is not configured in environment variables; audio transcription requires Groq Whisper.');
        }
        return await groq.transcribeAudio(audioBuffer, filename, mimeType);
    }

    /**
     * Executes a chat completion with sensitivity-aware routing, proactive token/cooldown
     * routing, and automatic failover restricted to privacy-eligible providers.
     */
    async chat(messages, options = {}) {
        const sensitivity = options.sensitivity || 'private';
        const eligible = filterProvidersForSensitivity(
            Array.from(this.providers.values()),
            sensitivity,
            this.config
        );

        if (eligible.length === 0) {
            throw new Error(
                `No privacy-eligible AI provider is configured for ${sensitivity} data. ` +
                'Refusing to send private data to unpaid Gemini; configure a private-capable provider ' +
                '(Groq, Cerebras, Cloudflare Workers AI, Hermes, OpenRouter) or enable paid Gemini billing.'
            );
        }

        const configuredEligible = eligible.filter(p => p.isConfigured());
        if (configuredEligible.length === 0) {
            const names = eligible.map(p => p.name).join(', ');
            throw new Error(
                `No configured privacy-eligible AI provider is available for ${sensitivity} data ` +
                `(eligible: ${names}). Refusing to send private data to unpaid Gemini.`
            );
        }

        // Pick the current provider when it is eligible and configured; otherwise first eligible configured provider.
        const current = this.providers.get(this.currentProviderName);
        const activeProvider = (
            current &&
            eligible.includes(current) &&
            current.isConfigured()
        ) ? current : configuredEligible[0];
        const activeName = activeProvider.name;
        const active = activeProvider;

        const geminiProvider = this.providers.get('gemini');
        const geminiEligible = eligible.some(p => p.name === 'gemini');
        const hasMultimodal = Array.isArray(messages) && messages.some(m => Array.isArray(m.attachments) && m.attachments.length > 0);

        // Multimodal inputs (images, PDFs) require Gemini inlineData support, but only when Gemini is privacy-eligible.
        if (hasMultimodal) {
            if (!geminiEligible) {
                throw new Error(
                    'Image/PDF attachments require Gemini, but Gemini is not eligible for private data without paid billing. ' +
                    'Enable paid Gemini billing (paidBilling=true) or mark the request as public sensitivity to keep private data ' +
                    'off Google\'s free tier. Audio voice notes should already be transcribed via Groq Whisper before reaching LLMManager.'
                );
            }
            if (!geminiProvider?.isConfigured()) {
                throw new Error('Gemini API key is not configured; image/PDF attachments require Gemini.');
            }
            return await geminiProvider.chat(messages, options);
        }

        // Smart pre-routing: If active is Groq and it's either in 429 cooldown OR request exceeds safe TPM headroom,
        // route directly to another ELIGIBLE healthy provider (never to privacy-ineligible Gemini).
        let estGroqTokens = 0;
        if (activeName === 'groq') {
            const now = Date.now();
            const cooldownUntil = this.providerCooldownUntil.get('groq') || 0;
            const groqInCooldown = now < cooldownUntil;
            estGroqTokens = this.estimateTokens(messages, options);
            const recentUsed = this._getRecentGroqTokens();
            if (groqInCooldown || estGroqTokens > 4500 || (recentUsed + estGroqTokens) > 6200) {
                const preRouteCandidates = [];
                if (geminiEligible && geminiProvider?.isConfigured() && now >= (this.providerCooldownUntil.get('gemini') || 0)) {
                    preRouteCandidates.push(geminiProvider);
                }
                for (const p of eligible) {
                    if (p.name === 'groq' || p.name === 'gemini' || !p.isConfigured()) continue;
                    if (now >= (this.providerCooldownUntil.get(p.name) || 0)) {
                        preRouteCandidates.push(p);
                    }
                }

                for (const preRouteProvider of preRouteCandidates) {
                    try {
                        logger.info(`Pre-routing Groq request to eligible provider ${preRouteProvider.name}...`);
                        return await preRouteProvider.chat(messages, options);
                    } catch (preRouteError) {
                        logger.warn(`Pre-routed provider ${preRouteProvider.name} failed: ${preRouteError.message}`);
                        if (preRouteProvider.name === 'hermes' || this._isConnectionOrUnreachableError(preRouteError)) {
                            this.providerCooldownUntil.set(preRouteProvider.name, Date.now() + 5 * 60 * 1000);
                        } else if (/(?:429|rate limit|tokens per minute|request too large)/i.test(preRouteError.message || '')) {
                            this.providerCooldownUntil.set(preRouteProvider.name, Date.now() + 35 * 1000);
                        }
                    }
                }

                if (preRouteCandidates.length > 0 && !groqInCooldown) {
                    logger.info('Pre-routing unavailable; falling back to primary provider groq...');
                }
            }
        }

        const groqEntry = activeName === 'groq' ? this._recordGroqTokens(estGroqTokens) : null;
        try {
            const res = await active.chat(messages, options);
            // Replace the estimate with real usage: an overestimate would pre-route later requests for no reason
            if (groqEntry && res?.usage?.total_tokens) groqEntry.tokens = res.usage.total_tokens;
            return res;
        } catch (primaryError) {
            logger.warn(`Primary provider (${activeName}) failed: ${primaryError.message}`);

            const isGroqRateLimited = activeName === 'groq' &&
                /(?:429|rate limit|tokens per minute|request too large)/i.test(primaryError.message || '');

            // Put Groq on a 35s cooldown whenever it hits 429 rate-limit / TPM saturation
            if (isGroqRateLimited) {
                this.providerCooldownUntil.set('groq', Date.now() + 35 * 1000);
                if (groqEntry) groqEntry.tokens = 0; // a rejected request spends no quota
            }

            // Failover ONLY to other eligible, configured, healthy providers
            const failoverCandidates = eligible.filter(p => {
                if (p.name === activeName || !p.isConfigured()) return false;
                const cooldown = this.providerCooldownUntil.get(p.name) || 0;
                return Date.now() >= cooldown;
            });

            if (failoverCandidates.length > 0) {
                logger.info(`Attempting automatic failover to eligible provider ${failoverCandidates[0].name}...`);
                const errors = [];
                for (const failoverProvider of failoverCandidates) {
                    const failoverName = failoverProvider.name;
                    try {
                        const result = await failoverProvider.chat(messages, options);
                        result.note = `(Failover from ${activeName} to ${failoverName})`;
                        return result;
                    } catch (failoverError) {
                        logger.error(`Failover to ${failoverName} also failed: ${failoverError.message}`);
                        if (failoverName === 'hermes' || this._isConnectionOrUnreachableError(failoverError)) {
                            this.providerCooldownUntil.set(failoverName, Date.now() + 5 * 60 * 1000);
                        } else if (/(?:429|rate limit|tokens per minute|request too large)/i.test(failoverError.message || '')) {
                            this.providerCooldownUntil.set(failoverName, Date.now() + 35 * 1000);
                        }
                        errors.push(`${failoverName}: ${failoverError.message}`);
                    }
                }
                if (isGroqRateLimited && sensitivity !== 'public') {
                    throw new Error(
                        'All private $0 AI providers are currently rate-limited; refusing to send private data to unpaid Gemini. ' +
                        'Try again in a few seconds or configure a free private backup (Cerebras / Cloudflare Workers AI).'
                    );
                }
                throw new Error(`All eligible providers failed. Primary (${activeName}): ${primaryError.message} | Failover: ${errors.join(' ; ')}`);
            }

            if (isGroqRateLimited && sensitivity !== 'public') {
                throw new Error(
                    'All private $0 AI providers are currently rate-limited; refusing to send private data to unpaid Gemini. ' +
                    'Try again in a few seconds or configure a free private backup (Cerebras / Cloudflare Workers AI).'
                );
            }

            throw primaryError;
        }
    }

    /**
     * Extracts textual tool call patterns like `[Called tool read_file({"filePath":"..."})]`
     * in case a model emits tool syntax in plain text instead of native tool_calls.
     */
    extractTextualToolCalls(content) {
        if (!content || typeof content !== 'string') return { toolCalls: null, cleanContent: content || '' };
        const regex = /\[Called tool\s+([a-zA-Z0-9_]+)\s*\(([\s\S]*?)\)\]/g;
        const found = [];
        let match;
        while ((match = regex.exec(content)) !== null) {
            const name = match[1].trim();
            const rawJson = match[2].trim();
            try {
                // Validate JSON arguments
                JSON.parse(rawJson);
                found.push({
                    id: `call_txt_${Date.now()}_${found.length}`,
                    type: 'function',
                    function: {
                        name,
                        arguments: rawJson
                    }
                });
            } catch (e) {}
        }

        const cleanContent = content.replace(regex, '').trim();
        return {
            toolCalls: found.length > 0 ? found : null,
            cleanContent
        };
    }

    /**
     * Detects when the LLM promises an immediate action ("Let me check index.js...",
     * "Let me patch that file now...") without actually calling the tool yet.
     */
    isDeferredActionPromise(content, executedTools = []) {
        if (!content || typeof content !== 'string') return false;
        const text = content.trim();
        if (text.length > 600) return false; // Detailed explanations are usually complete answers

        // If the agent already staged an upgrade or performed the final action, do not force-continue
        const terminalTools = new Set([
            'propose_self_upgrade',
            'write_file',
            'edit_file',
            'post_discord_message',
            'set_owner_availability',
            'control_bot_lifecycle',
            'schedule_automation',
            'delete_automation',
            'set_reminder',
            'delete_reminder'
        ]);
        if (executedTools.some(t => terminalTools.has(t.name) || (t.result && t.result.status === 'pending_owner_approval'))) {
            return false;
        }

        // Check for explicit "I'm about to do X right now / one sec / let me check" patterns
        const promisePatterns = [
            /\b(?:let me|i(?:'ll| will)\s+now|allow me to)\s+(?:check|read|inspect|search|look\s+at|patch|fix|edit|write|update|wire|add|implement|run|test|pull|fetch|verify|scan)\b/i,
            /\b(?:one\s+sec(?:ond)?|give\s+me\s+a\s+sec(?:ond)?|hold\s+on)[,.\s—-]+(?:i(?:'ll| will)|let\s+me)\s+(?:check|read|inspect|search|patch|fix|pull|fetch|run)\b/i,
            /\blet\s+me\s+(?:run\s+the\s+fix|patch\s+the|double[- ]check\s+the|search\s+for)\b/i
        ];

        return promisePatterns.some(pat => pat.test(text));
    }

    /**
     * Executes an agentic loop with tool/function calling support.
     * Iterates until the model generates a final response or maxSteps is reached.
     */
    async chatWithAgent(messages, { tools = null, geminiTools = null, executeTool = null, maxSteps = 10, onProgress = null, ...options } = {}) {
        if (!tools || !executeTool) {
            return await this.chat(messages, options);
        }

        const workingMessages = [...messages];
        const executedTools = [];
        let activeGroqTools = tools;
        let activeGeminiTools = geminiTools;
        let currentStep = 0;
        let promiseContinuations = 0;
        const maxPromiseContinuations = 2;
        let lastResponse = null;
        const completedCalls = new Map(); // key -> whether it may repeat after a state change
        const failedCalls = new Map(); // key -> failure count
        const callCounts = {};
        let stalledSteps = 0; // consecutive steps without progress
        let refusedSteps = 0; // total steps that only hit guards or policy blocks, even with reads in between

        while (currentStep < maxSteps && stalledSteps < MAX_STALLED_STEPS && refusedSteps < MAX_STALLED_STEPS) {
            currentStep++;

            const currentOptions = {
                ...options,
                sensitivity: options.sensitivity,
                tools: activeGroqTools,
                geminiTools: activeGeminiTools
            };

            const response = await this.chat(workingMessages, currentOptions);

            // Check if the model emitted a textual `[Called tool ...]` instead of native toolCalls
            if ((!response.toolCalls || response.toolCalls.length === 0) && response.content) {
                const extracted = this.extractTextualToolCalls(response.content);
                if (extracted.toolCalls) {
                    response.toolCalls = extracted.toolCalls;
                    response.content = extracted.cleanContent;
                }
            }

            lastResponse = response;

            if (!response.toolCalls || response.toolCalls.length === 0) {
                // Check if the model made an unfulfilled deferred action promise ("Let me check index.js now...")
                if (
                    promiseContinuations < maxPromiseContinuations &&
                    currentStep < maxSteps &&
                    this.isDeferredActionPromise(response.content, executedTools)
                ) {
                    promiseContinuations++;
                    logger.info(`[Agent Auto-Step] Model promised action without calling a tool ("${response.content.slice(0, 80)}"). Continuing autonomously...`);

                    if (typeof onProgress === 'function') {
                        try {
                            await onProgress({
                                step: currentStep,
                                maxSteps,
                                phase: 'continuing',
                                statusText: response.content.slice(0, 120),
                                executedTools
                            });
                        } catch (e) {}
                    }

                    workingMessages.push({
                        role: 'assistant',
                        content: response.content
                    });
                    workingMessages.push({
                        role: 'user',
                        content: '[SYSTEM AUTONOMOUS CONTINUATION]: You just stated you would check, search, read, or fix something, but you did not call any tool. Do NOT wait for the user to reply "continue" or "okay"—invoke the appropriate tool right now and complete the task.'
                    });
                    continue;
                }

                // Clean any stray `[Called tool ...]` syntax before returning final answer
                const finalClean = this.extractTextualToolCalls(response.content || '').cleanContent;
                return {
                    ...response,
                    content: finalClean || response.content || '',
                    executedTools
                };
            }

            // Record assistant tool calls in working messages
            workingMessages.push({
                role: 'assistant',
                content: response.content || '',
                tool_calls: response.toolCalls
            });

            // Execute each requested tool call
            let progressed = false;
            let refused = false;
            for (const call of response.toolCalls) {
                const name = call.function?.name;
                const rawArgs = call.function?.arguments;
                const argPreview = typeof rawArgs === 'string' ? rawArgs.slice(0, 100) : (JSON.stringify(rawArgs) || '').slice(0, 100);
                logger.info(`[Agent Tool Call ${currentStep}] -> ${name}(${argPreview})`);

                const parsedArgs = parseToolArgs(rawArgs);
                const callKey = toolCallKey(name, parsedArgs);
                // The system prompt names every tool, so models call ones they were not offered
                const offered = new Set((Array.isArray(activeGroqTools) ? activeGroqTools : []).map(t => t.function?.name));
                let skipReason = null;
                if (!offered.has(name)) {
                    skipReason = `${name} is not offered for this request.` +
                        (offered.has('unlock_tools') ? ' Only if Lance explicitly asked for it, call unlock_tools first.' : '') +
                        ' Otherwise answer Lance now.';
                } else if (completedCalls.has(callKey)) {
                    skipReason = 'This exact call already succeeded in this turn. Use its earlier result; do not repeat it.';
                } else if (failedCalls.get(callKey) >= 2) {
                    skipReason = 'This exact call already failed twice in this turn. Try something different or answer Lance now.';
                } else if (callCounts[name] >= TOOL_CALL_CAPS[name]) {
                    skipReason = `Per-turn limit for ${name} reached. Answer Lance now and mention anything left undone.`;
                }
                if (skipReason) {
                    refused = true;
                    logger.warn(`[Agent Loop Guard] Skipped ${name}: ${skipReason}`);
                    workingMessages.push({
                        role: 'tool',
                        tool_call_id: call.id,
                        name,
                        content: JSON.stringify({ error: skipReason })
                    });
                    continue;
                }

                if (typeof onProgress === 'function') {
                    try {
                        await onProgress({
                            step: currentStep,
                            maxSteps,
                            phase: 'tool_start',
                            toolName: name,
                            toolArgs: rawArgs,
                            executedTools
                        });
                    } catch (e) {}
                }

                let result;
                try {
                    result = await executeTool(name, rawArgs);
                } catch (err) {
                    result = { error: err.message };
                }

                // A command that ran but exited non-zero (failing tests, no matches) still told the model something
                if (!result?.error || typeof result.exitCode === 'number') {
                    progressed = true;
                    callCounts[name] = (callCounts[name] || 0) + 1;
                    if (refreshesReads(name, parsedArgs)) {
                        for (const [key, repeatable] of completedCalls) {
                            if (repeatable) completedCalls.delete(key);
                        }
                        failedCalls.clear();
                    }
                    completedCalls.set(callKey, isRepeatableCall(name, parsedArgs));
                } else {
                    failedCalls.set(callKey, (failedCalls.get(callKey) || 0) + 1);
                    if (/^Security Policy Block/.test(result.error)) refused = true;
                }

                // Dynamically expand active tool schemas when unlock_tools succeeds
                if (name === 'unlock_tools' && result?.success && Array.isArray(result.unlockedTools)) {
                    try {
                        const { getGroqTools, getGeminiTools } = require('./toolDefinitions');
                        const currentNames = new Set(
                            (Array.isArray(activeGroqTools) ? activeGroqTools : [])
                                .map(t => t.function?.name)
                                .filter(Boolean)
                        );
                        result.unlockedTools.forEach(n => currentNames.add(n));
                        activeGroqTools = getGroqTools(currentNames);
                        activeGeminiTools = getGeminiTools(currentNames);
                    } catch (e) {}
                }

                executedTools.push({
                    step: currentStep,
                    name,
                    args: rawArgs,
                    result
                });

                if (typeof onProgress === 'function') {
                    try {
                        await onProgress({
                            step: currentStep,
                            maxSteps,
                            phase: 'tool_done',
                            toolName: name,
                            toolArgs: rawArgs,
                            toolResult: result,
                            executedTools
                        });
                    } catch (e) {}
                }

                let serializedResult = typeof result === 'string' ? result : JSON.stringify(result);
                if (serializedResult.length > 6000) {
                    serializedResult = serializedResult.slice(0, 6000) + '\n...[truncated for context budget]';
                }

                workingMessages.push({
                    role: 'tool',
                    tool_call_id: call.id,
                    name,
                    content: serializedResult
                });
            }
            stalledSteps = progressed ? 0 : stalledSteps + 1;
            if (refused && !progressed) refusedSteps++;
        }

        // Out of steps or making no progress: make one final call without tools and instruct model to summarize results
        try {
            workingMessages.push({
                role: 'system',
                content: '[SYSTEM]: Tool execution budget reached. Summarize what you found and accomplished clearly in plain text. NEVER output "[Called tool ...]" syntax.'
            });
            const finalSummary = await this.chat(workingMessages, {
                ...options,
                sensitivity: options.sensitivity,
                tools: undefined,
                geminiTools: undefined
            });
            const cleanSummary = this.extractTextualToolCalls(finalSummary.content || '').cleanContent;
            return {
                ...finalSummary,
                content: cleanSummary || finalSummary.content || this._buildFallbackToolSummary(executedTools),
                executedTools
            };
        } catch (e) {
            const fallbackText = (lastResponse?.content && lastResponse.content.trim())
                ? lastResponse.content.trim()
                : this._buildFallbackToolSummary(executedTools);
            return {
                ...lastResponse,
                content: fallbackText,
                executedTools
            };
        }
    }

    /**
     * Produces a safe non-empty summary from executed tool outputs if final LLM synthesis hits a rate limit.
     */
    _buildFallbackToolSummary(executedTools = []) {
        if (!Array.isArray(executedTools) || executedTools.length === 0) {
            return 'Completed processing, though the final response hit an API rate limit. Please try again in a moment.';
        }
        const lastWithResult = [...executedTools].reverse().find(t => t.result && !t.result.error);
        if (lastWithResult?.result) {
            const r = lastWithResult.result;
            if (typeof r.content === 'string' && r.content.trim()) {
                return `Here is the extracted output from \`${lastWithResult.name}\`:\n\n${r.content.slice(0, 1500)}`;
            }
            if (typeof r.stdout === 'string' && r.stdout.trim()) {
                return `Here is the command output:\n\n${r.stdout.slice(0, 1500)}`;
            }
            return `Completed \`${lastWithResult.name}\` (${JSON.stringify(r).slice(0, 500)}).`;
        }
        const lastErr = executedTools[executedTools.length - 1]?.result?.error;
        return lastErr
            ? `Unable to finish because tool execution encountered an error: ${lastErr}`
            : 'Reached the tool execution limit before completing a summary.';
    }
}

module.exports = LLMManager;
