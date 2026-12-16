import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/index.js';
import type { DomainService } from './host.js';
/** Recorded per-query user cap of the tree USync pattern. */
export declare const MAX_USERNAME_QUERY_USERS = 256;
/** Local structural length cap for a username (not a recorded server rule). */
export declare const USERNAME_MAX_LENGTH = 64;
export interface UsernameFormatResult {
    username: string;
    /** Always 'local': the exact server format rules are not recorded (deferred). */
    ruleset: 'local';
}
/**
 * Validate a username against the LOCAL structural guard: a string
 * that, once trimmed, is non-empty, at most USERNAME_MAX_LENGTH
 * characters, and made only of letters, digits, '.', '_' and '-'
 * (which excludes whitespace, '@' and control characters). This is
 * a caller-side sanity guard — the server's exact rules (minimum
 * length, case handling, availability) are not recorded in this
 * tree and stay DEFERRED.
 */
export declare const validateUsernameFormat: (username: unknown) => UsernameFormatResult;
/** True when a value passes the local structural guard; never throws. */
export declare const isUsernameFormatValid: (username: unknown) => boolean;
export interface UsernameQueryOptions {
    /** Fixed sid for golden vectors and tests; a random one is generated when absent (the recorded contacts pattern). */
    sid?: string;
}
/**
 * Build one USync username query iq node for at most
 * MAX_USERNAME_QUERY_USERS jids, following the recorded contacts
 * pattern byte-for-byte in structure. The session facade fills the
 * iq 'id' attribute on send, exactly as with the sibling services.
 */
export declare const buildUsernameQueryNode: (jids: string[], options?: UsernameQueryOptions) => BinaryNode;
export interface UsernameLookupResult {
    jid: string;
    /** The username the reply carried for this user, or null when its <user> entry carried none. */
    username: string | null;
}
/**
 * Parse the <list> of a USync username reply into per-user results,
 * following the recorded reply pattern: each <user> names its jid
 * and carries the protocol element as a child whose text is the
 * value. A user entry without a jid names nobody and is skipped; a
 * user without a <username> child yields username: null — nothing
 * is fabricated for it.
 */
export declare const parseUsernameList: (listNode: unknown) => UsernameLookupResult[];
export interface UsernameServiceOptions {
    /** Sid generator override, for tests; defaults to random 8-byte hex, as in the recorded pattern. */
    sidGenerator?: () => string;
}
export declare class UsernameService implements DomainService {
    private readonly port;
    readonly name = "username";
    private readonly sidGenerator;
    private disposedFlag;
    constructor(port: SessionPort, options?: UsernameServiceOptions);
    start(): void;
    dispose(): void;
    private assertLive;
    /**
     * Look up the usernames of one or more users over USync. Lists
     * larger than the recorded 256-user query cap are sent as
     * successive batches and merged, so no requested user is
     * silently left unchecked.
     */
    queryUsernames(jids: string[]): Promise<UsernameLookupResult[]>;
    /** The reply's entries exactly as parsed, with no per-jid accounting applied. */
    private queryUsernamesRaw;
    /** Look up one user's username; undefined when the reply carried no entry for it. */
    queryUsername(jid: string): Promise<UsernameLookupResult | undefined>;
    /**
     * DEFERRED: the stanza that sets or claims a username is not
     * recorded in this tree, so nothing is fabricated here. The
     * candidate value is still run through the local format guard
     * first, so callers get format feedback today.
     */
    setUsername(username: string): Promise<never>;
}
//# sourceMappingURL=username.d.ts.map