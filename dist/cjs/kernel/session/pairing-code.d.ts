import type { BinaryNode } from '../codec/node.js';
import { SessionError } from '../errors.js';
import { type Credentials } from './creds.js';
/** Recorded fact: a pairing reference stays valid for 180 s after issue. */
export declare const PAIRING_REF_TTL_MS = 180000;
/** Recorded fact: validation keeps a 30 s grace window past the TTL. */
export declare const PAIRING_REF_GRACE_MS = 30000;
/** Recorded fact: a pairing code is exactly 8 characters from the pairing alphabet below. */
export declare const PAIRING_CODE_LENGTH = 8;
/** Recorded fact: the companion-finish handler tries at most 3 times per pending pairing. */
export declare const MAX_COMPANION_FINISH_ATTEMPTS = 3;
/** Recorded fact: the configurable pairing timeout is bounded to 30–180 s. */
export declare const MIN_PAIRING_CODE_TIMEOUT_MS = 30000;
export declare const MAX_PAIRING_CODE_TIMEOUT_MS = 180000;
/** Local default inside the recorded range, used when the host configures none. */
export declare const DEFAULT_PAIRING_CODE_TIMEOUT_MS = 120000;
/**
 * Bound on credential-save awaits on the pairing path (HB-685 facet
 * P3): the pairing TTL above is far too long for a save race, so
 * saves race this shorter budget instead. The client wires its own
 * credential-store budget here; direct users get the same 10 s
 * default the client uses for store reads.
 */
export declare const DEFAULT_PAIRING_CODE_SAVE_TIMEOUT_MS = 10000;
/** Clamp a host-supplied pairing timeout into the recorded 30–180 s range; non-finite input degrades to the default. */
export declare const sanitizePairingCodeTimeoutMs: (value: number | undefined) => number;
/** Structured 409: the account is already registered, or a pairing-code request is already pending. */
export declare class PairingConflictError extends SessionError {
    readonly status = 409;
    constructor(message: string, context?: Record<string, unknown>);
}
/** Structured 429 from the node-error classifier: never auto-retried by this layer. */
export declare class PairingRateLimitError extends SessionError {
    readonly status = 429;
    readonly isRateLimited = true;
    readonly retryable = false;
    readonly retryAfterMs: number | undefined;
    constructor(retryAfterMsInput: number | undefined, message?: string);
}
/**
 * The single phone normalization point for the pairing-code channel
 * (recorded fact): the result is 6–15 digits and never starts with 0.
 * Formatting characters (spaces, dashes, parentheses, one leading '+')
 * are stripped before the shape check; anything else is a structured
 * rejection, never a silent coercion.
 */
export declare const normalizePairingPhone: (input: unknown) => string;
/**
 * A caller-supplied custom code is exactly 8 characters from the
 * pairing alphabet (HB-906). Membership is checked case-folded —
 * Crockford decoding is case-insensitive, so a lowercase spelling
 * of an alphabet letter is the same symbol — and the caller's
 * spelling is returned unchanged; the excluded symbols (0, I, O,
 * U, in either case) are refused, because the server cannot
 * decode them.
 */
export declare const validatePairingCustomCode: (input: unknown) => string;
/** Mint a code satisfying the same recorded shape as a validated custom code. */
export declare const generatePairingCode: () => string;
export type PairingRefInput = Uint8Array | string;
/** Byte-exact ref comparison; different lengths or shapes never compare equal. */
export declare const pairingRefsEqual: (a: PairingRefInput | undefined, b: PairingRefInput | undefined) => boolean;
/**
 * Recorded-fact ref validation: the candidate must be byte-identical to
 * the expected ref (compared with Buffer equality) and the ref must
 * still be inside its 180 s TTL plus the 30 s grace window, measured
 * from `generatedAt`. A ref from the future is not valid either.
 */
export declare const isValidPairingRef: (candidate: PairingRefInput | undefined, expected: PairingRefInput | undefined, generatedAt: number, nowMs: number) => boolean;
/**
 * The recorded companion-hello stanza: an iq carrying a
 * `link_code_companion_reg` node at stage `companion_hello`, whose
 * pairing nonce is exactly ONE NUL byte — not the ASCII character '0'.
 * The child layout below the stage node (nonce/phone/code/ephemeral
 * carriers) is PARTIAL: the record fixes the stage node and the nonce
 * bytes, not the sibling carriers, so they are kept minimal and named
 * plainly.
 */
export declare const buildPairingCompanionHelloNode: (input: {
    phone: string;
    code: string;
    ephemeralPublicKey: Uint8Array;
}) => BinaryNode;
/**
 * Pull the pairing reference out of a companion-reg response: the bytes
 * of a `ref` child under the `link_code_companion_reg` node, or that
 * node's own byte/string content when it carries the ref directly.
 * Any other shape yields undefined — the caller treats a missing ref
 * as a failed request, never as an empty-but-usable ref.
 */
export declare const extractPairingReference: (node: BinaryNode | undefined) => Buffer | undefined;
/**
 * The companion-finish stanza (PARTIAL sub-shape: the record fixes the
 * stage name and that the ref sent is the one returned by the
 * companion-hello query, not the notification echo). Carries exactly
 * that stored ref at stage `companion_finish`.
 */
export declare const buildCompanionFinishNode: (ref: PairingRefInput) => BinaryNode;
/**
 * The single classifier for server node errors on the pairing path —
 * and for error nodes generally. Recorded facts: a stanza code of 429
 * or the text `rate-overlimit` classifies as a structured 429 carrying
 * isRateLimited, retryable:false, and retryAfterMs (from
 * `retry_after_ms`, or `retry_after` seconds converted to ms). Any
 * other coded/text error becomes a structured 'session/node-error'
 * carrying the stanza's own code and text. No error shape → undefined.
 */
export declare const classifyNodeError: (input: unknown) => SessionError | undefined;
/**
 * True when credentials carry ANY provisional pairing-code marker.
 * The provisional `me` written by a pairing-code request is a
 * placeholder the server has never acknowledged, so creds carrying a
 * marker must never be read as a registration (HB-611): registration
 * is proven only by a `me` with no marker beside it — the pair-success
 * completion path replaces the whole creds object, markers included,
 * and QR-flow registrations never carry markers at all.
 */
export declare const hasProvisionalPairingMarkers: (creds: Credentials) => boolean;
/** The slice of the session port the pairing-code channel needs. */
export interface PairingCodePort {
    query(node: BinaryNode, timeoutMs?: number): Promise<BinaryNode>;
    sendNode(node: BinaryNode): void;
}
/** How the manager reads and rolls back the client's credential state. */
export interface PairingCodeCredsHost {
    getCreds(): Credentials | undefined;
    setCreds(creds: Credentials | undefined): void;
    saveCreds(creds: Credentials): Promise<void>;
    isRegistered(): boolean;
    /** HB-1050 addendum 2: called after a rollback's restored set has been persisted, so the host can announce the set that now stands. */
    onCredsRestored?: (creds: Credentials) => void;
    /**
     * HB-1028 addendum 2: called once per request that is
     * about to put its companion-hello query on the wire,
     * after the provisional set is staged. The host counts
     * the issuance against its per-attempt reissue budget
     * here and refuses structured when the budget is spent
     * — the refusal rolls the provisional set back and no
     * query leaves. Local refusals before this point
     * (cooldown, pending, registered) never reach it and
     * spend nothing.
     */
    onCodeIssuing?: () => void;
    /**
     * Called when an issuance that passed the onCodeIssuing gate
     * births no pending pairing — a definitive server refusal
     * (a classified error reply, thrown or returned, or an
     * answer with no usable pairing reference), a query
     * timeout or transport failure, or a local staging,
     * clock, save, or timer failure (HB-1028 addendum 3):
     * no code stands emitted for this attempt, so the host
     * refunds the budget charge the gate made. Transport throws
     * (server state unknown), host cancellation, and intervening
     * registration do not call it — an emission may have landed.
     */
    onCodeIssuanceRefused?: () => void;
}
export interface PairingCodeManagerOptions {
    port: PairingCodePort;
    host: PairingCodeCredsHost;
    /** Clamped by the manager into the recorded 30–180 s range (HB-547 add. 1); callers may pass a raw value. */
    timeoutMs?: number;
    /** Bound on credential-save awaits (HB-685 P3); sanitized to a positive finite value, default 10 s. */
    saveTimeoutMs?: number;
    now?: () => number;
    /** Timer injection for tests; defaults to the platform timers. The manager owns every timer it arms and clears it on settle/dispose. */
    setTimer?: (fn: () => void, ms: number) => unknown;
    clearTimer?: (handle: unknown) => void;
}
export declare class PairingCodeManager {
    private readonly port;
    private readonly host;
    private readonly timeoutMs;
    private readonly saveTimeoutMs;
    private readonly now;
    private readonly setTimer;
    private readonly clearTimer;
    private pending;
    /** Set synchronously at request entry, cleared when the request settles: the pending state only exists after the server answers, so without this flag two concurrent requests both pass the pending check (HB-628). */
    private requestInFlight;
    /** Set by cancelPairingCode() while a request is still in flight (HB-677): the pending state does not exist yet at that point, so there is nothing to roll back yet — the flag is what the in-flight request checks before it may create the pending state. Cleared at the next request's entry. */
    private requestCancelled;
    /** HB-721 addendum 7: the rollback a pairing reset kicked off — tracked so the next request (and dispose) waits for the reset attempt's snapshot restore instead of racing it. */
    private resetRollback;
    /** The in-flight request's own promise, tracked so dispose() can await its rollback before returning (HB-731 / HB-677 add. 2). */
    private inFlightRequest;
    /** HB-948 addendum 10: the running expiry pass, tracked so dispose() can join it — an untracked expiry's post-rollback repair save landed after dispose() resolved. */
    private expiryInFlight;
    /** HB-721 addendum 6: monotonic ms until which a classified 429 cooldown refuses new requests locally, before any query leaves (fix1342: the deadline is performance.now()-based — a wall-clock jump must neither kill the cooldown into hammering nor stretch it past the server's retryAfter). */
    private rateLimitCooldownMonoUntil;
    /** Wall-clock companion of the monotonic cooldown deadline: a wall reading landing just past it is observed passage and expires the cooldown; landing far past it is a clock correction the monotonic deadline overrules (CLOCK_CORRECTION_OVERSHOOT_MS). */
    private rateLimitCooldownWallUntil;
    /** HB-721 addendum 8: a classified 429 whose arming clock read threw — the retryAfterMs awaiting the first answering clock read to arm the cooldown deadline. While set, the gate refuses locally (fail closed). */
    private rateLimitCooldownPendingMs;
    /** HB-731 add. 1: set by dispose(); a disposed manager refuses new pairing-code requests instead of rolling a fresh snapshot back over a successor's credentials. */
    private closed;
    /**
     * Serializes the UNDERLYING store saves in issue order (HB-958):
     * an expiry rollback save that is merely slow (inside its budget,
     * so no timeout repair applies) must not land after the NEXT
     * request's provisional save and diverge the store from memory.
     * The chain never rejects.
     */
    private saveChain;
    /**
     * The underlying store saves currently in flight (HB-948 family):
     * a save that lost its timeout race — or a fire-and-forget repair
     * save — keeps writing in the background, and dispose() must not
     * return while any of them can still land over a successor's
     * credentials in a shared store. dispose() awaits this set to
     * quiescence, mirroring how it already awaits the in-flight
     * request's rollback (HB-731).
     *
     * HB-948 addendum 9: retention is capped. A save whose
     * host never settles used to stay tracked forever,
     * holding its full credentials snapshot (private keys
     * included) in the repair closure — repeated requests
     * against a dead store grew the set without bound, and
     * dispose() paid one save budget per retained save in
     * sequence. Only the newest saves need repair tracking
     * (the chain serializes writes, so the newest save's
     * late-settle repair is the one that converges the
     * store); past the cap the oldest tracked save is
     * released — its snapshot reference drops and its late
     * settlement repairs nothing. The map value is that
     * release.
     */
    private readonly savesInFlight;
    constructor(options: PairingCodeManagerOptions);
    get hasPendingPairing(): boolean;
    /**
     * HB-676 addendum 103: the creds host is a host injection —
     * a synchronous throw from isRegistered/getCreds/setCreds
     * used to escape requestPairingCode raw, and a setCreds
     * failure at the withRef staging stranded the provisional
     * credentials (staged, no pending record, no expiry, no
     * rollback). Every synchronous host call on the request
     * path runs through here: a structured SessionError passes
     * through, anything else becomes this boundary's verdict,
     * and the call sites below roll the provisional set back
     * on any failure after staging.
     */
    private callHostSync;
    private hostIsRegistered;
    private hostGetCreds;
    private hostSetCreds;
    /** HB-1028 addendum 2: run the host's issuance gate — a structured refusal (the reissue budget spent) passes through with its identity; any other host throw takes the boundary verdict. */
    private hostOnCodeIssuing;
    /** Refund the gate's budget charge after a definitive server refusal. A host throw here must not replace the refusal being surfaced, so it is contained. */
    private hostOnCodeIssuanceRefused;
    /**
     * HB-676 addendum 103: the registration probe at a
     * post-staging gate — a host read failing there must
     * roll the provisional set back before the structured
     * failure surfaces, exactly like a query/save failure.
     */
    private registrationIntervenedOrRollback;
    /**
     * The injected clock, hardened (HB-676 addendum 10): the
     * constructor can only typeof-check the clock — one that throws
     * when CALLED surfaces here as a structured SessionError instead
     * of the raw host error, and a non-finite reading degrades to
     * the wall clock, the PairingMachine boundary pattern
     * (HB-676 addendum 4).
     */
    private nowOrThrow;
    /** The pending code, exposed only after the server returned a ref (the pending state exists only from that moment). */
    get pendingCode(): string | undefined;
    get companionFinishAttempts(): number;
    get lastCompanionFinishError(): string | undefined;
    /**
     * Request a pairing code for `phoneInput`. The code is returned —
     * and the pending state created — only after the server answers the
     * companion-hello query with a pairing reference; every failure
     * before that point rolls the provisional credentials back from the
     * pre-request snapshot and leaves no pending state behind.
     */
    requestPairingCode(phoneInput: unknown, customCode?: unknown): Promise<string>;
    private requestPairingCodeGated;
    private noteRateLimit;
    /**
     * HB-1043 addendum 9: the companion-hello query races the
     * manager's own timeout — timeoutMs used to be forwarded
     * to the port and trusted, so a port ignoring it hung the
     * request (and dispose, which awaits it) forever and the
     * snapshot rollback never ran. The timer is the manager's
     * injected one, cleared on settle; a timeout rejects
     * structured and the caller's rollback proceeds.
     */
    private queryBounded;
    /**
     * HB-677 addendum 4: refuse a request the host has
     * already cancelled or disposed. The gate in
     * requestPairingCodeGated checks once, before the
     * cooldown clock reads and the host callbacks of the
     * request itself — a cancel reentering from getCreds,
     * or a dispose reentering from the cooldown clock,
     * only set flags this path never re-read before
     * staging and querying, so the companion-hello left
     * for a request already pronounced dead.
     */
    private assertRequestLive;
    private performRequestPairingCode;
    /** Cancel the pending pairing-code request, rolling the provisional credentials back from the snapshot. Returns false when nothing was pending. */
    cancelPairingCode(): Promise<boolean>;
    /**
     * HB-721 addendum 7: the pairing machine was reset — the
     * pending code of the reset attempt ends here, with its
     * rollback, instead of surviving into the next attempt
     * (its expiry timer rolling the old snapshot over the
     * new attempt, its pending record refusing the new
     * request as a conflict). The detach is synchronous —
     * no pending state outlives the reset — and the rollback
     * is tracked for the next request and dispose to await.
     * An in-flight request is flagged cancelled, the
     * cancelPairingCode shape: it rolls back and refuses
     * when the server answers.
     */
    resetPendingPairing(): void;
    /** Pairing completed through the normal completion path: the pending state ends without rollback. */
    markPairingCompleted(): void;
    /**
     * Client shutdown: a still-pending pairing is cancelled with
     * rollback, and its timer is cleared. A request still IN FLIGHT is
     * awaited until its own rollback settles (HB-731 / HB-677 add. 2):
     * flagging the cancellation and returning at once would let the
     * rollback save land after shutdown — and overwrite whatever a
     * successor client already stored in a shared store. The request's
     * rejection is its caller's to observe; dispose only waits for the
     * rollback inside it to finish.
     */
    dispose(): Promise<void>;
    /**
     * Route one incoming stanza through the companion handler. Recorded
     * facts: only stage `primary_hello` triggers a `companion_finish`;
     * the ref is validated and the ref actually sent is the one stored
     * from the companion-hello response — never the notification echo;
     * at most 3 finish attempts; concurrent triggers are deduplicated
     * while a finish is in flight; the finish runs in the background so
     * the caller (the notification route, and its ACK) is never blocked
     * by it; and `registered` is NOT set here — registration waits for
     * the pair-success completion path.
     *
     * Returns true when a finish was started.
     */
    handleLinkCodeNotification(node: BinaryNode): boolean;
    /**
     * HB-948 addendum 10: run one expiry pass under
     * tracking — expirePending guards each of its own
     * steps (HB-841), and the catch is the final
     * guarantee that nothing escapes the timer callback
     * as an unhandled rejection; the tracked promise is
     * what dispose() joins.
     */
    private trackExpiry;
    private expirePending;
    private clearPending;
    /**
     * Race one credential-save against the save timeout (HB-685
     * facet P3): a host saveCreds that never settles must not wedge
     * the pairing path — cancel/dispose/end all await rollbackTo,
     * and the provisional persist awaits the save directly. On
     * timeout the save fails with a structured error; the timer is
     * owned here via the injected timers and always cleared, so a
     * late settlement can never surface as an orphan rejection.
     */
    private saveCredsBounded;
    /**
     * HB-924 add. 1 repair: a timed-out save landed late.
     * Re-persist the host's live credentials so the store matches
     * memory again. Skipped when this manager is disposed, when
     * the host has no credentials, and when the late write
     * already carries the live content in full. HB-924 addendum
     * 2: the comparison is full snapshot equality, not identity
     * alone — a late snapshot differing only in a session-sync
     * mark still regressed the store. The equality itself bounds
     * the repair chain (a repair landing identical to live draws
     * no further repair), so no already-repaired reference guard
     * stands in front of a second, distinct late landing.
     */
    private repairStoreAfterLateSave;
    /**
     * Roll back to the pre-request snapshot UNLESS a registration
     * has intervened since the request started (HB-819): a QR
     * pairing that completed while this request was in flight
     * replaced the credentials with server-issued ones, and
     * restoring the snapshot over them — in memory or in the
     * store — would strip a live registration. Mirrors the guard
     * expirePending carries (HB-750 add. 2). HB-676 addendum
     * 103: a probe whose host read throws proves no
     * registration, so the rollback is still owed — the probe
     * failure is absorbed here (the failure gate's own
     * structured error stands) instead of escaping raw and
     * stranding the provisional set this rollback exists to
     * clear.
     */
    private rollbackUnlessRegistered;
    /** Persist the live credentials back over a store a racing save overwrote; best-effort (HB-819 add. 1). */
    private repairStoreWithLiveCreds;
    /**
     * Did a registration replace the credentials this request
     * staged, while the request was awaiting something (HB-819)?
     * The evidence is the request's own staging record, NOT the
     * host's isRegistered(): a host may answer that from a bare
     * `me !== undefined` check, and the staged provisional set
     * carries a `me` of its own — so a naive host reports
     * "registered" for the very credentials this request just
     * staged, and an isRegistered()-based gate would refuse every
     * request for such a host (the fixr2 HB-611-addendum rig
     * caught exactly this). An intervening registration replaces
     * the whole creds object, markers included — so the live set
     * is foreign exactly when it no longer carries this request's
     * pairing code AND it looks registered (a `me` with no
     * provisional marker beside it). Anything else — the staged
     * set intact, or no live creds at all — is not an
     * intervention, and the request proceeds / rolls back as
     * before.
     */
    private registrationIntervened;
    /**
     * Rollback is always a whole-snapshot restore (invariant B): the
     * in-memory creds are replaced by the snapshot and the snapshot is
     * persisted again. A persistence failure during rollback is
     * swallowed — rollback runs from expiry/cancel/shutdown paths that
     * must not throw into timers or close handling; the in-memory
     * restore has already happened. A never-settling save is bounded
     * by saveCredsBounded, so rollback itself always settles (HB-685
     * P3): its timeout failure is swallowed exactly like any other
     * persistence failure.
     */
    /**
     * HB-1050 addendum 4: the snapshot a rollback restores.
     * The pre-request snapshot predates any advSecretKey
     * the QR channel minted and persisted while the code
     * was pending — restoring it verbatim stripped the mint
     * out from under an already-issued (possibly scanned)
     * QR, whose device-identity verification then failed
     * against the live set forever. The adv secret is
     * identity material, not provisional pairing state: a
     * live mint the snapshot lacks rides the restore. A
     * live set that cannot be read or whose adv the creds
     * boundary refuses falls back to the plain snapshot.
     */
    private rollbackSnapshot;
    private rollbackTo;
}
//# sourceMappingURL=pairing-code.d.ts.map