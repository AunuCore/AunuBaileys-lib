"use strict";
// L3 Signal boundary.
//
// The end-to-end encryption engine lives behind this contract so it can
// be connected — and later replaced — without touching the session or
// messaging layers. This phase ships the contract plus an explicit
// unconnected implementation: every operation fails with a structured
// SignalError. It never silently pretends to encrypt or decrypt.
Object.defineProperty(exports, "__esModule", { value: true });
exports.UnconnectedSignalProvider = void 0;
const errors_js_1 = require("../kernel/errors.js");
/**
 * Placeholder used until a real engine is connected. Every method throws
 * SignalError with code `signal/not-connected` — a loud, structured
 * failure, by design (AGENTS.md forbids silent stubs).
 */
class UnconnectedSignalProvider {
    kind = 'unconnected';
    fail(operation) {
        throw new errors_js_1.SignalError('not-connected', `Signal provider is not connected yet — operation "${operation}" cannot run in this phase; connect an engine behind the SignalProvider interface first`, { operation });
    }
    async identityKeyPair() {
        return this.fail('identityKeyPair');
    }
    async registrationId() {
        return this.fail('registrationId');
    }
    async generatePreKeys() {
        return this.fail('generatePreKeys');
    }
    async generateSignedPreKey() {
        return this.fail('generateSignedPreKey');
    }
    async ownPreKeyBundle() {
        return this.fail('ownPreKeyBundle');
    }
    async processPeerBundle() {
        return this.fail('processPeerBundle');
    }
    async resetPeer() {
        return this.fail('resetPeer');
    }
    async peerSessionInfo() {
        return this.fail('peerSessionInfo');
    }
    async encryptForPeer() {
        return this.fail('encryptForPeer');
    }
    async decryptFromPeer() {
        return this.fail('decryptFromPeer');
    }
    async createGroupSession() {
        return this.fail('createGroupSession');
    }
    async rotateGroupSession() {
        return this.fail('rotateGroupSession');
    }
    async loadGroupSenderKeyHolders() {
        return this.fail('loadGroupSenderKeyHolders');
    }
    async saveGroupSenderKeyHolders() {
        return this.fail('saveGroupSenderKeyHolders');
    }
    async processGroupDistribution() {
        return this.fail('processGroupDistribution');
    }
    async encryptForGroup() {
        return this.fail('encryptForGroup');
    }
    async decryptFromGroup() {
        return this.fail('decryptFromGroup');
    }
}
exports.UnconnectedSignalProvider = UnconnectedSignalProvider;
//# sourceMappingURL=provider.js.map