export interface BugLogEntry {
    method: string;
    /** Argument summary, truncated to the recorded 60 characters. */
    argsSummary: string;
    /** The error's `code` (string) or numeric status, when it carries one. */
    statusCode?: string | number;
    message: string;
    stack?: string;
    at: number;
}
export interface BugLogsOptions {
    /** Sink for one formatted line per failure; defaults to console.error. */
    sink?: (line: string, entry: BugLogEntry) => void;
    /** Include stacks in entries (and lines). Default false. */
    includeStack?: boolean;
    /** Record decrypt-failure style methods. Default true (recorded donor default). */
    decryptFailures?: boolean;
    /** Record connection-error style methods. Default true (recorded donor default). */
    connectionErrors?: boolean;
    /** Injectable clock for entry timestamps. */
    now?: () => number;
}
export interface BugLogsController {
    /** The wrapped target: same shape, with failures observed. */
    target: Record<string, unknown>;
    /** The most recent failures, oldest first, capped at MAX_BUG_LOG_ENTRIES. */
    recent(): BugLogEntry[];
    setEnabled(enabled: boolean): void;
    isEnabled(): boolean;
    readonly decryptFailures: boolean;
    readonly connectionErrors: boolean;
}
/** Recorded ring-buffer bound (D-1741-A). */
export declare const MAX_BUG_LOG_ENTRIES = 50;
/**
 * Wrap a socket-like object's public function properties with the
 * BugLogs observer (D-1741-A). Non-function properties pass through
 * untouched; the wrapper preserves `this`, return values and —
 * critically — the original error, which is rethrown as-is after
 * being recorded.
 */
export declare const createBugLogs: <T extends Record<string, unknown>>(target: T, options?: BugLogsOptions) => BugLogsController;
//# sourceMappingURL=bug-logs.d.ts.map