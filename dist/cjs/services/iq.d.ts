import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/node.js';
import { KernelError } from '../kernel/errors.js';
/**
 * The server address most iq namespaces are addressed to.
 * HB-1035 addendum 32, correcting addendum 14: the canonical
 * spelling is the bare domain 's.whatsapp.net', which the
 * encoder writes as a JID pair with an empty user
 * (fa 00 03) — the byte form the recorded donor encoder emits
 * for server-bound iq `to`. Addendum 14 read the same address
 * as the single dictionary token (0x03); the addendum-32
 * donor dive refuted the token reading. Inbound stanzas
 * decode `from` as the JID-pair spelling ('@s.whatsapp.net'),
 * and response binding strips '@' on both sides, so the two
 * spellings bind to each other.
 */
export declare const SERVER_JID = "s.whatsapp.net";
/** True for the server address in either spelling ('s.whatsapp.net' canonical, '@s.whatsapp.net' as inbound JID pairs decode) — HB-1029, HB-1035 addenda 14/32. */
export declare const isServerJid: (value: unknown) => boolean;
/** The group server address used by group-level iq addressing — the bare domain, encoded as a JID pair with empty user like SERVER_JID (HB-1035 addendum 32). */
export declare const GROUP_SERVER_JID = "g.us";
export declare const MAX_IDENTIFIER_LENGTH = 256;
export declare const isCleanIdentifier: (value: unknown) => value is string;
export declare function iterateChildren(node: BinaryNode | undefined): Generator<{
    tag: string;
    node: BinaryNode;
}>;
/** Children of a node (at most cap), or an empty list when the node carries none. */
export declare const childrenOf: (node: BinaryNode | undefined, cap?: number) => BinaryNode[];
/** First child with the given tag, guarded; stops at the match. HB-982 addendum 111: every examined child counts — wrong-tag junk ahead of the target is bounded work, not free. */
export declare const childOf: (node: BinaryNode | undefined, tag: string) => BinaryNode | undefined;
/** All children with the given tag (at most cap), guarded. HB-982 addendum 111: the examined budget scales with the cap so a small cap still scans past a bounded junk prefix. */
export declare const childrenNamed: (node: BinaryNode | undefined, tag: string, cap?: number) => BinaryNode[];
/** Text payload of a node: string content, or UTF-8 decoded bytes. */
export declare const textOf: (node: BinaryNode | undefined) => string | undefined;
/**
 * HB-849 addendum 20: a bare phone_number is a formatted
 * number, not a digit mine — extracting every digit from
 * 'abc123def' fabricated the PN 123@s.whatsapp.net (and
 * the LID slot beside it locked onto the same ghost).
 * The bare form takes the phone-format alphabet only:
 * digits with an optional leading '+' and space/dot/
 * dash/parenthesis grouping; a letter anywhere refuses
 * the value. The extracted digits then take the same
 * canonical cap as every roster identity (a leading-zero
 * spelling does not qualify). This one predicate is the
 * identity source and the roster field gate alike, so a
 * spaced number the source accepts is the number the
 * field surfaces — one person, one roster slot.
 */
export declare const barePhonePnAddressOf: (value: string | undefined) => string | undefined;
/**
 * Resolve the participant id carried by a wire node: the `jid`
 * attribute wins, then `phone_number` normalised to a phone JID (a
 * bare digit string is not routable, so it never leaks downstream as
 * an id), then `lid`. Absent all three, the node names no participant.
 */
export declare const participantIdOf: (node: BinaryNode | undefined) => string | undefined;
/** Text payload of the first child with the given tag. */
export declare const childText: (node: BinaryNode | undefined, tag: string) => string | undefined;
/** A string attribute, or undefined when absent/not a string. */
export declare const attrOf: (node: BinaryNode | undefined, name: string) => string | undefined;
/**
 * Sanitise a wire number: non-finite or out-of-range input collapses to
 * the fallback instead of leaking NaN/Infinity downstream.
 */
export declare const sanitizeInt: (value: unknown, fallback: number, min?: number, max?: number) => number;
/** Sanitise a caller-supplied count/limit into a bounded positive int. */
export declare const sanitizeLimit: (value: number | undefined, fallback: number, max: number) => number;
export interface StanzaErrorInfo {
    code?: string;
    text?: string;
}
/** Extract the <error> child of a stanza, if it carries one. */
export declare const stanzaErrorOf: (node: BinaryNode | undefined) => StanzaErrorInfo | undefined;
/** Throw the structured 'iq/error' for a stanza, when it is an error stanza. */
export declare const assertIqOk: (node: BinaryNode, operation: string) => void;
/** A response that is missing or not an iq stanza is a structured failure. */
export declare const requireIqResult: (node: BinaryNode | undefined, operation: string) => BinaryNode;
/** HB-982 addendum 188 (fix1551): bounds on one queryIq stanza's caller-built attributes and address fields. */
export declare const MAX_IQ_EXTRA_ATTRS = 64;
export declare const MAX_IQ_EXTRA_ATTR_KEY_LENGTH = 128;
export declare const MAX_IQ_EXTRA_ATTR_VALUE_LENGTH = 1024;
export declare const MAX_IQ_TARGET_LENGTH = 512;
export declare const MAX_IQ_XMLNS_LENGTH = 256;
export interface IqRequest {
    to: string;
    xmlns: string;
    type: 'get' | 'set';
    child?: BinaryNode;
    children?: BinaryNode[];
    timeoutMs?: number;
    extraAttrs?: Record<string, string>;
}
export declare class IqClient {
    private readonly port;
    /**
     * HB-1004 addendum 211: the port.query slot,
     * snapshotted and bound at construction — every
     * query read it live off the port, so a getter
     * flipping after construction (or a mutated shared
     * port) threw raw out of queryIq/queryMex.
     */
    private readonly queryPort;
    constructor(port: SessionPort);
    /**
     * HB-1004 addendum 211: run the bound query slot
     * wrapped — a host query throwing synchronously at
     * call time escaped raw; a structured failure passes
     * through, anything else is the iq query verdict. A
     * rejection of the returned promise is the query's
     * own failure and travels as-is: the domain layers
     * above wrap it with their context (partial
     * outcomes, the original error), and re-wrapping it
     * here would replace both.
     */
    private runQuery;
    /** Build one iq stanza, send it through the port, and validate the reply. */
    queryIq(request: IqRequest): Promise<BinaryNode>;
    /**
     * Mex-style query: an iq to the server in the 'w:mex' namespace whose
     * <query> child carries a JSON { variables } body keyed by query_id;
     * the reply's <result> child is a JSON envelope { data, errors? } and
     * the payload lives under data[dataPath]. Any deviation — GraphQL
     * errors, non-JSON body, missing data path — is a structured error.
     */
    queryMex<T>(variables: Record<string, unknown>, queryId: string, dataPath: string): Promise<T>;
}
/** Build a structured unsupported error for an out-of-scope surface. */
export declare const unsupportedError: (family: string, method: string, reason: string) => KernelError;
//# sourceMappingURL=iq.d.ts.map