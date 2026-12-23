// BugLogs (D-1741-A) — a per-method error-printing wrapper for a
// socket-like object, recorded from the donor surface: wrapping a
// target's public methods so every rejection/throw is reported
// (method name, a 60-char argument summary, the error's status code
// and optionally its stack), kept in a 50-entry ring buffer, with a
// runtime on/off controller. The wrapped error is ALWAYS rethrown
// unchanged — the wrapper observes, it never alters behaviour.

import { ConfigError } from '../kernel/errors.js'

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
	// HB-1004 addendum 357: each field is read once
	// into a local and judged from it — the code was
	// read for the typeof check and again for the
	// return, so a flipping getter passed a string
	// check and stored an object as the statusCode.
	// A throwing getter yields no status code, never
	// a raw escape out of the observer.
	try {
		if (error !== null && typeof error === 'object') {
			const record = error as Record<string, unknown>
			const code: unknown = record['code']
			if (typeof code === 'string' || (typeof code === 'number' && Number.isFinite(code))) {
				return code
			}

			const status: unknown = record['status']
			if (typeof status === 'number' && Number.isFinite(status)) {
				return status
			}

			const data: unknown = record['data']
			if (data !== null && typeof data === 'object') {
				const dataStatus: unknown = (data as Record<string, unknown>)['status']
				if (typeof dataStatus === 'number' && Number.isFinite(dataStatus)) {
					return dataStatus
				}
			}
		}
	} catch {
		return undefined
	}

	return undefined
}

/** HB-1004 addendum 357: an error's message, read once and guarded — a throwing message getter or toString must not replace the error being observed. */
const messageOf = (error: unknown): string => {
	try {
		return error instanceof Error ? error.message : String(error)
	} catch {
		return '<unprintable error>'
	}
}

/**
 * Wrap a socket-like object's public function properties with the
 * BugLogs observer (D-1741-A). Non-function properties pass through
 * untouched; the wrapper preserves `this`, return values and —
 * critically — the original error, which is rethrown as-is after
 * being recorded.
 */
export const createBugLogs = <T extends Record<string, unknown>>(target: T, options?: BugLogsOptions): BugLogsController => {
	// HB-1004 addendum 357: a null (or non-record)
	// target dereferenced raw in Object.entries below
	// — the wrap boundary refuses it structured.
	if (!target || typeof target !== 'object' || Array.isArray(target)) {
		throw new ConfigError('invalid-target', 'createBugLogs requires a target object whose methods can be wrapped')
	}

	let sinkOption: BugLogsOptions['sink']
	let includeStackOption: boolean | undefined
	let nowOption: BugLogsOptions['now']
	let decryptFailuresOption: boolean | undefined
	let connectionErrorsOption: boolean | undefined
	try {
		sinkOption = options?.sink
		includeStackOption = options?.includeStack
		nowOption = options?.now
		decryptFailuresOption = options?.decryptFailures
		connectionErrorsOption = options?.connectionErrors
	} catch {
		throw new ConfigError('invalid-options', 'createBugLogs options could not be read')
	}

	if (sinkOption !== undefined && typeof sinkOption !== 'function') {
		throw new ConfigError('invalid-options', 'createBugLogs sink must be a function when supplied')
	}

	if (nowOption !== undefined && typeof nowOption !== 'function') {
		throw new ConfigError('invalid-options', 'createBugLogs now must be a function when supplied')
	}

	// HB-775 addendum 25 (fix1874): sink/now bind to the
	// options object that carried them — a method sink or
	// clock keeping audit state on `this` otherwise wrote
	// onto undefined/module scope, where the host could
	// never read it back.
	let sink: NonNullable<BugLogsOptions['sink']>
	try {
		sink = sinkOption === undefined ? ((line: string): void => console.error(line)) : sinkOption.bind(options)
	} catch {
		throw new ConfigError('invalid-options', 'createBugLogs sink could not be bound to its options')
	}

	const includeStack = includeStackOption === true
	let now: NonNullable<BugLogsOptions['now']>
	try {
		now = nowOption === undefined ? Date.now : nowOption.bind(options)
	} catch {
		throw new ConfigError('invalid-options', 'createBugLogs now could not be bound to its options')
	}
	const entries: BugLogEntry[] = []
	let enabled = true

	// HB-1004 addendum 357: recording never throws —
	// the wrapper's contract is that the ORIGINAL
	// error is rethrown unchanged, and a throwing
	// sink or clock used to replace it (sync throw
	// out of the catch, async rejection out of the
	// .catch handler). The entry is kept first; the
	// sink's failure is contained after it.
	const record = (method: string, args: unknown[], error: unknown): void => {
		if (!enabled) {
			return
		}

		let at = 0
		try {
			const rawNow = now()
			at = typeof rawNow === 'number' && Number.isFinite(rawNow) ? Math.trunc(rawNow) : 0
		} catch {
			at = 0
		}

		const entry: BugLogEntry = {
			method,
			argsSummary: summarizeArgs(args),
			message: messageOf(error),
			at
		}
		const statusCode = statusCodeOf(error)
		if (statusCode !== undefined) {
			entry.statusCode = statusCode
		}

		if (includeStack && error instanceof Error) {
			try {
				if (typeof error.stack === 'string') {
					entry.stack = error.stack
				}
			} catch {
				// A stack that cannot be read is omitted.
			}
		}

		entries.push(entry)
		if (entries.length > MAX_BUG_LOG_ENTRIES) {
			entries.splice(0, entries.length - MAX_BUG_LOG_ENTRIES)
		}

		try {
			const returned: unknown = sink(
				`[BugLogs] ${method}(${entry.argsSummary}) failed${statusCode !== undefined ? ` [${String(statusCode)}]` : ''}: ${entry.message}`,
				entry
			)
			// An async sink's rejection is contained
			// like its sync throw.
			if (returned !== null && (typeof returned === 'object' || typeof returned === 'function')) {
				const then: unknown = (returned as { then?: unknown }).then
				if (typeof then === 'function') {
					void Promise.resolve(returned as PromiseLike<unknown>).catch(() => undefined)
				}
			}
		} catch {
			// The entry above already recorded the failure.
		}
	}

	const wrapped: Record<string, unknown> = {}
	let targetEntries: [string, unknown][]
	try {
		targetEntries = Object.entries(target)
	} catch {
		throw new ConfigError('invalid-target', 'createBugLogs target could not be read')
	}

	for (const [key, value] of targetEntries) {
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
		decryptFailures: decryptFailuresOption !== false,
		connectionErrors: connectionErrorsOption !== false
	}
}
