"use strict";
// Out-of-scope surfaces, represented honestly.
//
// Re-audit (Massive Update session): all 107 originally-listed methods
// were re-checked one by one against the recorded protocol facts
// (spec/*.md, the surface inventory, and the iq/codec patterns already
// implemented in this tree). Final grouping:
//
// - Implemented elsewhere (no longer here): interop.isInteropJid and
//   interop.parseInteropJid are pure local parsing of the recorded
//   INTEROP_JID string form (spec/wire-codec.md section 9.4) and live
//   in src/services/interop.ts; mexTransport.executeMexQuery is the
//   generic form of the Mex shape recorded in src/services/iq.ts
//   (IqClient.queryMex) and lives in src/services/mex-transport.ts.
// - Nothing was classified "implementable but blocked on another
//   service file": every remaining method lacks recorded facts, so
//   there is nothing a different file owner could implement either.
// - Remaining here (103 methods), each throwing a KernelError with
//   code 'service/unsupported' and a per-family reason (with
//   per-method overrides where the family reason is not specific
//   enough):
//   - communities (23): no community stanza shape is recorded; the
//     w:g2 shapes in groups.ts are recorded for groups only and are
//     not assumed to transfer to community/linked-parent operations.
//   - graphql (17): no GraphQL/Mex query id, variables shape or data
//     path for any of these operations is recorded.
//   - interop (23 of the original 25): no Mex query id or payload
//     shape is recorded (the inventory names an interop query-id
//     constant and two integrator constants, but records no values);
//     session-shaped methods additionally lack any interop session
//     surface in this layer.
//   - managed accounts (20): no Mex query id or payload shape is
//     recorded (same constant-name-only situation); the payment
//     passkey methods additionally require a platform credential
//     ceremony this layer does not have.
//   - registration (20): no Mex query id or payload shape is recorded;
//     password/passkey flows belong to the pairing layer, the www
//     nonce/token exchange is a web HTTP surface outside this layer,
//     and the two local-looking methods have no recorded data to work
//     from (no link URL form, no calling-code table).
//
// These are explicit errors at call time — not silent stubs that
// pretend to work.
Object.defineProperty(exports, "__esModule", { value: true });
exports.createUnsupportedServices = exports.createRegistrationUnsupported = exports.createManagedAccountUnsupported = exports.createInteropUnsupported = exports.createGraphQlUnsupported = exports.createCommunityUnsupported = void 0;
const iq_js_1 = require("./iq.js");
const makeFamily = (family, reason, names, reasonOverrides) => {
    const out = {};
    for (const name of names) {
        const methodReason = reasonOverrides?.[name] ?? reason;
        out[name] = async () => {
            throw (0, iq_js_1.unsupportedError)(family, name, methodReason);
        };
    }
    return out;
};
const COMMUNITY_METHODS = [
    'communityMetadata',
    'communityCreate',
    'communityCreateGroup',
    'communityLinkGroup',
    'communityUnlinkGroup',
    'communityFetchLinkedGroups',
    'communityFetchAllParticipating',
    'communityParticipantsUpdate',
    'communityAcceptInvite',
    'communityAcceptInviteV4',
    'communityGetInviteInfo',
    'communityInviteCode',
    'communityRevokeInvite',
    'communityRevokeInviteV4',
    'communityLeave',
    'communitySettingUpdate',
    'communityToggleEphemeral',
    'communityUpdateSubject',
    'communityUpdateDescription',
    'communityRequestParticipantsList',
    'communityRequestParticipantsUpdate',
    'communityJoinApprovalMode',
    'communityMemberAddMode'
];
const GRAPHQL_METHODS = [
    'genAiImagineGenerate',
    'imagineEdit',
    'imagineEditVideo',
    'aiHomeFetchUserCreatedPersonas',
    'aiStudioMemoryQuery',
    'aiStudioMemoryDeleteAll',
    'metaAiMemoryQuery',
    'metaAiUnifiedMemoryQuery',
    'metaAiMemoryDeleteAll',
    'metaAiMemoryOptOutStatus',
    'listEvents',
    'updateEvent',
    'updateEventRsvp',
    'getPaymentKey',
    'getPixBankList',
    'paymentHealthChecks',
    'getEligibility'
];
// isInteropJid / parseInteropJid are implemented in ./interop.ts and
// are deliberately absent here: an implemented method must not throw.
const INTEROP_METHODS = [
    'fetchIntegrators',
    'acceptInteropTOS',
    'optInIntegrators',
    'optOutIntegrators',
    'resolveInteropUser',
    'resolveInteropUsers',
    'getReachabilitySettings',
    'setReachabilitySettings',
    'blockInteropUser',
    'unblockInteropUser',
    'reportInteropSpam',
    'trustInteropContact',
    'initInterop',
    'resetInteropSession',
    'createInteropGroup',
    'leaveInteropGroup',
    'addParticipantsToInteropGroup',
    'queryInteropGroupInfo',
    'queryInteropPrivacySettings',
    'updateInteropPrivacySetting',
    'updateInteropPrivacySettingWithContactList',
    'getInteropGroupAddPrivacy',
    'sendInteropMessage'
];
const MANAGED_ACCOUNT_METHODS = [
    'managedAccountQuery',
    'managedAccountInitiateLinking',
    'managedAccountValidateLinking',
    'managedAccountAcceptLinking',
    'managedAccountCompleteLinking',
    'managedAccountRevokeLinking',
    'managedAccountSyncActivities',
    'managedAccountUpdatePin',
    'managedAccountGetSponsorAgeVerification',
    'paymentsPasskeyHasCredential',
    'paymentsPasskeyEnrollChallenge',
    'paymentsPasskeyEnrollVerify',
    'paymentsPasskeyRegisterFinish',
    'paymentsPasskeyAuthChallenge',
    'paymentsPasskeyToggleOn',
    'paymentsPasskeyToggleOff',
    'paymentsPasskeyToggleChallenge',
    'paymentsPasskeyToggleCleanup',
    'paymentsPasskeyCleanup',
    'paymentsIsAccountRecoverable'
];
const REGISTRATION_METHODS = [
    'hasPassword',
    'setPassword',
    'checkPassword',
    'deletePassword',
    'passkeyExists',
    'passkeyListExists',
    'passkeyRequestChallenge',
    'passkeyVerifyChallenge',
    'passkeyDelete',
    'regPasskeyStart',
    'regPasskeyFinish',
    'regPasskeyEnable',
    'regPasskeyDisable',
    'regPasskeyClear',
    'regPasskeyUpdateEncryptionStatus',
    'wwwGetNonce',
    'wwwExchangeNonce',
    'wwwCreateAccessToken',
    'getWaMeLink',
    'userCountryCodeGet'
];
const PAYMENTS_PASSKEY_REASON = 'payment passkey operations require a platform credential ceremony and recorded Mex query ids; this session layer has neither';
const ACCOUNT_PASSKEY_REASON = 'account passkey operations require a platform credential ceremony handled by the pairing layer, and no challenge/verify payload shape is recorded';
const WWW_REASON = 'the www nonce/token exchange is a web HTTP surface outside this session layer, and its request/response shapes are not recorded';
const createCommunityUnsupported = () => {
    return makeFamily('communities', 'no community stanza shape (namespace, child tags, response layout) is recorded in the available protocol facts; the recorded w:g2 shapes belong to the group surface only', COMMUNITY_METHODS);
};
exports.createCommunityUnsupported = createCommunityUnsupported;
const createGraphQlUnsupported = () => {
    return makeFamily('graphql', 'no GraphQL/Mex query id, variables shape or data path for this operation is recorded in the available protocol facts', GRAPHQL_METHODS);
};
exports.createGraphQlUnsupported = createGraphQlUnsupported;
const createInteropUnsupported = () => {
    return makeFamily('interop', 'no Mex query id or payload shape for this interop operation is recorded in the available protocol facts', INTEROP_METHODS, {
        initInterop: 'interop session initialisation requires an interop session/integrator state surface this layer does not have, and no initialisation payload shape is recorded',
        resetInteropSession: 'resetting an interop session requires an interop session surface this layer does not have, and no reset payload shape is recorded',
        sendInteropMessage: 'sending an interop message requires an established interop session and a recorded interop message stanza shape; this layer has neither'
    });
};
exports.createInteropUnsupported = createInteropUnsupported;
const createManagedAccountUnsupported = () => {
    return makeFamily('managed-account', 'no Mex query id or payload shape for this managed-account operation is recorded in the available protocol facts', MANAGED_ACCOUNT_METHODS, {
        paymentsPasskeyHasCredential: PAYMENTS_PASSKEY_REASON,
        paymentsPasskeyEnrollChallenge: PAYMENTS_PASSKEY_REASON,
        paymentsPasskeyEnrollVerify: PAYMENTS_PASSKEY_REASON,
        paymentsPasskeyRegisterFinish: PAYMENTS_PASSKEY_REASON,
        paymentsPasskeyAuthChallenge: PAYMENTS_PASSKEY_REASON,
        paymentsPasskeyToggleOn: PAYMENTS_PASSKEY_REASON,
        paymentsPasskeyToggleOff: PAYMENTS_PASSKEY_REASON,
        paymentsPasskeyToggleChallenge: PAYMENTS_PASSKEY_REASON,
        paymentsPasskeyToggleCleanup: PAYMENTS_PASSKEY_REASON,
        paymentsPasskeyCleanup: PAYMENTS_PASSKEY_REASON
    });
};
exports.createManagedAccountUnsupported = createManagedAccountUnsupported;
const createRegistrationUnsupported = () => {
    return makeFamily('registration', 'no Mex query id or payload shape for this registration operation is recorded in the available protocol facts, and these flows belong to the pairing layer, not this session layer', REGISTRATION_METHODS, {
        passkeyExists: ACCOUNT_PASSKEY_REASON,
        passkeyListExists: ACCOUNT_PASSKEY_REASON,
        passkeyRequestChallenge: ACCOUNT_PASSKEY_REASON,
        passkeyVerifyChallenge: ACCOUNT_PASSKEY_REASON,
        passkeyDelete: ACCOUNT_PASSKEY_REASON,
        regPasskeyStart: ACCOUNT_PASSKEY_REASON,
        regPasskeyFinish: ACCOUNT_PASSKEY_REASON,
        regPasskeyEnable: ACCOUNT_PASSKEY_REASON,
        regPasskeyDisable: ACCOUNT_PASSKEY_REASON,
        regPasskeyClear: ACCOUNT_PASSKEY_REASON,
        regPasskeyUpdateEncryptionStatus: ACCOUNT_PASSKEY_REASON,
        wwwGetNonce: WWW_REASON,
        wwwExchangeNonce: WWW_REASON,
        wwwCreateAccessToken: WWW_REASON,
        getWaMeLink: 'the link URL form is not recorded in the available protocol facts (the inventory names the feature only), so no URL is fabricated here',
        userCountryCodeGet: 'no phone-number calling-code data table is recorded in the available protocol facts, so a country code cannot be derived from recorded data'
    });
};
exports.createRegistrationUnsupported = createRegistrationUnsupported;
/** Build every out-of-scope family in one object. */
const createUnsupportedServices = () => {
    return {
        communities: (0, exports.createCommunityUnsupported)(),
        graphql: (0, exports.createGraphQlUnsupported)(),
        interop: (0, exports.createInteropUnsupported)(),
        managedAccount: (0, exports.createManagedAccountUnsupported)(),
        registration: (0, exports.createRegistrationUnsupported)()
    };
};
exports.createUnsupportedServices = createUnsupportedServices;
//# sourceMappingURL=unsupported.js.map