const { readSseJsonStream } = require('../../utils/sseStream');
const logger = require('../../utils/logger');

const DEFAULT_MODEL = 'openrouter/free';
const DEFAULT_FALLBACK_MODEL = 'nvidia/nemotron-3.5-lightning:free';
const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

// Mandatory privacy routing: every OpenRouter request must enforce Zero Data Retention
// and deny data collection. Never allow callers to override this block.
const PRIVACY_PROVIDER_CONFIG = Object.freeze({
    zdr: true,
    data_collection: 'deny'
});

function normalizeContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map(part => (typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : '')))
            .join('');
    }
    return '';
}

class OpenRouterProvider {
    constructor(config = {}) {
        this.apiKey = config.apiKey || process.env.OPENROUTER_API_KEY;
        this.model = config.model || process.env.OPENROUTER_MODEL || DEFAULT_MODEL;
        this.fallbackModel = config.fallbackModel || DEFAULT_FALLBACK_MODEL;
        this.maxTokens = config.maxTokens || 1500;
        this.temperature = config.temperature ?? 0.7;
        this.name = 'openrouter';
    }

    isConfigured() {
        return Boolean(this.apiKey && this.apiKey.trim().length > 10);
    }

    async chat(messages, options = {}) {
        if (!this.isConfigured()) {
            throw new Error('OpenRouter API key is not configured in environment variables.');
        }

        const modelToUse = options.model || this.model;
        const maxTokensToUse = options.maxTokens || this.maxTokens;

        const payload = {
            model: modelToUse,
            messages,
            max_tokens: maxTokensToUse,
            temperature: options.temperature ?? this.temperature
        };

        const useStream = Boolean(typeof options.onDelta === 'function' && (!options.tools || options.tools.length === 0));
        if (options.tools && Array.isArray(options.tools)) {
            payload.tools = options.tools;
            payload.tool_choice = options.tool_choice || 'auto';
        } else if (useStream) {
            payload.stream = true;
            payload.stream_options = { include_usage: true };
        }

        // Always include on every request, including streaming and fallback retries.
        payload.provider = {
            zdr: PRIVACY_PROVIDER_CONFIG.zdr,
            data_collection: PRIVACY_PROVIDER_CONFIG.data_collection
        };

        const startTime = Date.now();

        try {
            const res = await fetch(ENDPOINT, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${this.apiKey}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(25000)
            });

            if (!res.ok) {
                let data = {};
                try { data = await res.json(); } catch (e) {}
                const errMessage = data?.error?.message || `HTTP ${res.status}: ${res.statusText}`;

                const shouldRetryFallback = (
                    modelToUse !== this.fallbackModel &&
                    this.fallbackModel &&
                    (res.status === 404 || res.status === 503)
                );

                if (shouldRetryFallback) {
                    logger.warn(`OpenRouter model ${modelToUse} failed (${res.status}). Retrying with fallback ${this.fallbackModel}...`);
                    return await this.chat(messages, { ...options, model: this.fallbackModel });
                }

                throw new Error(`OpenRouter API error: ${errMessage}`);
            }

            const rateLimits = {
                limitRequests: res.headers.get('x-ratelimit-limit-requests'),
                remainingRequests: res.headers.get('x-ratelimit-remaining-requests'),
                limitTokens: res.headers.get('x-ratelimit-limit-tokens'),
                remainingTokens: res.headers.get('x-ratelimit-remaining-tokens'),
                resetTokens: res.headers.get('x-ratelimit-reset-tokens')
            };

            if (useStream) {
                let reply = '';
                let finishReason = 'stop';
                let usage = null;
                await readSseJsonStream(res, async (chunk) => {
                    const ch = chunk.choices?.[0];
                    const deltaText = ch?.delta?.content || '';
                    if (deltaText) {
                        reply += deltaText;
                        try { await options.onDelta(reply); } catch (e) {}
                    }
                    if (ch?.finish_reason) finishReason = ch.finish_reason;
                    if (chunk.usage) usage = chunk.usage;
                });

                if (!reply.trim()) {
                    throw new Error('OpenRouter returned empty response content.');
                }

                const latencyMs = Date.now() - startTime;
                this.lastUsage = usage;
                this.lastRateLimits = rateLimits;
                return {
                    content: reply.trim(),
                    toolCalls: null,
                    finishReason: finishReason === 'length' ? 'length' : 'stop',
                    rawMessage: { role: 'assistant', content: reply.trim() },
                    provider: 'openrouter',
                    model: modelToUse,
                    latencyMs,
                    usage,
                    rateLimits
                };
            }

            const data = await res.json();
            const choice = data.choices?.[0];
            const rawMsg = choice?.message || {};
            const finishReason = choice?.finish_reason || 'stop';
            const reply = normalizeContent(rawMsg.content);
            const toolCalls = Array.isArray(rawMsg.tool_calls) && rawMsg.tool_calls.length > 0
                ? rawMsg.tool_calls
                : null;

            if (!reply && !toolCalls) {
                throw new Error('OpenRouter returned empty response content.');
            }

            const latencyMs = Date.now() - startTime;
            this.lastUsage = data.usage || null;
            this.lastRateLimits = rateLimits;

            return {
                content: reply.trim(),
                toolCalls,
                finishReason: finishReason === 'length' ? 'length' : 'stop',
                rawMessage: rawMsg,
                provider: 'openrouter',
                model: modelToUse,
                latencyMs,
                usage: data.usage || null,
                rateLimits
            };
        } catch (error) {
            logger.error(`OpenRouter completion error: ${error.message}`);
            throw error;
        }
    }
}

module.exports = OpenRouterProvider;
