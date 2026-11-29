// Privacy domain service — two families that must not be conflated:
//
// 1. The app-state/USync-era family: settings are read and written with
//    plain iq stanzas in the 'privacy' namespace, one <category>
//    element per setting. This family is fully implemented here.
// 2. The Mex-era family (a separate, later layer in the inventory):
//    its wire shape is not documented in the facts available to this
//    layer, so each of its seven methods throws 'service/unsupported'
//    with the reason recorded — an explicit error, not a silent stub.
import { KernelError } from '../kernel/errors.js';
import { IqClient, SERVER_JID, attrOf, childOf, childrenNamed, unsupportedError } from './iq.js';
const MEX_REASON = 'the mex privacy layer is not documented in the available protocol facts';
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
            if (name && value !== undefined) {
                settings[name] = value;
            }
        }
        return settings;
    }
    async setPrivacy(category, value) {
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