const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../../utils/atomicWrite');
const { getSqliteMemoryEngine } = require('./sqliteEngine');
const logger = require('../../utils/logger');

class FactStore {
    constructor(filePath) {
        this.filePath = filePath;
        this.facts = this._load();
        this.sqlite = getSqliteMemoryEngine(this.filePath);
        this.sqlite.syncFactsFromJson(this.facts);
    }

    _load() {
        try {
            if (fs.existsSync(this.filePath)) {
                const data = fs.readFileSync(this.filePath, 'utf8');
                return JSON.parse(data);
            }
        } catch (e) {
            logger.warn(`Could not read facts from ${this.filePath}, starting fresh.`, e.message);
        }
        this._save([]);
        return [];
    }

    _save(data) {
        try {
            writeJsonAtomicSync(this.filePath, data);
        } catch (e) {
            logger.error(`Failed to save facts: ${e.message}`);
        }
    }

    inferCategory(text) {
        const lower = text.toLowerCase();
        if (/prefer|like|dislike|hate|favorite|favourite|style/.test(lower)) return 'Preference';
        if (/sleep|wake|routine|gym|workout|diet|habit|morning|night/.test(lower)) return 'Routine/Health';
        if (/project|code|work|github|portfolio|bug|build|deploy|stack/.test(lower)) return 'Work/Tech';
        if (/goal|plan|target|aim|dream|future/.test(lower)) return 'Goal';
        return 'General';
    }

    addFact(factText, category = null) {
        const cleanText = factText.trim();
        if (!cleanText) throw new Error('Fact content cannot be empty.');

        // Deduplicate normalized fact text
        const existing = this.facts.find(f => f.fact.toLowerCase() === cleanText.toLowerCase());
        if (existing) {
            if (category) existing.category = category;
            existing.updatedAt = new Date().toISOString();
            this.sqlite?.upsertFact(existing);
            this._save(this.facts);
            return existing;
        }

        const entry = {
            id: `fact_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
            category: category || this.inferCategory(cleanText),
            fact: cleanText,
            createdAt: new Date().toISOString()
        };

        this.facts.push(entry);
        this.sqlite?.upsertFact(entry);
        this._save(this.facts);
        logger.info(`Saved fact [${entry.category}]: ${entry.fact}`);
        return entry;
    }

    removeFact(queryOrId) {
        const lower = queryOrId.toLowerCase().trim();

        // Try exact ID match first
        let index = this.facts.findIndex(f => f.id === lower);
        if (index === -1) {
            // Find by substring match
            index = this.facts.findIndex(f => f.fact.toLowerCase().includes(lower));
        }

        if (index !== -1) {
            const removed = this.facts.splice(index, 1)[0];
            this.sqlite?.deleteFact(removed.id);
            this._save(this.facts);
            return removed;
        }

        return null;
    }

    listFacts(limit = 20) {
        return this.facts.slice(-limit);
    }

    search(query, topK = 5) {
        if (!query || !this.facts.length) return [];
        // The SQLite index can still hold facts since removed from the JSON file, which is the source of truth
        const liveIds = new Set(this.facts.map(f => f.id));
        const ftsMatches = (this.sqlite?.isReady() ? this.sqlite.searchFactsBM25(query, topK) : [])
            .filter(f => liveIds.has(f.id));
        const words = query.toLowerCase().split(/\s+/).filter(w => w.length > 2);

        if (!words.length && ftsMatches.length === 0) return this.facts.slice(-topK);

        const scored = this.facts.map(f => {
            const text = (f.category + ' ' + f.fact).toLowerCase();
            let score = 0;
            for (const word of words) {
                if (text.includes(word)) score += 2;
            }
            return { fact: f, score };
        }).filter(x => x.score > 0);

        scored.sort((a, b) => b.score - a.score);
        const merged = [...ftsMatches];
        const seen = new Set(merged.map(f => f.id));
        for (const item of scored) {
            if (!seen.has(item.fact.id)) {
                merged.push(item.fact);
                seen.add(item.fact.id);
            }
        }
        return merged.slice(0, topK);
    }

    toPromptContext(relevantQuery = '', { isDM = false } = {}) {
        if (!this.facts.length) return null;

        let matching = relevantQuery ? this.search(relevantQuery, 5) : [];

        // In private DMs, always keep core recent facts available even if keyword overlap is low
        if (isDM && matching.length < 3) {
            const seenIds = new Set(matching.map(f => f.id));
            const recent = [...this.facts].reverse();
            for (const f of recent) {
                if (!seenIds.has(f.id)) {
                    matching.push(f);
                    seenIds.add(f.id);
                }
                if (matching.length >= 5) break;
            }
        }

        if (matching.length === 0) return null;

        const bullets = matching.map(f => `- [${f.category}] ${f.fact}`).join('\n');
        return `Relevant Learned Facts:\n${bullets}`;
    }
}

module.exports = FactStore;
