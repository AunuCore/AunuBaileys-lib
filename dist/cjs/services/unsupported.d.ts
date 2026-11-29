type UnsupportedMethod = (...args: never[]) => Promise<never>;
type UnsupportedFamily<Names extends readonly string[]> = {
    [K in Names[number]]: UnsupportedMethod;
};
declare const COMMUNITY_METHODS: readonly ["communityMetadata", "communityCreate", "communityCreateGroup", "communityLinkGroup", "communityUnlinkGroup", "communityFetchLinkedGroups", "communityFetchAllParticipating", "communityParticipantsUpdate", "communityAcceptInvite", "communityAcceptInviteV4", "communityGetInviteInfo", "communityInviteCode", "communityRevokeInvite", "communityRevokeInviteV4", "communityLeave", "communitySettingUpdate", "communityToggleEphemeral", "communityUpdateSubject", "communityUpdateDescription", "communityRequestParticipantsList", "communityRequestParticipantsUpdate", "communityJoinApprovalMode", "communityMemberAddMode"];
declare const GRAPHQL_METHODS: readonly ["genAiImagineGenerate", "imagineEdit", "imagineEditVideo", "aiHomeFetchUserCreatedPersonas", "aiStudioMemoryQuery", "aiStudioMemoryDeleteAll", "metaAiMemoryQuery", "metaAiUnifiedMemoryQuery", "metaAiMemoryDeleteAll", "metaAiMemoryOptOutStatus", "listEvents", "updateEvent", "updateEventRsvp", "getPaymentKey", "getPixBankList", "paymentHealthChecks", "getEligibility"];
declare const INTEROP_METHODS: readonly ["fetchIntegrators", "acceptInteropTOS", "optInIntegrators", "optOutIntegrators", "resolveInteropUser", "resolveInteropUsers", "getReachabilitySettings", "setReachabilitySettings", "blockInteropUser", "unblockInteropUser", "reportInteropSpam", "trustInteropContact", "initInterop", "resetInteropSession", "createInteropGroup", "leaveInteropGroup", "addParticipantsToInteropGroup", "queryInteropGroupInfo", "queryInteropPrivacySettings", "updateInteropPrivacySetting", "updateInteropPrivacySettingWithContactList", "getInteropGroupAddPrivacy", "sendInteropMessage"];
declare const MANAGED_ACCOUNT_METHODS: readonly ["managedAccountQuery", "managedAccountInitiateLinking", "managedAccountValidateLinking", "managedAccountAcceptLinking", "managedAccountCompleteLinking", "managedAccountRevokeLinking", "managedAccountSyncActivities", "managedAccountUpdatePin", "managedAccountGetSponsorAgeVerification", "paymentsPasskeyHasCredential", "paymentsPasskeyEnrollChallenge", "paymentsPasskeyEnrollVerify", "paymentsPasskeyRegisterFinish", "paymentsPasskeyAuthChallenge", "paymentsPasskeyToggleOn", "paymentsPasskeyToggleOff", "paymentsPasskeyToggleChallenge", "paymentsPasskeyToggleCleanup", "paymentsPasskeyCleanup", "paymentsIsAccountRecoverable"];
declare const REGISTRATION_METHODS: readonly ["hasPassword", "setPassword", "checkPassword", "deletePassword", "passkeyExists", "passkeyListExists", "passkeyRequestChallenge", "passkeyVerifyChallenge", "passkeyDelete", "regPasskeyStart", "regPasskeyFinish", "regPasskeyEnable", "regPasskeyDisable", "regPasskeyClear", "regPasskeyUpdateEncryptionStatus", "wwwGetNonce", "wwwExchangeNonce", "wwwCreateAccessToken", "getWaMeLink", "userCountryCodeGet"];
export declare const createCommunityUnsupported: () => UnsupportedFamily<typeof COMMUNITY_METHODS>;
export declare const createGraphQlUnsupported: () => UnsupportedFamily<typeof GRAPHQL_METHODS>;
export declare const createInteropUnsupported: () => UnsupportedFamily<typeof INTEROP_METHODS>;
export declare const createManagedAccountUnsupported: () => UnsupportedFamily<typeof MANAGED_ACCOUNT_METHODS>;
export declare const createRegistrationUnsupported: () => UnsupportedFamily<typeof REGISTRATION_METHODS>;
export interface UnsupportedServices {
    communities: UnsupportedFamily<typeof COMMUNITY_METHODS>;
    graphql: UnsupportedFamily<typeof GRAPHQL_METHODS>;
    interop: UnsupportedFamily<typeof INTEROP_METHODS>;
    managedAccount: UnsupportedFamily<typeof MANAGED_ACCOUNT_METHODS>;
    registration: UnsupportedFamily<typeof REGISTRATION_METHODS>;
}
/** Build every out-of-scope family in one object. */
export declare const createUnsupportedServices: () => UnsupportedServices;
export {};
//# sourceMappingURL=unsupported.d.ts.map