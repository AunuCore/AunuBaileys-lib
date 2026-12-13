import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/node.js';
import { KernelError } from '../kernel/errors.js';
/**
 * The server address most iq namespaces are addressed to.
 * HB-1035 addendum 14: the canonical spelling is the bare
 * domain 's.whatsapp.net', which the encoder writes as the
 * single dictionary token (0x03) — the byte form the recorded
 * healthy flow emits for server-bound iq `to` (byte-compared
 * against the healthy flight ping in the addendum-14 dive).
 * Addenda 4/5 had aligned the other way (the JID-pair form
 * '@s.whatsapp.net') on a misread of the encoder's output;
 * the dive's byte comparison refuted it: the healthy encoder
 * emits the token, this tree emitted the JID pair. Inbound
 * stanzas still decode `from` as the JID-pair spelling, and
 * response binding strips '@' on both sides, so the two
 * spellings bind to each other.
 */
export declare const SERVER_JID = "s.whatsapp.net";
/** True for the server address in either spelling ('s.whatsapp.net' canonical, '@s.whatsapp.net' as inbound JID pairs decode) — HB-1029, HB-1035 addendum 14. */
export declare const isServerJid: (value: unknown) => boolean;
/** The group server address used by group-level iq addressing — the bare domain, encoded as its dictionary token like SERVER_JID (HB-1035 addendum 14). */
export declare const GROUP_SERVER_JID = "g.us";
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