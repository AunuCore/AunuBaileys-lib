"use strict";
// Privacy domain service — two families that must not be conflated:
//
// 1. The app-state/USync-era family: settings are read and written with
//    plain iq stanzas in the 'privacy' namespace, one <category>
//    element per setting. This family is fully implemented here.
// 2. The Mex-era family (a separate, later layer in the inventory):
//    the Mex privacy layer has no query id, variables shape or data
//    path in any clean donor — a clean upstream donor at version
//    7.2.0 was read in full (10 Dec 2026) and its privacy surface is
//    the iq family implemented above, not Mex; the only farmed
//    carriers of the Mex-privacy form are packages recorded in
//    skip_always as malware (advisories LWA-2026-13941 /
//    MAL-2026-18911), which are forbidden as a source of wire facts.
//    So each of its seven methods throws 'service/unsupported' with
//    the reason recorded — an explicit error, not a silent stub.
Object.defineProperty(exports, "__esModule", { value: true });
exports.PrivacyService = void 0;
const errors_js_1 = require("../kernel/errors.js");
const thenable_js_1 = require("../kernel/thenable.js");
const iq_js_1 = require("./iq.js");
/** The recorded PrivacyCategory values, for the runtime boundary check in setPrivacy (HB-940). */
const PRIVACY_CATEGORIES = new Set(['readreceipts', 'last', 'online', 'profile', 'status', 'groupadd', 'calladd', 'messages']);
/**
 * HB-1018 addendum 13: a whitespace-only value/name names no
 * setting, yet the length-only/truthy guards below let ' ' depart
 * as a privacy value and surface as a fetched {" ": " "} entry.
 * Identifiers refuse whitespace anywhere (the chats/newsletter
 * shape), inbound and outbound alike.
 */
// HB-1018 addendum 79: the local predicate refused whitespace
// only — a lone-surrogate or control-byte value departed
// verbatim, and no length cap stood beside it (HB-982 addendum
// 73). The shared identifier predicate refuses all three
// alphabets and caps the length, like every sibling service.
const isNonBlankId = iq_js_1.isCleanIdentifier;
const MEX_REASON = 'the mex privacy layer has no query id, variables shape or data path in any clean donor (checked in the clean upstream 7.2.0 donor and not found there); the only farmed carriers are recorded malware donors forbidden as a source';
/**
 * HB-982 addendum 88: cap on valid unique settings one fetch may
 * surface — the recorded categories are single-digit, so 256 is
 * generous headroom for future categories while the record stays
 * bounded (invariant A). The examined budget below bounds the
 * raw scan behind it.
 */
const MAX_PRIVACY_SETTINGS_ENTRIES = 256;
// HB-1004 addendum 269: Array.isArray throws on a revoked
// proxy — the constructor's shape probes escaped raw
// instead of taking the structured refusal below.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return true;
    }
};
// HB-1004 addendum 269: typeof answers 'function' for a
// revoked callable proxy — the slot verdicts accepted a
// query/emit seam that could never be called.
const isLiveFunction = (value) => {
    if (typeof value !== 'function') {
        return false;
    }
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
class PrivacyService {
    name = 'privacy';
    iq;
    /**
     * HB-631 addendum 6: the disposed latch — dispose()
     * was a no-op, so every privacy query and the
     * settings emit still departed from a disposed
     * service (the groups/chats shape).
     */
    disposedFlag = false;
    assertLive() {
        if (this.disposedFlag) {
            throw new errors_js_1.KernelError('service/disposed', 'the privacy service was disposed', {});
        }
    }
    /**
     * The bus emit snapshot bound once at construction
     * (HB-1004 addendum 268): setPrivacy used to read a
     * fresh `emit` off the host bus after its iq had
     * already landed on the server, so a throwing emit
     * reported failure for a write that had taken effect
     * (and a rejecting one orphaned). The emit now goes
     * through this snapshot, isolated from the verdict.
     */
    busEmit;
    constructor(port, bus) {
        // HB-975 addendum 56: the constructor validated nothing —
        // a port {} constructed cleanly and the first query died
        // raw, and a bus without emit let setPrivacy land its
        // query and only then die raw on the emit, so the caller
        // saw failure for a write that had already taken effect.
        // The slot reads are pinned under a guard (the HB-975
        // addendum 54 shape), before the iq client is built.
        if (typeof port !== 'object' || port === null || isArrayValue(port)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'PrivacyService requires a session port', {});
        }
        let querySlot;
        try {
            querySlot = port.query;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'PrivacyService port.query could not be read', {});
        }
        if (!isLiveFunction(querySlot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'PrivacyService port.query must be a function', {});
        }
        let emitSlot;
        if (bus !== undefined) {
            if (typeof bus !== 'object' || bus === null || isArrayValue(bus)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'PrivacyService bus must be an event bus with an emit() method', {});
            }
            try {
                emitSlot = bus.emit;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'PrivacyService bus.emit could not be read', {});
            }
            if (!isLiveFunction(emitSlot)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'PrivacyService bus must be an event bus with an emit() method', {});
            }
        }
        this.busEmit =
            bus === undefined ? undefined : emitSlot.bind(bus);
        this.iq = new iq_js_1.IqClient(port);
    }
    // HB-631 addendum 22: the outbound lifecycle epoch,
    // like the sibling services — the disposed latch
    // alone let a write from before a dispose -> start
    // cycle emit into the new lifecycle. Outbound calls
    // pin the epoch; dispose and a revive start move it.
    lifecycleEpoch = 0;
    start() {
        if (this.disposedFlag) {
            this.lifecycleEpoch += 1;
        }
        this.disposedFlag = false;
    }
    dispose() {
        this.disposedFlag = true;
        this.lifecycleEpoch += 1;
    }
    async fetchPrivacySettings() {
        this.assertLive();
        const result = await this.iq.queryIq({
            to: iq_js_1.SERVER_JID,
            xmlns: 'privacy',
            type: 'get',
            child: { tag: 'privacy', attrs: {} }
        });
        const privacyNode = (0, iq_js_1.childOf)(result, 'privacy');
        if (!privacyNode) {
            throw new errors_js_1.KernelError('service/invalid-response', 'privacy settings response carried no privacy node', {});
        }
        const settings = {};
        // HB-982 addendum 88: the category scan had no budget —
        // a response naming 20.000 unique categories grew the
        // record without bound, and the child list was
        // materialised whole before the loop. One pass now: the
        // cap counts valid unique entries (invalid and duplicate
        // categories spend nothing), and a separate examined
        // budget bounds the raw scan.
        let entries = 0;
        let examined = 0;
        for (const { tag, node: category } of (0, iq_js_1.iterateChildren)(privacyNode)) {
            examined += 1;
            if (examined > MAX_PRIVACY_SETTINGS_ENTRIES * 64 || entries >= MAX_PRIVACY_SETTINGS_ENTRIES) {
                break;
            }
            if (tag !== 'category') {
                continue;
            }
            const name = (0, iq_js_1.attrOf)(category, 'name');
            const value = (0, iq_js_1.attrOf)(category, 'value');
            if (isNonBlankId(name) && isNonBlankId(value)) {
                // HB-1004 addendum 151: assigning '__proto__'
                // through the prototype setter silently
                // dropped the entry, and a duplicate name
                // silently overwrote the first. First
                // copy wins, and '__proto__' is stored as
                // an own data property so it stays
                // visible like every other entry.
                if (Object.prototype.hasOwnProperty.call(settings, name)) {
                    continue;
                }
                if (name === '__proto__') {
                    Object.defineProperty(settings, name, { value, enumerable: true, writable: true, configurable: true });
                }
                else {
                    settings[name] = value;
                }
                entries += 1;
            }
        }
        return settings;
    }
    async setPrivacy(category, value) {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        // HB-940: category and value rode verbatim as attrs, and
        // the encoder drops non-string attrs silently — a
        // wrong-typed category/value (or an empty value) departed
        // as a <category> with no name/value and resolved as
        // success. Every wrapper flows through here, so this one
        // guard covers them all.
        if (typeof category !== 'string' || !PRIVACY_CATEGORIES.has(category)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'setPrivacy requires a recorded privacy category', {
                received: category === null ? 'null' : typeof category
            });
        }
        if (!isNonBlankId(value)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'setPrivacy requires a non-empty string value', {
                received: value === null ? 'null' : typeof value
            });
        }
        await this.iq.queryIq({
            to: iq_js_1.SERVER_JID,
            xmlns: 'privacy',
            type: 'set',
            child: {
                tag: 'privacy',
                attrs: {},
                content: [{ tag: 'category', attrs: { name: category, value } }]
            }
        });
        // HB-1004 addendum 268: the iq above already landed
        // on the server — the settings emit is isolated
        // from the verdict, so a throwing or rejecting
        // host bus loses the event, never reports this
        // landed write as failed.
        if (!this.disposedFlag && this.lifecycleEpoch === epochAtSend && this.busEmit !== undefined) {
            try {
                (0, thenable_js_1.settleThenable)(this.busEmit('settings.update', { category, value }));
            }
            catch {
                // The write stands; only the event is lost.
            }
        }
    }
    async setReadReceiptsPrivacy(value) {
        return this.setPrivacy('readreceipts', value);
    }
    async setLastSeenPrivacy(value) {
        return this.setPrivacy('last', value);
    }
    async setOnlinePrivacy(value) {
        return this.setPrivacy('online', value);
    }
    async setProfilePicturePrivacy(value) {
        return this.setPrivacy('profile', value);
    }
    async setStatusPrivacy(value) {
        return this.setPrivacy('status', value);
    }
    async setGroupsAddPrivacy(value) {
        return this.setPrivacy('groupadd', value);
    }
    async setCallPrivacy(value) {
        return this.setPrivacy('calladd', value);
    }
    // ---- Mex-era family: explicitly unsupported (see the file header) -------
    async fetchMexPrivacySettings() {
        throw (0, iq_js_1.unsupportedError)('privacy-mex', 'fetchMexPrivacySettings', MEX_REASON);
    }
    async setMexPrivacySetting() {
        throw (0, iq_js_1.unsupportedError)('privacy-mex', 'setMexPrivacySetting', MEX_REASON);
    }
    async updateMexPrivacyContactList() {
        throw (0, iq_js_1.unsupportedError)('privacy-mex', 'updateMexPrivacyContactList', MEX_REASON);
    }
    async getMexPrivacyContactList() {
        throw (0, iq_js_1.unsupportedError)('privacy-mex', 'getMexPrivacyContactList', MEX_REASON);
    }
    async updateTextStatus() {
        throw (0, iq_js_1.unsupportedError)('privacy-mex', 'updateTextStatus', MEX_REASON);
    }
    async getTextStatusList() {
        throw (0, iq_js_1.unsupportedError)('privacy-mex', 'getTextStatusList', MEX_REASON);
    }
    async updateUserStatus() {
        throw (0, iq_js_1.unsupportedError)('privacy-mex', 'updateUserStatus', MEX_REASON);
    }
}
exports.PrivacyService = PrivacyService;
//# sourceMappingURL=privacy.js.map