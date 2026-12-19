import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/index.js';
import type { DomainService } from './host.js';
/** Recorded per-query user cap of the tree USync pattern. */
export declare const MAX_USERNAME_QUERY_USERS = 256;
/** Recorded username length bounds (HB-795 addendum 94). */
export declare const USERNAME_MIN_LENGTH = 4;
export declare const USERNAME_MAX_LENGTH = 30;
export interface UsernameFormatResult {
    username: string;
    /** Always 'local': the exact server format rules are not recorded (deferred). */
    ruleset: 'local';
}
/**
 * Validate a username against the recorded donor rules
 * (HB-795 addendum 94), applied as a LOCAL guard: once
 * trimmed, 4–30 characters, a leading letter, then only
 * letters, digits, '.' and '_' (no hyphen — the earlier
 * local alphabet admitted one the recorded rules do not).
 * Availability and case handling remain the server's
 * verdict, fetched over the recorded Mex operations.
 */
export declare const validateUsernameFormat: (username: unknown) => UsernameFormatResult;
/** True when a value passes the local structural guard; never throws. */
export declare const isUsernameFormatValid: (username: unknown) => boolean;
/**
 * Validate a username pin against the recorded shape
 * (HB-795 addendum 94): exactly 4 digits. The pin guards
 * username lookups for accounts that set one; an absent
 * pin is the caller's choice, a malformed one is refused
 * before it can ride a query.
 */
export declare const validateUsernamePin: (pin: unknown) => string;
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
    /** The 4-digit pin the contact entry stated (HB-795 addendum 94), when it stated a well-formed one. */
    pin?: string;
}
/**
 * Parse the <list> of a USync username reply into per-user
 * results (HB-795 addendum 94): each <user> names its jid
 * and carries a <contact> child whose `username`/`pin`
 * attrs state the name and its optional pin. The
 * pattern-derived <username> text form stays as a fallback
 * for replies in the older shape. A user entry without a
 * jid names nobody and is skipped; a user stating no name
 * yields username: null — nothing is fabricated for it,
 * and a malformed pin is dropped, never echoed.
 */
export declare const parseUsernameList: (listNode: unknown) => UsernameLookupResult[];
/**
 * Recorded Mex query ids for the username operations
 * (HB-795 addendum 94, latest recorded capture). The ids
 * rotate between captures — an earlier recorded set
 * (check 26124072630599520, set 27108705368767936, get
 * 32618050064506056, pinSet 25529696019976770; checkMulti
 * and getRecommendations unchanged) is kept in the spec —
 * so this table is versioned data, not a constant of the
 * protocol.
 */
export declare const USERNAME_MEX_QUERY_IDS: {
    readonly check: "26122779627399568";
    readonly set: "25757341163897635";
    readonly get: "25347099718279209";
    readonly pinSet: "9749436995157074";
    readonly checkMulti: "27134626522840290";
    readonly getRecommendations: "26077456248616956";
};
export type UsernameMexOperation = keyof typeof USERNAME_MEX_QUERY_IDS;
/** Recorded Mex data-path family for the username operations. */
export declare const USERNAME_MEX_DATA_PATH_PREFIX = "xwa2_username_";
/**
 * Locate one username payload inside a Mex response body:
 * the per-operation data path is recorded only as the
 * xwa2_username_* family, so the payload is the single
 * data value under that prefix. Zero or several family
 * values is a malformed answer — fail closed rather than
 * guess which operation answered.
 */
export declare const usernameMexPayloadOf: (data: unknown) => unknown;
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
     * Run one recorded username Mex operation (HB-795
     * addendum 94) with caller-supplied variables and
     * return its payload. The query ids and the data-path
     * family are recorded; the per-operation variable and
     * response field shapes are not, so this transport
     * moves bytes faithfully and interprets nothing — a
     * caller that knows an operation's shape reads the
     * payload itself. GraphQL errors and a response
     * without exactly one family payload refuse
     * structurally.
     */
    queryUsernameMex(operation: UsernameMexOperation, variables: Record<string, unknown>): Promise<unknown>;
    /**
     * DEFERRED (narrowed by HB-795 addendum 94): the Mex
     * SET query id is recorded, but its variable and
     * response shapes are not — sending invented variables
     * could claim a name under terms the caller never
     * stated, so nothing is fabricated here. The candidate
     * value (and pin, when given) still runs through the
     * recorded format rules first, so callers get format
     * feedback today; queryUsernameMex carries the
     * recorded transport for a caller holding the shape.
     */
    setUsername(username: string, pin?: string): Promise<never>;
}
//# sourceMappingURL=username.d.ts.map