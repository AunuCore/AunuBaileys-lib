export declare const PAIRING_STATES: readonly ["idle", "connecting", "handshake", "awaiting-scan", "awaiting-code", "validating", "registered", "failed", "recovering", "closed"];
export type PairingState = (typeof PAIRING_STATES)[number];
export declare const PAIRING_EVENTS: readonly ["begin", "transport-open", "handshake-done", "scan-completed", "code-accepted", "validation-ok", "transport-lost", "attempt-failed", "attempts-exhausted", "retry", "reset", "challenge-reissued", "handshake-done-code", "close"];
export type PairingEvent = (typeof PAIRING_EVENTS)[number];
export interface PairingTransition {
    readonly from: PairingState;
    readonly event: PairingEvent;
    readonly to: PairingState;
    /** Why this edge exists — recovery semantics live here, not in call sites. */
    readonly note: string;
}
export declare const PAIRING_TRANSITIONS: readonly PairingTransition[];
/** Spec Bagian 10: at most 5 attempts per 10-minute window per creds identity. */
export declare const PAIRING_ATTEMPT_WINDOW_MS: number;
/** Spec Bagian 10: a QR challenge may be re-issued at most 6 times within one attempt. */
export declare const MAX_QR_CHALLENGE_REISSUES = 6;
/** Spec Bagian 10: a pairing code may be re-issued at most 3 times within one attempt. */
export declare const MAX_CODE_CHALLENGE_REISSUES = 3;
export interface PairingMachineOptions {
    /** Maximum consecutive failed attempts before attempts-exhausted applies. Default 5. */
    maxAttempts?: number;
    /** Length of the attempt window the budget is counted over. Default PAIRING_ATTEMPT_WINDOW_MS (spec Bagian 10). */
    attemptWindowMs?: number;
    /** Clock override, in milliseconds — tests drive the window shift with it instead of waiting. */
    now?: () => number;
}
/**
 * The persistent shape of the attempt window (spec Bagian 9/10): the
 * count plus the timestamp the running window started at. A snapshot is
 * all a restarted process needs to continue the same window — restart
 * neither resets the count nor extends the penalty past the window.
 */
export interface PairingAttemptWindow {
    attempts: number;
    /** Start of the running window, ms since epoch; 0 when no window is running. */
    windowStartedAt: number;
}
/**
 * The pairing state machine. Pure and synchronous: transport and UI layers
 * feed it events; it owns the state, the attempt counter, and a bounded
 * transition history.
 */
export declare class PairingMachine {
    private _state;
    private _attempts;
    private _windowStartedAt;
    private _qrReissues;
    private _codeReissues;
    /**
     * HB-1028 addendum 1: whether each channel has issued its
     * FIRST challenge within the current attempt. The first
     * issuance is not a reissue — spec Bagian 10 caps re-issues
     * (initial challenge + 6 QR reissues / 3 code reissues), so
     * counting the first emission against the cap stopped QR
     * cycling one challenge early.
     */
    private _qrIssued;
    private _codeIssued;
    private readonly history;
    private readonly maxAttempts;
    private readonly attemptWindowMs;
    private readonly now;
    constructor(options?: PairingMachineOptions);
    get state(): PairingState;
    get attempts(): number;
    /**
     * HB-721 addendum 6: charge one attempt against the
     * window WITHOUT a state transition — a pairing-code
     * request failure is a spent pairing attempt (spec
     * Bagian 10 budget) while the transport session stays
     * open and the machine stays in its awaiting state for
     * the host's next request. Returns true when this
     * charge spends the budget; the caller then drives the
     * machine to `failed` through the ordinary edges.
     */
    chargeAttempt(): boolean;
    /** QR challenges re-issued so far within the current attempt (spec Bagian 10 cap: MAX_QR_CHALLENGE_REISSUES). */
    get qrReissues(): number;
    /** Pairing codes re-issued so far within the current attempt (spec Bagian 10 cap: MAX_CODE_CHALLENGE_REISSUES). */
    get codeReissues(): number;
    /** Snapshot the running attempt window for persistence across restarts (spec Bagian 9). */
    snapshotAttemptWindow(): PairingAttemptWindow;
    /**
     * Restore a window snapshot taken by another instance (a restarted
     * process). A snapshot whose window has already shifted restores as
     * a fresh budget; one whose budget is spent restores a fresh machine
     * straight into `failed`, so the cooldown survives the restart
     * instead of silently re-arming.
     */
    restoreAttemptWindow(snapshot: PairingAttemptWindow): void;
    /**
     * Spec Bagian 10: once the stored window start is a full window in
     * the past, the window has shifted — the count resets and `failed`
     * stops being a latch. Runs at every observation point so no timer
     * is needed to shift the window.
     */
    private pruneWindow;
    private clearWindow;
    private clearReissues;
    get transitions(): readonly {
        from: PairingState;
        event: PairingEvent;
        to: PairingState;
    }[];
    can(event: PairingEvent): boolean;
    /**
     * Charge one challenge emission against the named channel's
     * per-attempt reissue budget (spec Bagian 10: initial + 6 QR /
     * initial + 3 code). The first emission of an attempt arms the
     * channel without spending budget (HB-1028 addendum 1); a spent
     * budget throws `challenge-reissue-exhausted` and charges
     * nothing. Charging is kind-explicit so the pairing-code
     * issuance gate can charge the code budget even when a
     * pairingState listener has already switched the machine back
     * to the scan channel (HB-609 addendum 120).
     */
    chargeChallengeReissue(kind: 'qr' | 'code', observedNow?: number): void;
    /**
     * Refund the most recent charge on the named channel: the
     * budget counts emissions, so an issuance the server
     * definitively refused (rate-limited, malformed answer)
     * emitted nothing and must not spend it — otherwise repeated
     * refusals wedge the attempt in its awaiting state with the
     * budget spent and no attempt charge ever landing
     * (HB-609 addendum 120 vs HB-1028 addendum 2). Refunding an
     * arming emission un-arms the channel; refunding with nothing
     * charged is a no-op.
     */
    refundChallengeReissue(kind: 'qr' | 'code'): void;
    /**
     * Apply an event. Illegal transitions throw a descriptive SessionError.
     * 'attempt-failed' increments the counter; once the budget is spent the
     * machine reports `attemptsExhausted` so the caller dispatches the
     * dedicated event instead of retrying forever — from `failed`, where
     * that event is illegal, a spent-budget retry instead points at
     * reset or the attempt window shifting (HB-721 addendum 5).
     */
    dispatch(event: PairingEvent, options?: {
        chargeAttempt?: boolean;
    }): {
        state: PairingState;
        attemptsExhausted: boolean;
    };
}
//# sourceMappingURL=pairing.d.ts.map