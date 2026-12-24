/**
 * Decides which LLM providers may receive a request, based on how sensitive it is.
 * Anything not explicitly 'public' is treated as 'private'.
 */

// Loaded lazily so callers that pass their own config never touch env files.
function loadDefaultConfig() {
    return require('../config');
}

function isGeminiPaid(config) {
    return Boolean((config || loadDefaultConfig())?.llm?.gemini?.paidBilling);
}

const PROVIDER_PRIVACY = Object.freeze({
    groq: Object.freeze({ allowPrivate: true }),
    cerebras: Object.freeze({ allowPrivate: true }),
    cloudflare: Object.freeze({ allowPrivate: true }),
    hermes: Object.freeze({ allowPrivate: true }),
    // The OpenRouter provider must send { zdr: true, data_collection: 'deny' }.
    openrouter: Object.freeze({ allowPrivate: true }),
    // Unpaid Gemini is public-only.
    gemini: Object.freeze({
        get allowPrivate() {
            return isGeminiPaid();
        }
    })
});

function inferSensitivity({ isDM, isOwner, explicitSensitivity, containsPrivateContext } = {}) {
    // Private context wins over an explicit 'public' label.
    if (containsPrivateContext) return 'private';
    if (explicitSensitivity) {
        return explicitSensitivity === 'public' ? 'public' : 'private';
    }
    // Only a known non-owner outside DMs (guild banter) is public by default.
    if (isDM === false && isOwner === false) return 'public';
    return 'private';
}

function isProviderAllowedForSensitivity(providerName, sensitivity = 'private', config) {
    if (sensitivity === 'public') return true;

    const name = String(providerName || '').toLowerCase();
    if (!Object.hasOwn(PROVIDER_PRIVACY, name)) return false;
    if (name === 'gemini') return isGeminiPaid(config);
    return PROVIDER_PRIVACY[name].allowPrivate;
}

/**
 * Accepts provider names or provider objects with a `name`, and keeps their order.
 */
function filterProvidersForSensitivity(providers, sensitivity = 'private', config) {
    return Array.from(providers || []).filter(provider => {
        const name = typeof provider === 'string' ? provider : provider?.name;
        return isProviderAllowedForSensitivity(name, sensitivity, config);
    });
}

module.exports = {
    PROVIDER_PRIVACY,
    inferSensitivity,
    isProviderAllowedForSensitivity,
    filterProvidersForSensitivity
};
