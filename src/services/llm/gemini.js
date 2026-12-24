const { randomUUID } = require('crypto');
const { readSseJsonStream } = require('../../utils/sseStream');
const logger = require('../../utils/logger');

class GeminiProvider {
    constructor(config) {
        this.apiKey = config.apiKey;
        this.model = config.model || 'gemini-3.5-flash-lite';
        this.fallbackModel = config.fallbackModel || 'gemini-3.8-flash';
        this.maxTokens = config.maxTokens || 1500;
        this.temperature = config.temperature ?? 0.7;
        this.name = 'gemini';
        // Gemini's own call id and thought signature, keyed by our tool call id.
        // Kept here so these fields never reach other providers on failover.
        this.functionCallMeta = new Map();
    }

    _parseToolArgs(raw) {
        let args = raw;
        if (typeof raw === 'string') {
            try { args = JSON.parse(raw); } catch (e) { return {}; }
        }
        return args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    }

    _parseToolResult(content) {
        if (typeof content !== 'string') return content ?? '';
        try { return JSON.parse(content); } catch (e) { return content; }
    }

    _formatFunctionCalls(toolCalls) {
        const metas = toolCalls.map(tc => this.functionCallMeta.get(tc.id));
        const hasSignature = metas.some(meta => meta?.thoughtSignature);

        return toolCalls.map((tc, i) => {
            const functionCall = {
                name: tc.function?.name || 'tool',
                args: this._parseToolArgs(tc.function?.arguments)
            };
            if (metas[i]?.id) functionCall.id = metas[i].id;

            const part = { functionCall };
            if (metas[i]?.thoughtSignature) {
                part.thoughtSignature = metas[i].thoughtSignature;
            } else if (i === 0 && !hasSignature) {
                // Calls made by another provider have no signature; Gemini 3 rejects
                // the request unless this documented placeholder is sent instead.
                part.thoughtSignature = 'skip_thought_signature_validator';
            }
            return part;
        });
    }

    isConfigured() {
        return Boolean(this.apiKey && this.apiKey.trim().length > 10);
    }

    /**
     * Converts standard {role, content} array into Gemini API schema.
     */
    _formatMessages(messages) {
        const systemParts = [];
        const contents = [];
        // All results of one model turn must share a single user turn.
        let responseTurn = null;

        for (const msg of messages) {
            if (msg.role === 'system') {
                if (msg.content) systemParts.push({ text: msg.content });
            } else if (msg.role === 'tool') {
                const functionResponse = {
                    name: msg.name || 'tool',
                    response: { result: this._parseToolResult(msg.content) }
                };
                const id = this.functionCallMeta.get(msg.tool_call_id)?.id;
                if (id) functionResponse.id = id;

                if (!responseTurn) {
                    responseTurn = { role: 'user', parts: [] };
                    contents.push(responseTurn);
                }
                responseTurn.parts.push({ functionResponse });
            } else {
                responseTurn = null;
                const text = msg.content || '';
                const toolCalls = msg.role === 'assistant' && Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
                const parts = [];
                if (Array.isArray(msg.attachments)) {
                    for (const att of msg.attachments) {
                        if (att?.mimeType && att?.data) {
                            parts.push({
                                inlineData: {
                                    mimeType: att.mimeType,
                                    data: att.data
                                }
                            });
                        }
                    }
                }
                if (text.trim()) {
                    parts.push({ text });
                } else if (parts.length > 0) {
                    parts.push({ text: 'Analyze the attached file(s).' });
                }
                parts.push(...this._formatFunctionCalls(toolCalls));
                if (parts.length > 0) {
                    contents.push({
                        role: msg.role === 'assistant' ? 'model' : 'user',
                        parts
                    });
                }
            }
        }

        // Context-appropriate Discord formatting reinforcement for Gemini
        systemParts.push({
            text: (
                `[DISCORD OUTPUT FORMATTING]\n` +
                `- Never use Markdown tables (| Col | Col |) as Discord does not render them; use clean bullet lists instead.\n` +
                `- When the user asks to list files, show directory contents, or extract document/resume details, provide a complete, well-structured bulleted breakdown.\n` +
                `- For casual group-chat banter, keep replies concise (1 to 3 sentences).`
            )
        });

        const systemInstruction = systemParts.length > 0 ? { parts: systemParts } : null;

        // If no user messages were present, ensure at least one
        if (contents.length === 0) {
            contents.push({
                role: 'user',
                parts: [{ text: 'Hello' }]
            });
        }

        return { systemInstruction, contents };
    }

    async chat(messages, options = {}) {
        if (!this.isConfigured()) {
            throw new Error('Gemini API key is not configured in environment variables.');
        }

        const modelToUse = options.model || this.model;
        const maxTokensToUse = options.maxTokens || this.maxTokens;
        const { systemInstruction, contents } = this._formatMessages(messages);

        const payload = {
            contents,
            generationConfig: {
                temperature: options.temperature ?? this.temperature,
                maxOutputTokens: maxTokensToUse
            }
        };

        if (systemInstruction) {
            payload.systemInstruction = systemInstruction;
        }

        if (options.geminiTools && Array.isArray(options.geminiTools)) {
            payload.tools = options.geminiTools;
        }

        const useStream = Boolean(typeof options.onDelta === 'function' && (!options.geminiTools || options.geminiTools.length === 0));
        const startTime = Date.now();
        const url = useStream
            ? `https://generativelanguage.googleapis.com/v1beta/models/${modelToUse}:streamGenerateContent?alt=sse&key=${this.apiKey}`
            : `https://generativelanguage.googleapis.com/v1beta/models/${modelToUse}:generateContent?key=${this.apiKey}`;

        try {
            const res = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload)
            });

            if (!res.ok) {
                let data = {};
                try { data = await res.json(); } catch (e) {}
                // If the primary model failed (e.g. 404 on newer preview or rate limit), try fallback
                if (modelToUse !== this.fallbackModel && (res.status === 404 || res.status === 429 || res.status === 400)) {
                    logger.warn(`Gemini model ${modelToUse} failed (${res.status}). Retrying with fallback ${this.fallbackModel}...`);
                    return await this.chat(messages, { ...options, model: this.fallbackModel });
                }

                // If fallback also hit 429, pause 2s once and retry primary model
                if (res.status === 429 && !options._retried429) {
                    logger.warn(`Gemini fallback ${modelToUse} hit 429. Waiting 2s before single retry...`);
                    await new Promise(r => setTimeout(r, 2000));
                    return await this.chat(messages, { ...options, model: this.model, _retried429: true });
                }

                const errMessage = data?.error?.message || `HTTP ${res.status}: ${res.statusText}`;
                throw new Error(`Gemini API error: ${errMessage}`);
            }

            if (useStream) {
                let textPart = '';
                let rawFinish = 'STOP';
                let usage = null;
                await readSseJsonStream(res, async (chunk) => {
                    const candidate = chunk.candidates?.[0];
                    const parts = candidate?.content?.parts || [];
                    for (const part of parts) {
                        if (part.text) {
                            textPart += part.text;
                            try { await options.onDelta(textPart); } catch (e) {}
                        }
                    }
                    if (candidate?.finishReason) rawFinish = candidate.finishReason;
                    if (chunk.usageMetadata) usage = chunk.usageMetadata;
                });

                if (!textPart.trim()) {
                    throw new Error('Gemini returned an empty response.');
                }

                const latencyMs = Date.now() - startTime;
                this.lastUsage = usage;
                return {
                    content: textPart.trim(),
                    toolCalls: null,
                    finishReason: (rawFinish === 'MAX_TOKENS' || rawFinish === 'length') ? 'length' : 'stop',
                    provider: 'gemini',
                    model: modelToUse,
                    latencyMs,
                    usage
                };
            }

            const data = await res.json();
            const candidate = data.candidates?.[0];
            const parts = candidate?.content?.parts || [];
            let textPart = '';
            const toolCalls = [];

            for (const part of parts) {
                if (part.text) {
                    textPart += part.text;
                }
                if (part.functionCall) {
                    const callId = part.functionCall.id || `call_${randomUUID()}`;
                    this.functionCallMeta.set(callId, {
                        id: part.functionCall.id,
                        thoughtSignature: part.thoughtSignature
                    });
                    // Bounded: drop the oldest entry once the cache is full.
                    if (this.functionCallMeta.size > 500) {
                        this.functionCallMeta.delete(this.functionCallMeta.keys().next().value);
                    }
                    toolCalls.push({
                        id: callId,
                        type: 'function',
                        function: {
                            name: part.functionCall.name,
                            arguments: JSON.stringify(part.functionCall.args || {})
                        }
                    });
                }
            }

            if (!textPart && toolCalls.length === 0) {
                if (candidate?.finishReason === 'SAFETY') {
                    throw new Error('Gemini response was blocked due to safety settings.');
                }
                throw new Error('Gemini returned an empty response.');
            }

            const rawFinish = candidate?.finishReason || 'STOP';
            const latencyMs = Date.now() - startTime;
            this.lastUsage = data.usageMetadata || null;

            return {
                content: textPart.trim(),
                toolCalls: toolCalls.length > 0 ? toolCalls : null,
                finishReason: (rawFinish === 'MAX_TOKENS' || rawFinish === 'length') ? 'length' : 'stop',
                provider: 'gemini',
                model: modelToUse,
                latencyMs,
                usage: data.usageMetadata || null
            };
        } catch (error) {
            logger.error(`Gemini completion error: ${error.message}`);
            throw error;
        }
    }
}

module.exports = GeminiProvider;
