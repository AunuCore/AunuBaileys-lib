// BugLogs (D-1741-A) — a per-method error-printing wrapper for a
// socket-like object, recorded from the donor surface: wrapping a
// target's public methods so every rejection/throw is reported
// (method name, a 60-char argument summary, the error's status code
// and optionally its stack), kept in a 50-entry ring buffer, with a
// runtime on/off controller. The wrapped error is ALWAYS rethrown
// unchanged — the wrapper observes, it never alters behaviour.

export interface BugLogEntry {
	method: string
	/** Argument summary, truncated to the recorded 60 characters. */
	argsSummary: string
	/** The error's `code` (string) or numeric status, when it carries one. */
	statusCode?: string | number
	message: string
	stack?: string
	at: number
}

export interface BugLogsOptions {
	/** Sink for one formatted line per failure; defaults to console.error. */
	sink?: (line: string, entry: BugLogEntry) => void
	/** Include stacks in entries (and lines). Default false. */
	includeStack?: boolean
	/** Record decrypt-failure style methods. Default true (recorded donor default). */
	decryptFailures?: boolean
	/** Record connection-error style methods. Default true (recorded donor default). */
	connectionErrors?: boolean
	/** Injectable clock for entry timestamps. */
	now?: () => number
}

export interface BugLogsController {
	/** The wrapped target: same shape, with failures observed. */
	target: Record<string, unknown>
	/** The most recent failures, oldest first, capped at MAX_BUG_LOG_ENTRIES. */
	recent(): BugLogEntry[]
	setEnabled(enabled: boolean): void
	isEnabled(): boolean
	readonly decryptFailures: boolean
	readonly connectionErrors: boolean
}

/** Recorded ring-buffer bound (D-1741-A). */
export const MAX_BUG_LOG_ENTRIES = 50

const ARGS_SUMMARY_LIMIT = 60

const summarizeArgs = (args: unknown[]): string => {
	let text: string
	try {
		text = args
			.map((arg) => {
				if (typeof arg === 'string') {
					return arg
				}

				if (arg instanceof Uint8Array) {
					return `<bytes ${arg.length}>`
				}

				try {
					return JSON.stringify(arg) ?? String(arg)
				} catch {
					return String(arg)
				}
			})
			.join(', ')
	} catch {
		text = '<unprintable args>'
	}

	return text.length > ARGS_SUMMARY_LIMIT ? `${text.slice(0, ARGS_SUMMARY_LIMIT)}…` : text
}

const statusCodeOf = (error: unknown): string | number | undefined => {
	if (error !== null && typeof error === 'object') {
		const record = error as Record<string, unknown>
		if (typeof record['code'] === 'string' || typeof record['code'] === 'number') {
			return record['code']
		}

		if (typeof record['status'] === 'number') {
			return record['status']
		}

		const data = record['data']
		if (data !== null && typeof data === 'object' && typeof (data as Record<string, unknown>)['status'] === 'number') {
			return (data as Record<string, unknown>)['status'] as number
		}
	}

	return undefined
}

/**
 * Wrap a socket-like object's public function properties with the
 * BugLogs observer (D-1741-A). Non-function properties pass through
 * untouched; the wrapper preserves `this`, return values and —
 * critically — the original error, which is rethrown as-is after
 * being recorded.
 */
export const createBugLogs = <T extends Record<string, unknown>>(target: T, options?: BugLogsOptions): BugLogsController => {
	const sink = options?.sink ?? ((line: string): void => console.error(line))
	const includeStack = options?.includeStack === true
	const now = options?.now ?? Date.now
	const entries: BugLogEntry[] = []
	let enabled = true

	const record = (method: string, args: unknown[], error: unknown): void => {
		if (!enabled) {
			return
		}

		const entry: BugLogEntry = {
			method,
			argsSummary: summarizeArgs(args),
			message: error instanceof Error ? error.message : String(error),
			at: now()
		}
		const statusCode = statusCodeOf(error)
		if (statusCode !== undefined) {
			entry.statusCode = statusCode
		}

		if (includeStack && error instanceof Error && typeof error.stack === 'string') {
			entry.stack = error.stack
		}

		entries.push(entry)
		if (entries.length > MAX_BUG_LOG_ENTRIES) {
			entries.splice(0, entries.length - MAX_BUG_LOG_ENTRIES)
		}

		sink(
			`[BugLogs] ${method}(${entry.argsSummary}) failed${statusCode !== undefined ? ` [${String(statusCode)}]` : ''}: ${entry.message}`,
			entry
		)
	}

	const wrapped: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(target)) {
		if (typeof value !== 'function') {
			wrapped[key] = value
			continue
		}

		const fn = value as (...args: unknown[]) => unknown
		wrapped[key] = function (this: unknown, ...args: unknown[]): unknown {
			let result: unknown
			try {
				result = fn.apply(this === wrapped ? target : this, args)
			} catch (error) {
				record(key, args, error)
				throw error
			}

			if (result instanceof Promise) {
				return result.catch((error: unknown) => {
					record(key, args, error)
					throw error
				})
			}

			return result
		}
	}

	return {
		target: wrapped,
		recent: () => [...entries],
		setEnabled: (value: boolean): void => {
			enabled = value === true
		},
		isEnabled: () => enabled,
		decryptFailures: options?.decryptFailures !== false,
		connectionErrors: options?.connectionErrors !== false
	}
}
