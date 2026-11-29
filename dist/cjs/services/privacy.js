"use strict";
// Privacy domain service — two families that must not be conflated:
//
// 1. The app-state/USync-era family: settings are read and written with
//    plain iq stanzas in the 'privacy' namespace, one <category>
//    element per setting. This family is fully implemented here.
// 2. The Mex-era family (a separate, later layer in the inventory):
//    its wire shape is not documented in the facts available to this
//    layer, so each of its seven methods throws 'service/unsupported'
//    with the reason recorded — an explicit error, not a silent stub.
Object.defineProperty(exports, "__esModule", { value: true });
exports.PrivacyService = void 0;
const errors_js_1 = require("../kernel/errors.js");
const iq_js_1 = require("./iq.js");
const MEX_REASON = 'the mex privacy layer is not documented in the available protocol facts';
class PrivacyService {
    bus;
    name = 'privacy';
    iq;
    constructor(port, bus) {
        this.bus = bus;
        this.iq = new iq_js_1.IqClient(port);
    }
    start() { }
    dispose() { }
    async fetchPrivacySettings() {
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
        for (const category of (0, iq_js_1.childrenNamed)(privacyNode, 'category')) {
            const name = (0, iq_js_1.attrOf)(category, 'name');
            const value = (0, iq_js_1.attrOf)(category, 'value');
            if (name && value !== undefined) {
                settings[name] = value;
            }
        }
        return settings;
    }
    async setPrivacy(category, value) {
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