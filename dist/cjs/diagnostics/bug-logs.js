"use strict";
// BugLogs (D-1741-A) — a per-method error-printing wrapper for a
// socket-like object, recorded from the donor surface: wrapping a
// target's public methods so every rejection/throw is reported
// (method name, a 60-char argument summary, the error's status code
// and optionally its stack), kept in a 50-entry ring buffer, with a
// runtime on/off controller. The wrapped error is ALWAYS rethrown
// unchanged — the wrapper observes, it never alters behaviour.
Object.defineProperty(exports, "__esModule", { value: true });
exports.createBugLogs = exports.MAX_BUG_LOG_ENTRIES = void 0;
/** Recorded ring-buffer bound (D-1741-A). */
exports.MAX_BUG_LOG_ENTRIES = 50;
const ARGS_SUMMARY_LIMIT = 60;
const summarizeArgs = (args) => {
    let text;
    try {
        text = args
            .map((arg) => {
            if (typeof arg === 'string') {
                return arg;
            }
            if (arg instanceof Uint8Array) {
                return `<bytes ${arg.length}>`;
            }
            try {
                return JSON.stringify(arg) ?? String(arg);
            }
            catch {
                return String(arg);
            }
        })
            .join(', ');
    }
    catch {
        text = '<unprintable args>';
    }
    return text.length > ARGS_SUMMARY_LIMIT ? `${text.slice(0, ARGS_SUMMARY_LIMIT)}…` : text;
};
const statusCodeOf = (error) => {
    if (error !== null && typeof error === 'object') {
        const record = error;
        if (typeof record['code'] === 'string' || typeof record['code'] === 'number') {
            return record['code'];
        }
        if (typeof record['status'] === 'number') {
            return record['status'];
        }
        const data = record['data'];
        if (data !== null && typeof data === 'object' && typeof data['status'] === 'number') {
            return data['status'];
        }
    }
    return undefined;
};
/**
 * Wrap a socket-like object's public function properties with the
 * BugLogs observer (D-1741-A). Non-function properties pass through
 * untouched; the wrapper preserves `this`, return values and —
 * critically — the original error, which is rethrown as-is after
 * being recorded.
 */
const createBugLogs = (target, options) => {
    const sink = options?.sink ?? ((line) => console.error(line));
    const includeStack = options?.includeStack === true;
    const now = options?.now ?? Date.now;
    const entries = [];
    let enabled = true;
    const record = (method, args, error) => {
        if (!enabled) {
            return;
        }
        const entry = {
            method,
            argsSummary: summarizeArgs(args),
            message: error instanceof Error ? error.message : String(error),
            at: now()
        };
        const statusCode = statusCodeOf(error);
        if (statusCode !== undefined) {
            entry.statusCode = statusCode;
        }
        if (includeStack && error instanceof Error && typeof error.stack === 'string') {
            entry.stack = error.stack;
        }
        entries.push(entry);
        if (entries.length > exports.MAX_BUG_LOG_ENTRIES) {
            entries.splice(0, entries.length - exports.MAX_BUG_LOG_ENTRIES);
        }
        sink(`[BugLogs] ${method}(${entry.argsSummary}) failed${statusCode !== undefined ? ` [${String(statusCode)}]` : ''}: ${entry.message}`, entry);
    };
    const wrapped = {};
    for (const [key, value] of Object.entries(target)) {
        if (typeof value !== 'function') {
            wrapped[key] = value;
            continue;
        }
        const fn = value;
        wrapped[key] = function (...args) {
            let result;
            try {
                result = fn.apply(this === wrapped ? target : this, args);
            }
            catch (error) {
                record(key, args, error);
                throw error;
            }
            if (result instanceof Promise) {
                return result.catch((error) => {
                    record(key, args, error);
                    throw error;
                });
            }
            return result;
        };
    }
    return {
        target: wrapped,
        recent: () => [...entries],
        setEnabled: (value) => {
            enabled = value === true;
        },
        isEnabled: () => enabled,
        decryptFailures: options?.decryptFailures !== false,
        connectionErrors: options?.connectionErrors !== false
    };
};
exports.createBugLogs = createBugLogs;
//# sourceMappingURL=bug-logs.js.map