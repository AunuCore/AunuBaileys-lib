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
import { KernelError } from '../kernel/errors.js';
import { IqClient, SERVER_JID, attrOf, childOf, childrenNamed, unsupportedError } from './iq.js';
/** The recorded PrivacyCategory values, for the runtime boundary check in setPrivacy (HB-940). */
const PRIVACY_CATEGORIES = new Set(['readreceipts', 'last', 'online', 'profile', 'status', 'groupadd', 'calladd', 'messages']);
/**
 * HB-1018 addendum 13: a whitespace-only value/name names no
 * setting, yet the length-only/truthy guards below let ' ' depart
 * as a privacy value and surface as a fetched {" ": " "} entry.
 * Identifiers refuse whitespace anywhere (the chats/newsletter
 * shape), inbound and outbound alike.
 */
const isNonBlankId = (value) => typeof value === 'string' && value.length > 0 && !/\s/.test(value);
const MEX_REASON = 'the mex privacy layer has no query id, variables shape or data path in any clean donor (checked in the clean upstream 7.2.0 donor and not found there); the only farmed carriers are recorded malware donors forbidden as a source';
export class PrivacyService {
    bus;
    name = 'privacy';
    iq;
    constructor(port, bus) {
        this.bus = bus;
        this.iq = new IqClient(port);
    }
    start() { }
    dispose() { }
    async fetchPrivacySettings() {
        const result = await this.iq.queryIq({
            to: SERVER_JID,
            xmlns: 'privacy',
            type: 'get',
            child: { tag: 'privacy', attrs: {} }
        });
        const privacyNode = childOf(result, 'privacy');
        if (!privacyNode) {
            throw new KernelError('service/invalid-response', 'privacy settings response carried no privacy node', {});
        }
        const settings = {};
        for (const category of childrenNamed(privacyNode, 'category')) {
            const name = attrOf(category, 'name');
            const value = attrOf(category, 'value');
            if (isNonBlankId(name) && isNonBlankId(value)) {
                settings[name] = value;
            }
        }
        return settings;
    }
    async setPrivacy(category, value) {
        // HB-940: category and value rode verbatim as attrs, and
        // the encoder drops non-string attrs silently — a
        // wrong-typed category/value (or an empty value) departed
        // as a <category> with no name/value and resolved as
        // success. Every wrapper flows through here, so this one
        // guard covers them all.
        if (typeof category !== 'string' || !PRIVACY_CATEGORIES.has(category)) {
            throw new KernelError('service/invalid-request', 'setPrivacy requires a recorded privacy category', {
                received: category === null ? 'null' : typeof category
            });
        }
        if (!isNonBlankId(value)) {
            throw new KernelError('service/invalid-request', 'setPrivacy requires a non-empty string value', {
                received: value === null ? 'null' : typeof value
            });
        }
        await this.iq.queryIq({
            to: SERVER_JID,
            xmlns: 'privacy',
            type: 'set',
            child: {
                tag: 'privacy',
                attrs: {},
                content: [{ tag: 'category', attrs: { name: category, value } }]
            }
        });
        this.bus?.emit('settings.update', { category, value });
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
        throw unsupportedError('privacy-mex', 'fetchMexPrivacySettings', MEX_REASON);
    }
    async setMexPrivacySetting() {
        throw unsupportedError('privacy-mex', 'setMexPrivacySetting', MEX_REASON);
    }
    async updateMexPrivacyContactList() {
        throw unsupportedError('privacy-mex', 'updateMexPrivacyContactList', MEX_REASON);
    }
    async getMexPrivacyContactList() {
        throw unsupportedError('privacy-mex', 'getMexPrivacyContactList', MEX_REASON);
    }
    async updateTextStatus() {
        throw unsupportedError('privacy-mex', 'updateTextStatus', MEX_REASON);
    }
    async getTextStatusList() {
        throw unsupportedError('privacy-mex', 'getTextStatusList', MEX_REASON);
    }
    async updateUserStatus() {
        throw unsupportedError('privacy-mex', 'updateUserStatus', MEX_REASON);
    }
}
//# sourceMappingURL=privacy.js.map