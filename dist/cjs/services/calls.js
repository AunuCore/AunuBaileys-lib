"use strict";
// Call domain service plus the AntiTeleGuard.
//
// rejectCall follows the recorded call stanza fact: a <call> stanza
// addressed to the caller carrying a <reject> child with call-id,
// call-creator and count="0", sent from the session's own identity.
//
// AntiTeleGuard is an original design for this layer: it subscribes to
// incoming <call> stanzas, and for every well-formed <offer> it sends
// the reject stanza. An optional auto-reply text is sent at most once
// per caller per cooldown window (a BoundedMap of last-reply
// timestamps, cap 1000); inside the window the call is still rejected
// but no second reply goes out. Malformed offers (no call-id, no
// caller) are ignored — there is nothing addressable to reject.
Object.defineProperty(exports, "__esModule", { value: true });
exports.AntiTeleGuard = exports.CallsService = void 0;
const errors_js_1 = require("../kernel/errors.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const iq_js_1 = require("./iq.js");
class CallsService {
    port;
    bus;
    name = 'calls';
    unsubscribe;
    constructor(port, bus) {
        this.port = port;
        this.bus = bus;
    }
    start() {
        if (this.unsubscribe) {
            return;
        }
        this.unsubscribe = this.port.onNode('call', (node) => {
            try {
                this.handleCallNode(node);
            }
            catch {
                // Peer data must never break the receive loop.
            }
        });
    }
    dispose() {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
    }
    /**
     * Surface one inbound <call> stanza as the generic 'call' event:
     * each child element (offer, accept, reject, terminate, ...) is one
     * call-state transition carrying its recorded call-id. Children
     * without a call-id, and stanzas without a caller, are not events.
     */
    handleCallNode(node) {
        if (!this.bus) {
            return;
        }
        const from = (0, iq_js_1.attrOf)(node, 'from');
        if (!from) {
            return;
        }
        for (const child of (0, iq_js_1.childrenOf)(node)) {
            const callId = (0, iq_js_1.attrOf)(child, 'call-id');
            if (!callId) {
                continue;
            }
            const video = (0, iq_js_1.childrenOf)(child).some((entry) => entry.tag === 'video');
            this.bus.emit('call', { from, callId, ...(video ? { video: true } : {}), status: child.tag });
        }
    }
    /** Build the reject stanza for a call offer. */
    buildRejectNode(fromJid, callId) {
        const meId = this.port.creds()?.me?.id;
        if (!meId) {
            throw new errors_js_1.KernelError('service/not-authenticated', 'cannot reject a call before the session identity is known', {});
        }
        return {
            tag: 'call',
            attrs: { from: meId, to: fromJid },
            content: [
                {
                    tag: 'reject',
                    attrs: { 'call-id': callId, 'call-creator': fromJid, count: '0' }
                }
            ]
        };
    }
    async rejectCall(fromJid, callId) {
        const result = await this.port.query(this.buildRejectNode(fromJid, callId));
        // The outgoing reject is a <call> stanza, but its response is
        // held to the same shape standard as the sibling services: a
        // missing response or a non-iq node is a structured failure,
        // never a delivered rejection (HB-520 facet). assertIqOk then
        // applies the shared error-stanza validation to the iq reply.
        if (!result || typeof result !== 'object' || result.tag !== 'iq') {
            throw new errors_js_1.KernelError('service/invalid-response', 'call rejection received no usable iq response', { callId });
        }
        (0, iq_js_1.assertIqOk)(result, 'calls:reject');
        this.bus?.emit('call', { from: fromJid, callId, status: 'reject' });
    }
}
exports.CallsService = CallsService;
const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;
class AntiTeleGuard {
    port;
    bus;
    name = 'anti-tele-guard';
    calls;
    enabled;
    rejectVideo;
    autoReplyText;
    cooldownMs;
    now;
    sendText;
    lastReply = new bounded_map_js_1.BoundedMap({ maxEntries: 1000 });
    unsubscribe;
    constructor(port, bus, options = {}) {
        this.port = port;
        this.bus = bus;
        this.calls = new CallsService(port);
        this.enabled = options.enabled ?? true;
        this.rejectVideo = options.rejectVideo ?? true;
        this.autoReplyText = options.autoReplyText;
        this.cooldownMs =
            options.cooldownMs !== undefined && Number.isFinite(options.cooldownMs) && options.cooldownMs > 0
                ? Math.min(MAX_COOLDOWN_MS, Math.trunc(options.cooldownMs))
                : DEFAULT_COOLDOWN_MS;
        this.now = options.now ?? Date.now;
        this.sendText = options.sendText;
    }
    start() {
        if (this.unsubscribe) {
            return;
        }
        this.unsubscribe = this.port.onNode('call', (node) => {
            void this.handleCallNode(node).catch(() => {
                // A failed reject must not escape into the receive loop;
                // the guard simply misses this one offer.
            });
        });
    }
    dispose() {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        this.lastReply.clear();
    }
    /** Test-visible: how many callers are currently inside a cooldown window. */
    get trackedCallers() {
        return this.lastReply.size;
    }
    async handleCallNode(node) {
        if (!this.enabled) {
            return;
        }
        const offer = (0, iq_js_1.childrenOf)(node).find((entry) => entry.tag === 'offer');
        if (!offer) {
            return;
        }
        const callId = (0, iq_js_1.attrOf)(offer, 'call-id');
        const from = (0, iq_js_1.attrOf)(node, 'from') ?? (0, iq_js_1.attrOf)(offer, 'from') ?? (0, iq_js_1.attrOf)(offer, 'call-creator');
        if (!callId || !from) {
            return;
        }
        const video = (0, iq_js_1.childOf)(offer, 'video') !== undefined;
        if (video && !this.rejectVideo) {
            return;
        }
        await this.calls.rejectCall(from, callId);
        let replied = false;
        if (this.autoReplyText && this.sendText) {
            const last = this.lastReply.get(from);
            const now = this.now();
            if (last === undefined || now - last >= this.cooldownMs) {
                this.lastReply.set(from, now);
                try {
                    await this.sendText(from, this.autoReplyText);
                    replied = true;
                }
                catch {
                    replied = false;
                }
            }
        }
        this.bus?.emit('call.rejected', { from, callId, video, replied });
    }
}
exports.AntiTeleGuard = AntiTeleGuard;
//# sourceMappingURL=calls.js.map