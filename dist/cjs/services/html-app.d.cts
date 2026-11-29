/** Recorded budget: 960 KB, read as 1024-based (see the catalog fragment for the stated reading). */
export declare const HTML_APP_BUDGET_BYTES: number;
/** Recorded ceiling: 1 MB, read as 1024-based. Enforced, structured. */
export declare const HTML_APP_CEILING_BYTES: number;
export declare const HTML_APP_GUARD_DEFERRED_REASON = "visibility/storage guard enforcement rules not recorded in recon-1481 (family D-1481-G); declarations are shape-validated only";
export declare const MULTIPLAYER_TRANSPORT_DEFERRED_REASON = "no wss room/seat wire layout recorded in recon-1481 (family D-1481-G); the prelude is a local descriptor and opens no socket";
/** Local API cap for a seat index (own design, not a wire fact — see the fragment). */
export declare const MAX_MULTIPLAYER_SEAT = 1023;
export type HtmlAppVisibility = 'public' | 'unlisted' | 'private';
export interface HtmlAppStorageDeclaration {
    persistent: boolean;
    quotaBytes?: number;
}
export interface HtmlAppInput {
    html: string | Uint8Array;
    visibility?: HtmlAppVisibility;
    storage?: HtmlAppStorageDeclaration;
}
export interface HtmlAppValidation {
    sizeBytes: number;
    budgetBytes: number;
    ceilingBytes: number;
    /** False when the source is over the recorded budget but under the ceiling: accepted, with this flag as the explicit warning. */
    withinBudget: boolean;
    visibility?: HtmlAppVisibility;
    storageQuotaBytes?: number;
    /** Guard facets whose enforcement is not recorded and therefore not claimed here. */
    deferredGuards: readonly string[];
    deferredReason: string;
}
/**
 * Validate one HTML app against the recorded size facts. Over the
 * ceiling is a structured rejection ('htmlapp/size-ceiling-exceeded')
 * — the app is not truncated or partially accepted. Over the budget
 * but under the ceiling is accepted with withinBudget=false on the
 * result. Visibility/storage declarations are shape-validated and
 * echoed; their enforcement is listed under deferredGuards.
 */
export declare const validateHtmlApp: (input: unknown) => HtmlAppValidation;
/** Local reconnect schedule (own design, not a recorded fact): 500 ms doubling to a 30 s cap. */
export declare const MULTIPLAYER_RECONNECT_INITIAL_MS = 500;
export declare const MULTIPLAYER_RECONNECT_MAX_MS = 30000;
/**
 * Delay before reconnect attempt `attempt` (0-based): exponential
 * doubling from the initial delay, clamped at the cap. The attempt
 * is sanitized at the boundary — a non-finite or out-of-range attempt
 * is a structured rejection, never a silently huge timer value.
 */
export declare const multiplayerReconnectDelayMs: (attempt: unknown) => number;
export interface MultiplayerPreludeInput {
    roomId: string;
    seat?: number;
    url: string;
}
export interface MultiplayerPrelude {
    kind: 'html-multiplayer-prelude';
    roomId: string;
    seat?: number;
    /** The parsed wss url, normalised by the URL parser. */
    url: string;
    hostname: string;
    reconnect: {
        initialDelayMs: number;
        maxDelayMs: number;
    };
    /** The transport facet this prelude does not perform. */
    deferredTransport: string;
}
/**
 * Build the local multiplayer prelude descriptor: the wss url is
 * parsed first (wss only, no embedded credentials) and the room/seat
 * are sanitized, so a descriptor can never carry a url whose parse
 * reaches somewhere other than its string suggests. No socket is
 * opened — the recorded surface names the prelude, not its wire
 * layout, so transport stays deferred (see deferredTransport).
 */
export declare const buildMultiplayerPrelude: (input: unknown) => MultiplayerPrelude;
//# sourceMappingURL=html-app.d.ts.map