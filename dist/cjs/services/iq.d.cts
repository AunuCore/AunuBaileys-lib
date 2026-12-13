import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/node.js';
import { KernelError } from '../kernel/errors.js';
/** The server JID most iq namespaces are addressed to (wire fact: the recorded flow addresses server iqs to the JID-pair form '@s.whatsapp.net' — an empty user on the server domain — and inbound results decode `from` the same way. HB-1035 addendum 4: the bare spelling 's.whatsapp.net' encoded as a plain token instead of a JID pair, and the w:p ping addressed that way went unanswered in two field captures while JID-pair-addressed housekeeping resolved). */
export declare const SERVER_JID = "@s.whatsapp.net";
/** True for the server JID in either spelling ('@s.whatsapp.net' canonical, 's.whatsapp.net' as some callers/fixtures still write it) — HB-1029. */
export declare const isServerJid: (value: unknown) => boolean;
/** The group server JID used by group-level iq addressing (wire fact). */
export declare const GROUP_SERVER_JID = "@g.us";
export declare const MAX_IDENTIFIER_LENGTH = 256;
export declare const isCleanIdentifier: (value: unknown) => value is string;
/**
 * HB-982 addendum 8 / HB-1004 addendum 60: the child helpers used to
 * filter the WHOLE content array (re-reading node.content and every
 * entry's tag) before callers sliced to their cap, and childOf
 * rescanned from zero per tag — a 100k-participant group node cost
 * ~20 full scans in one parse. Content is snapshotted once, entries
 * are walked directly, and a cap stops the walk as soon as it is
 * filled. iterateChildren yields each guarded entry with its tag
 * read exactly once, for single-pass parsers.
 */
export declare function iterateChildren(node: BinaryNode | undefined): Generator<{
    tag: string;
    node: BinaryNode;
}>;
/** Children of a node (at most cap), or an empty list when the node carries none. */
export declare const childrenOf: (node: BinaryNode | undefined, cap?: number) => BinaryNode[];
/** First child with the given tag, guarded; stops at the match. */
export declare const childOf: (node: BinaryNode | undefined, tag: string) => BinaryNode | undefined;
/** All children with the given tag (at most cap), guarded. */
export declare const childrenNamed: (node: BinaryNode | undefined, tag: string, cap?: number) => BinaryNode[];
/** Text payload of a node: string content, or UTF-8 decoded bytes. */
export declare const textOf: (node: BinaryNode | undefined) => string | undefined;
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
    constructor(port: SessionPort);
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