const { readSseJsonStream } = require('../../utils/sseStream');
const logger = require('../../utils/logger');

const DEFAULT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const DEFAULT_FALLBACK_MODEL = '@cf/meta/llama-3.1-8b-instruct';

function normalizeContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map(part => (typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : '')))
            .join('');
    }
    return '';
}

class CloudflareProvider {
    constructor(config = {}) {
        this.accountId = config.accountId || process.env.CLOUDFLARE_ACCOUNT_ID;
        this.apiToken = config.apiToken || config.apiKey || config.token || process.env.CLOUDFLARE_API_TOKEN;
        this.apiKey = this.apiToken;
        this.model = config.model || process.env.CLOUDFLARE_MODEL || DEFAULT_MODEL;
        this.fallbackModel = config.fallbackModel || DEFAULT_FALLBACK_MODEL;
        this.maxTokens = config.maxTokens || 1500;
        this.temperature = config.temperature ?? 0.7;
        this.name = 'cloudflare';
    }

    isConfigured() {
        return Boolean(
            this.accountId && String(this.accountId).trim().length > 0 &&
            this.apiToken && String(this.apiToken).trim().length > 10
        );
    }

    async chat(messages, options = {}) {
        if (!this.isConfigured()) {
            throw new Error('Cloudflare Workers AI credentials are not configured in environment variables.');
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

        const endpoint = `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/ai/v1/chat/completions`;
        const startTime = Date.now();

        try {
            const res = await fetch(endpoint, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${this.apiToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(25000)
            });

            if (!res.ok) {
                let data = {};
                try { data = await res.json(); } catch (e) {}
                const errMessage = data?.error?.message || data?.errors?.[0]?.message || `HTTP ${res.status}: ${res.statusText}`;

                const shouldRetryFallback = (
                    modelToUse !== this.fallbackModel &&
                    this.fallbackModel &&
                    (res.status === 404 || res.status === 503)
                );

                if (shouldRetryFallback) {
                    logger.warn(`Cloudflare model ${modelToUse} failed (${res.status}). Retrying with fallback ${this.fallbackModel}...`);
                    return await this.chat(messages, { ...options, model: this.fallbackModel });
                }

                throw new Error(`Cloudflare API error: ${errMessage}`);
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
                    throw new Error('Cloudflare returned empty response content.');
                }

                const latencyMs = Date.now() - startTime;
                this.lastUsage = usage;
                this.lastRateLimits = rateLimits;
                return {
                    content: reply.trim(),
                    toolCalls: null,
                    finishReason: finishReason === 'length' ? 'length' : 'stop',
                    rawMessage: { role: 'assistant', content: reply.trim() },
                    provider: 'cloudflare',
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
                throw new Error('Cloudflare returned empty response content.');
            }

            const latencyMs = Date.now() - startTime;
            this.lastUsage = data.usage || null;
            this.lastRateLimits = rateLimits;

            return {
                content: reply.trim(),
                toolCalls,
                finishReason: finishReason === 'length' ? 'length' : 'stop',
                rawMessage: rawMsg,
                provider: 'cloudflare',
                model: modelToUse,
                latencyMs,
                usage: data.usage || null,
                rateLimits
            };
        } catch (error) {
            logger.error(`Cloudflare completion error: ${error.message}`);
            throw error;
        }
    }
}

module.exports = CloudflareProvider;
