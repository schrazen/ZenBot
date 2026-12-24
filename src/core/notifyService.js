const logger = require('../utils/logger');

class NotifyService {
    constructor({ config, client, dailyStore } = {}) {
        this.config = config || {};
        this.client = client || null;
        this.dailyStore = dailyStore || null;
    }

    _isSuppressedForRuntime(priority) {
        const runtime = this.config?.runtime || {};
        if (priority === 'critical') return null;
        if (runtime.standbyMode) return 'standby';
        if (runtime.maintenanceMode) return 'maintenance';
        return null;
    }

    _getOwnerId() {
        return this.config?.security?.ownerId || this.config?.discord?.allowedUserIds?.[0] || null;
    }

    async notifyOwner({
        dedupeKey,
        category,
        targetId = null,
        content,
        embeds,
        components,
        priority = 'normal',
        nowMs = Date.now()
    } = {}) {
        const suppressedReason = this._isSuppressedForRuntime(priority);
        if (suppressedReason) {
            return { sent: false, reason: suppressedReason };
        }

        const ownerId = this._getOwnerId();
        if (!ownerId) {
            return { sent: false, reason: 'no_owner' };
        }

        const delivery = this.dailyStore.recordDeliveryOnce(dedupeKey, category, targetId, nowMs);
        if (!delivery?.inserted) {
            return { sent: false, reason: 'duplicate', id: delivery?.id ?? null };
        }

        const { id } = delivery;
        try {
            const user = await this.client.users.fetch(ownerId);
            const sentMsg = await user.send({ content, embeds, components });
            if (sentMsg?.id) {
                try {
                    this.dailyStore.setDeliveryMessageId?.(id, sentMsg.id);
                } catch (e) {}
            }
        } catch (err) {
            try {
                this.dailyStore.deleteDelivery?.(id);
            } catch (e) {}
            logger.warn(`NotifyService failed to notify owner (${category || 'unknown'}): ${err.message}`);
            return { sent: false, reason: err.message, id };
        }

        return { sent: true, id };
    }

    recordFeedback(idOrKey, action) {
        return this.dailyStore.recordDeliveryFeedback(idOrKey, action);
    }

    getStats() {
        return this.dailyStore.getDeliveryStats();
    }
}

module.exports = NotifyService;
module.exports.NotifyService = NotifyService;
