// Send queue (D-1487-I) — LOCAL surface.
//
// Recorded facts this module implements (spec fragment
// spec/catalog-fragments/p2-runtime.md, entry I, written before this
// code; sourced from the recorded surface description):
// - the surface is a queue created with { minDelayMs, perChatDelayMs,
//   maxPerMinute } (recorded example: 1500 / 3000 / 20);
// - queue.send(jid, content) enqueues a message for a chat;
// - queue.idle() resolves when the queue has drained;
// - the queue spaces sends out: a global gap, a per-chat gap and a
//   per-minute cap.
//
// The queue is serial: one send runs at a time, in FIFO order, and
// the gaps are measured from send start times (the per-minute cap is
// a rolling 60-second window over start times). Sending itself runs
// through a caller-injected port — the caller wires the tree's
// MessagesService.send — so this module owns pacing only. The one
// relaxation is a port call that outlives its timeout verdict
// (HB-676 addendum 117): it keeps its own chat's serial slot until
// it settles, while other chats proceed — per-chat order never
// overlaps, and the timeout verdict is may-still-deliver.
//
// All state lives in the queue instance (no module singleton). One
// entry's failure settles only that entry's promise; the queue keeps
// draining. dispose() rejects the entries still waiting with
// 'runtime/send-queue-disposed' and releases all bookkeeping (the
// per-chat timestamp map is bounded). The waiting-entry list itself
// is capped (maxQueueSize, default 500 — HB-615): a send that
// arrives at a full queue rejects with 'runtime/send-queue-full'
// instead of growing the list without bound. The retained
// snapshot bytes across waiting and in-flight entries are
// capped the same way (maxQueueBytes, HB-615 addendum 1):
// the count alone let 500 maximum-size snapshots retain
// gigabytes while pacing drained.

import { parseJid } from '../kernel/codec/jid.js'
import { KernelError, safeStringify } from '../kernel/errors.js'
import { sliceWellFormed } from '../kernel/safe-render.js'
import { adoptThenable } from '../kernel/thenable.js'
import { snapshotPlainValue } from './content.js'
import { parseInteropJid } from './interop.js'
import type { ContentInput } from './message-proto.js'

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`runtime/${code}`, message, context)
}

// HB-1004 addendum 225: Array.isArray on a revoked proxy throws a
// raw TypeError; the guarded probe answers false so the site's
// structured refusal runs instead.
const isArrayValue = (value: unknown): value is unknown[] => {
	try {
		return Array.isArray(value)
	} catch {
		return false
	}
}

// A primitive or array ack is the same definitive refusal
// false/null already were; only a void or plain-object ack
// is lawful at the judged sites below.
const isRefusedAck = (ack: unknown): boolean => {
	if (ack === undefined) {
		return false
	}

	if (ack === null || typeof ack !== 'object') {
		return true
	}

	try {
		if (Array.isArray(ack)) {
			return true
		}

		// fix2100 (HB-676 addendum 242): a record carrying the
		// definitive not-delivered fields — acknowledged
		// false, or a non-empty error — is the same refusal
		// false/null already were. Only those fields judge;
		// a throwing accessor is a refusal.
		const record = ack as { acknowledged?: unknown; error?: unknown }
		if (record.acknowledged === false) {
			return true
		}

		const error = record.error
		return error !== undefined && error !== null && error !== '' && error !== false
	} catch {
		return true
	}
}

// fix2309 (batch 3.1.6): the same definitive fields
// riding on otherwise lawful material — the port, now, sleep and canonicalizeChatId functions —
// state that material failed, so it must never be used.
// This is the isRefusedAck field judgement above
// (acknowledged false, or a non-empty error/errors; this
// file's legacy error: 0 / [] reading stays definitive)
// applied to material shapes the ack predicate refuses
// wholesale. A throwing accessor is a refusal, never a
// raw escape.
const hasDefinitiveFields = (value: unknown): boolean => {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
		return false
	}

	try {
		const record = value as { acknowledged?: unknown; error?: unknown; errors?: unknown }
		if (record.acknowledged === false) {
			return true
		}

		const error = record.error
		if (error !== undefined && error !== null && error !== '' && error !== false) {
			return true
		}

		const errors = record.errors
		return errors !== undefined && errors !== null && errors !== '' && errors !== false
	} catch {
		return true
	}
}

// HB-1004 addendum 225: a revoked callable proxy throws on typeof
// probing paths that touch its prototype; probe liveness guarded.
const isLiveFunction = (value: unknown): value is (...args: never[]) => unknown => {
	try {
		return typeof value === 'function' && Object.getPrototypeOf(value) !== undefined
	} catch {
		return false
	}
}

// HB-1004 addendum 245: instanceof on a revoked thrown
// value throws afresh inside the catch that exists to
// produce the structured verdict.
const isKernelErrorValue = (error: unknown): error is KernelError => {
	try {
		return error instanceof KernelError
	} catch {
		return false
	}
}

// HB-1004 addendum 82: stringifying a foreign error can itself
// throw (a throwing message getter, a hostile toString) — inside
// the pump's failure capture that raw throw escaped the per-entry
// guard and stranded the entry. Render defensively and cap it.
const safeErrorMessage = (error: unknown): string => {
	try {
		const text = error instanceof Error ? error.message : String(error)
		// HB-1018 addendum 121: cap through the kernel renderer so a
		// slice between surrogate halves drops whole, never U+FFFD.
		return typeof text === 'string' ? sliceWellFormed(text, 512) : 'unknown error'
	} catch {
		return 'unknown error'
	}
}

const MINUTE_MS = 60_000
/** HB-676 addendum 123: timed-out port calls retained per chat are capped — a port that never settles used to grow the zombie map without bound, one entry per chat forever. HB-676 addendum 138: the cap is enforced at the pump, never by eviction — evicting the oldest zombie dropped its chat's serial-slot guard while the call still ran, and the chat's next send started concurrently with it. At the cap the pump starts nothing new until a zombie settles, so a slot is released only by its own call's settle. */
const MAX_ZOMBIES = 1_000
/**
 * HB-858 addendum 17: live per-chat pacing stamps retained.
 * The stamps used to sit in a one-tier BoundedMap whose
 * eviction silently dropped a chat's stamp — the next send
 * to that chat then skipped its per-chat gap entirely, so
 * 1.000 other chats could evict one peer's anti-flood
 * guard. The cap is now enforced the addendum-138 way,
 * never by evicting a live stamp: stamps expire with their
 * gap window, and while the map holds a full cap of live
 * stamps a send to a new chat waits for the oldest stamp
 * to expire instead of displacing it.
 */
const MAX_CHAT_TIMESTAMPS = 1_000
/** Chat-id length cap at the queue gate (HB-982 addendum 93), mirroring the send path's caller-string cap: an overlong chat id is no address the send port could ever accept. */
const MAX_CHAT_ID_LENGTH = 256

/**
 * HB-858 addendum 7: the queue gate binds the target like
 * the send path does — a known chat domain with a digit
 * user part (the named broadcast `status` included, group
 * ids in their dash form). A ghost chat id used to pass the
 * gate, wait out its pacing, stamp the per-minute window,
 * and only then earn the port's refusal, delaying the next
 * legitimate send by a full window.
 *
 * HB-858 addendum 14: the binding is the send path's own
 * (isDigitChatAddress in messages.ts), segment cap and
 * interop form included — the queue used to refuse an
 * interop target the service delivers to, and to admit a
 * 40-digit ghost user part the service refuses, burning a
 * per-minute slot on a send that could never leave. One
 * target, one verdict, at every gate.
 */
const isCappedDigitSegment = (segment: string): boolean =>
	/^\d+$/.test(segment) && /^(?:0|[1-9][0-9]{0,31})$/.test(segment.replace(/^0+(?=\d)/, ''))

/**
 * HB-858 addendum 24 (fix1292): user "0" is no account —
 * the send path's binding took the non-zero segment
 * (HB-688 addendum 4) while this copy stayed capped, so
 * a ghost target passed the queue gate, waited out its
 * pacing, stamped the per-minute window, and only then
 * earned the port's refusal.
 */
const isNonZeroDigitSegment = (segment: string): boolean =>
	isCappedDigitSegment(segment) && segment.replace(/^0+(?=\d)/, '') !== '0'

/**
 * The keyable device index a JID carries, mirroring the
 * send path's deviceIndexOf (HB-858 addendum 23): the bare
 * form is device 0, a decimal suffix names its device
 * through Number (':05' is ':5'), and a suffix past the
 * 0..255 range names no device a frame may address.
 */
const deviceIndexOf = (jid: string): number | undefined => {
	const at = jid.lastIndexOf('@')
	const userPart = at > 0 ? jid.slice(0, at) : jid
	const colon = userPart.lastIndexOf(':')
	if (colon <= 0) {
		return 0
	}

	const deviceText = userPart.slice(colon + 1)
	if (!/^\d+$/.test(deviceText)) {
		return undefined
	}

	const device = Number(deviceText)
	return Number.isSafeInteger(device) && device <= 255 ? device : undefined
}

const isDigitChatAddress = (value: string): boolean => {
	const interop = parseInteropJid(value)
	// HB-746 addendum 5 (fix1773): the interop arm binds its
	// server like the send path's — an interop-shaped user
	// part on a channel/group/ghost domain is judged by that
	// domain's own arm below, never waved through here.
	if (
		interop !== undefined &&
		(interop.server === 'interop' ||
			interop.server === 's.whatsapp.net' ||
			interop.server === 'hosted' ||
			interop.server === 'lid' ||
			interop.server === 'hosted.lid')
	) {
		return isNonZeroDigitSegment(interop.user)
	}

	const parsed = parseJid(value)
	if (parsed === undefined) {
		return false
	}

	switch (parsed.server) {
		case 's.whatsapp.net':
		case 'hosted':
		case 'lid':
		case 'hosted.lid':
			// HB-858 addendum 23: this copy never took
			// addendum 19's device verdict — a device
			// suffix past the keyable range passed the
			// gate, burned its pacing window, and only
			// then earned the port's refusal.
			return isNonZeroDigitSegment(parsed.user) && deviceIndexOf(value) !== undefined
		case 'newsletter':
			// fix1292: a channel address carries no
			// device suffix (the send path's addendum
			// 22 verdict) — this arm shared the user
			// arm's keyable test, so a device-suffixed
			// channel passed the gate and burned its
			// window before the port refused it.
			return isNonZeroDigitSegment(parsed.user) && deviceIndexOf(value) === 0
		case 'g.us': {
			const segments = parsed.user.split('-')
			// HB-858 addendum 23: a group id carries no
			// device suffix (addendum 19's group arm).
			return segments.length <= 2 && segments.every(isNonZeroDigitSegment) && deviceIndexOf(value) === 0
		}

		case 'broadcast':
			// fix1962 (HB-858 addendum 31): status and list
			// addresses carry no device suffix — the arm takes
			// the newsletter/group device-0 verdict.
			return (parsed.user === 'status' || isNonZeroDigitSegment(parsed.user)) && deviceIndexOf(value) === 0
		default:
			return false
	}
}

/**
 * HB-858 addendum 7: the per-chat pacing key is the chat's
 * canonical spelling — device-stripped and
 * leading-zero-normalised. Keyed on the raw string, the
 * bare and device forms of one peer held separate gaps and
 * the per-chat delay was evadable by spelling alone.
 *
 * HB-858 addendum 18: the server folds to its class's plain
 * form — 'hosted' and 's.whatsapp.net' are one phone-number
 * class, 'hosted.lid' and 'lid' one LID class, with no link
 * needed to know it. The verbatim server let a hosted
 * spelling walk past the serial slot (and the per-chat gap)
 * its plain form held, so two sends to one peer ran
 * concurrently. This is spelling normalisation, not
 * identity canonicalisation: the LID↔PN link remains the
 * host canonicalizer's business (addendum 11).
 */
const pacingKeyOf = (chatId: string): string => {
	const parsed = parseJid(chatId)
	if (parsed === undefined) {
		return chatId
	}

	const user = parsed.user
		.split('-')
		.map((part) => (/^\d+$/.test(part) ? part.replace(/^0+(?=\d)/, '') : part))
		.join('-')
	const server = parsed.server === 'hosted' ? 's.whatsapp.net' : parsed.server === 'hosted.lid' ? 'lid' : parsed.server
	return `${user}@${server}`
}
const MAX_TIMER_MS = 2_147_483_647

/** Send port: sends one content to one chat (the caller wires MessagesService.send). */
export type SendQueuePort = (chatId: string, content: ContentInput) => Promise<unknown>

export interface SendQueueOptions {
	/** Global minimum gap between send starts, in milliseconds. Sanitised to a finite value >= 0. Default 0. */
	minDelayMs?: number
	/** Minimum gap between send starts to the same chat, in milliseconds. Sanitised likewise. Default 0. */
	perChatDelayMs?: number
	/** Cap on send starts per rolling minute. Sanitised to an integer >= 1. Default: no cap. */
	maxPerMinute?: number
	/**
	 * Ceiling on entries waiting in the queue (the in-flight entry is
	 * not counted). Sanitised to an integer in 1..100000. Default 500.
	 * A send that arrives while the queue is full rejects with
	 * 'runtime/send-queue-full' instead of enqueueing (HB-615): the
	 * queue is the backpressure signal, so memory stays bounded no
	 * matter how much faster the producer is than the port.
	 */
	maxQueueSize?: number
	/**
	 * Ceiling on the aggregate snapshot bytes the queue
	 * retains across waiting and in-flight entries
	 * (HB-615 addendum 1). Sanitised to an integer in
	 * 1..268435456. Default 33554432 (32 MiB). The entry
	 * count alone bounded nothing meaningful: 500 entries
	 * at the 16 MiB per-entry snapshot cap retained
	 * gigabytes while pacing drained. A send whose
	 * snapshot would pass the budget rejects with
	 * 'runtime/send-queue-full', exactly like the count
	 * ceiling.
	 */
	maxQueueBytes?: number
	/**
	 * Map a chat id to the canonical identity its per-chat gap
	 * keys on (HB-858 addendum 11): the host binds its identity
	 * map here (for example LID form to phone-number form), so
	 * alternating the two spellings of one peer shares one
	 * per-chat gap instead of doubling the per-peer rate. The
	 * mapped value is spelling-normalised (device-stripped,
	 * leading-zero-normalised) before keying. A canonicalizer
	 * that throws or answers a non-string/empty value degrades
	 * to spelling-only keying for that send. Without this
	 * option the per-chat gap keys on spelling alone, so the
	 * LID and phone-number forms of one peer pace separately —
	 * bind the option wherever both forms can reach the queue.
	 */
	canonicalizeChatId?: (chatId: string) => string
	/**
	 * Bound on one send-port call, in milliseconds (HB-676
	 * addendum 99): a port call that has not settled within
	 * the bound rejects its entry with
	 * 'runtime/send-queue-port-timeout' and the queue moves
	 * on, instead of one hung port freezing every entry (and
	 * idle()) behind it forever. Sanitised to an integer
	 * >= 1. Without this option the port contract is
	 * must-settle: an in-flight send settles on its own even
	 * after dispose(), though dispose() still settles idle
	 * waiters at once.
	 *
	 * A timeout verdict means MAY STILL DELIVER (HB-676
	 * addendum 117): the bound cannot cancel the port call,
	 * so the timed-out send may yet reach its recipient —
	 * the rejection carries `mayStillDeliver: true`, and
	 * retrying it blindly can duplicate the message. The
	 * next entry for the same chat starts only after the
	 * timed-out call settles, preserving per-chat serial
	 * order; entries for other chats proceed meanwhile.
	 */
	portTimeoutMs?: number
	/** Injectable clock; tests pass a scripted one. */
	now?: () => number
	/** Injectable wait; tests pass a scripted one that advances their clock. */
	sleep?: (ms: number) => Promise<void>
}

interface QueueEntry {
	chatId: string
	content: ContentInput
	resolve: (value: unknown) => void
	reject: (error: unknown) => void
	/** Per-chat pacing key: computed when the pump first considers the entry, revalidated before its start stamp (HB-858 addendum 15). */
	pacingKey?: string
	/** Snapshot bytes this entry retains against the aggregate budget (HB-615 addendum 1). */
	bytes: number
	/** Whether the entry's bytes already left the retained total — release is idempotent across the settle paths. */
	bytesReleased?: boolean
}

// HB-974 addendum 20: the queue sanitizers take the count
// domain — a fractional cap or gap used to be floored
// silently, so the pacing in force was never the pacing
// configured (a maxPerMinute of 1.9 capped at 1).
const sanitizeGap = (value: unknown, what: string): number => {
	if (value === undefined) {
		return 0
	}

	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
		fail('send-queue-invalid-options', `${what} must be a non-negative safe integer`, { [what]: sliceWellFormed(safeStringify(value), 512) })
	}

	return Math.min(MAX_TIMER_MS, value as number)
}

const sanitizePerMinute = (value: unknown): number | undefined => {
	if (value === undefined) {
		return undefined
	}

	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_PER_MINUTE_LIMIT) {
		fail('send-queue-invalid-options', `maxPerMinute must be an integer in 1..${MAX_PER_MINUTE_LIMIT}`, { maxPerMinute: sliceWellFormed(safeStringify(value), 512) })
	}

	return value as number
}

const MAX_PER_MINUTE_LIMIT = 100_000

// HB-676 addendum 99: the port bound takes the same count
// domain as the gaps, but a zero bound would time every send
// out before the port could answer — it is refused, not
// silently read as "no timeout".
const sanitizePortTimeout = (value: unknown): number | undefined => {
	if (value === undefined) {
		return undefined
	}

	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
		fail('send-queue-invalid-options', 'portTimeoutMs must be a positive safe integer', { portTimeoutMs: sliceWellFormed(safeStringify(value), 512) })
	}

	return Math.min(MAX_TIMER_MS, value as number)
}

const DEFAULT_MAX_QUEUE_SIZE = 500
const MAX_QUEUE_SIZE_LIMIT = 100_000

const sanitizeQueueSize = (value: unknown): number => {
	if (value === undefined) {
		return DEFAULT_MAX_QUEUE_SIZE
	}

	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_QUEUE_SIZE_LIMIT) {
		fail('send-queue-invalid-options', `maxQueueSize must be an integer in 1..${MAX_QUEUE_SIZE_LIMIT}`, {
			maxQueueSize: sliceWellFormed(safeStringify(value), 512)
		})
	}

	return value as number
}

// HB-615 addendum 1 (fix1298): the aggregate retained-byte
// budget. 32 MiB holds two snapshots at the 16 MiB
// per-entry cap, so no single legitimate entry is ever
// refused by the aggregate alone; the ceiling keeps a
// misconfigured budget from re-opening the unbounded
// retention the budget exists to close.
const DEFAULT_MAX_QUEUE_BYTES = 32 * 1024 * 1024
const MAX_QUEUE_BYTES_LIMIT = 256 * 1024 * 1024

const sanitizeQueueBytes = (value: unknown): number => {
	if (value === undefined) {
		return DEFAULT_MAX_QUEUE_BYTES
	}

	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_QUEUE_BYTES_LIMIT) {
		fail('send-queue-invalid-options', `maxQueueBytes must be an integer in 1..${MAX_QUEUE_BYTES_LIMIT}`, {
			maxQueueBytes: sliceWellFormed(safeStringify(value), 512)
		})
	}

	return value as number
}

/**
 * Retained-byte estimate of one content snapshot
 * (fix1298): strings charge their length, byte fields
 * their true length, every other node a fixed overhead
 * — the same charging the snapshot budget itself uses
 * (content.ts), so the aggregate measures what the
 * per-entry cap measured. The snapshot is already
 * node- and byte-bounded, and shared/cyclic references
 * charge once through the seen set, so the walk
 * terminates on every snapshot the queue can hold.
 */
const snapshotBytesOf = (snapshot: unknown): number => {
	let total = 0
	const seen = new Set<object>()
	const walk = (value: unknown): void => {
		if (typeof value === 'string') {
			total += value.length + 16
			return
		}

		if (value === null || typeof value !== 'object') {
			total += 16
			return
		}

		if (seen.has(value)) {
			return
		}

		seen.add(value)
		total += 16
		let isBytes = false
		try {
			isBytes = value instanceof Uint8Array
		} catch {
			isBytes = false
		}

		if (isBytes) {
			try {
				const length = (value as Uint8Array).length
				total += Number.isSafeInteger(length) && length > 0 ? length : 0
			} catch {
				// An unmeasurable view charges its node overhead only; the snapshot copy already refused unmeasurable fields.
			}

			return
		}

		try {
			if (Array.isArray(value)) {
				for (const entry of value) {
					walk(entry)
				}
			} else {
				for (const entry of Object.values(value)) {
					walk(entry)
				}
			}
		} catch {
			// A snapshot that cannot be walked charges what was measured before the throw; snapshots are plain copies, so this is a belt-and-braces stop.
		}
	}

	walk(snapshot)
	return total
}

// The default pacing wait is owned by the queue instance (below) so
// dispose() can clear its timer; there is no module-level sleep whose
// timer would outlive the queue (HB-996, invariant A).

/** A paced, serial send queue over an injected send port. */
export class SendQueue {
	private readonly port: SendQueuePort
	private readonly minDelayMs: number
	private readonly perChatDelayMs: number
	private readonly maxPerMinute: number | undefined
	private readonly maxQueueSize: number
	private readonly maxQueueBytes: number
	/** Snapshot bytes retained by waiting and in-flight entries (HB-615 addendum 1); charged at enqueue, released exactly once per entry as it settles. */
	private retainedBytes = 0
	private readonly canonicalizeChatId: SendQueueOptions['canonicalizeChatId']
	private readonly portTimeoutMs: number | undefined
	private readonly now: () => number
	private readonly sleep: ((ms: number) => Promise<void>) | undefined
	private readonly entries: QueueEntry[] = []
	/**
	 * Per-chat last send-start stamps, pruned as their gap
	 * window expires (HB-858 addendum 17). Each stamp
	 * carries its origin chatId (HB-858 addendum 21): the
	 * canonicalizer's answer can change between sends (a
	 * LID<->PN link learned later), and a stamp keyed only
	 * by the old answer was invisible to the next send's
	 * lookup. Stored keys are re-canonicalised at lookup
	 * (rekeyPacingState).
	 */
	private readonly lastChatStartAt = new Map<string, { chatId: string; startedAt: number }>()
	private readonly recentStarts: number[] = []
	private lastGlobalStartAt: number | undefined
	private running = false
	private disposed = false
	private idleWaiters: Array<() => void> = []
	/** Resolved by dispose(); races an injected pacing sleep (HB-996). */
	private readonly disposedSignal: Promise<void>
	private resolveDisposed: () => void = () => {}
	/** The default pacing timer and its resolver, while a wait runs (HB-996). */
	private pacingTimer: ReturnType<typeof setTimeout> | undefined
	private pacingResolve: (() => void) | undefined
	/** The in-flight port call's timeout timer and its rejecter, while a bounded send runs (HB-676 addendum 99). */
	private portTimer: ReturnType<typeof setTimeout> | undefined
	private portReject: ((error: unknown) => void) | undefined
	/**
	 * Port calls that outlived their timeout verdict, by
	 * pacing key (HB-676 addendum 117): the timeout cannot
	 * cancel the call, so the next entry for the same chat
	 * waits for the zombie to settle instead of running
	 * concurrently with it — per-chat serial order holds,
	 * and the timeout verdict is documented as
	 * may-still-deliver rather than a certain failure.
	 * Each value settles (never rejects) when its zombie
	 * does; entries for other chats proceed meanwhile.
	 */
	private readonly zombies = new Map<string, { chatId: string; settled: Promise<void> }>()
	/** HB-676 addendum 123: resolved when a new entry arrives while the pump waits on zombies, so an entry for an unblocked chat is not stranded behind another chat's hung port call. Recreated per wait. */
	private arrivalSignal: Promise<void> = Promise.resolve()
	private resolveArrival: (() => void) | undefined

	constructor(port: SendQueuePort, options: SendQueueOptions = {}) {
		// fix2309: queue functions carrying definitive
		// failure fields are functions stated failed — the
		// invalid-options verdict, at construction.
		if (!isLiveFunction(port) || hasDefinitiveFields(port)) {
			fail('send-queue-invalid-options', 'SendQueue requires a send port function')
		}

		// HB-842: the options argument is validated like the port —
		// null used to throw a raw TypeError reading .minDelayMs
		// below (the default only covers undefined).
		// HB-975 addenda 28/47: an array is not an options record.
		if (!options || typeof options !== 'object' || isArrayValue(options)) {
			fail('send-queue-invalid-options', 'SendQueue options must be an object when present')
		}

		// HB-1004 addendum 28: snapshot every option exactly
		// once — a getter `now` used to validate as a function
		// and store 42, so every send rejected at pump time.
		// HB-1004 addendum 126: the snapshot reads are guarded — a
		// throwing options getter escaped raw from the constructor.
		let minDelayMs: number | undefined
		let perChatDelayMs: number | undefined
		let maxPerMinute: number | undefined
		let maxQueueSize: number | undefined
		let maxQueueBytes: number | undefined
		let canonicalizeChatIdOption: SendQueueOptions['canonicalizeChatId']
		let portTimeoutMsOption: number | undefined
		let nowOption: SendQueueOptions['now']
		let sleepOption: SendQueueOptions['sleep']
		try {
			// HB-729 addendum 22: an unrecognised option key
			// is refused, not dropped — a misspelt pacing
			// or timeout key used to construct a queue with
			// the weaker default pacing in silence.
			const knownOptionKeys = new Set([
				'minDelayMs',
				'perChatDelayMs',
				'maxPerMinute',
				'maxQueueSize',
				'maxQueueBytes',
				'canonicalizeChatId',
				'portTimeoutMs',
				'now',
				'sleep'
			])
			for (const key of Object.keys(options)) {
				if (!knownOptionKeys.has(key)) {
					fail('send-queue-invalid-options', `SendQueue options received an unrecognised key: ${key}`, { key })
				}
			}

			minDelayMs = options.minDelayMs
			perChatDelayMs = options.perChatDelayMs
			maxPerMinute = options.maxPerMinute
			maxQueueSize = options.maxQueueSize
			maxQueueBytes = options.maxQueueBytes
			canonicalizeChatIdOption = options.canonicalizeChatId
			portTimeoutMsOption = options.portTimeoutMs
			nowOption = options.now
			sleepOption = options.sleep
		} catch {
			fail('send-queue-invalid-options', 'SendQueue options could not be read')
		}
		this.port = port
		this.minDelayMs = sanitizeGap(minDelayMs, 'minDelayMs')
		this.perChatDelayMs = sanitizeGap(perChatDelayMs, 'perChatDelayMs')
		this.maxPerMinute = sanitizePerMinute(maxPerMinute)
		this.maxQueueSize = sanitizeQueueSize(maxQueueSize)
		this.maxQueueBytes = sanitizeQueueBytes(maxQueueBytes)
		// HB-1004 addendum 246: the function verdicts probe
		// liveness, not just typeof — a revoked callable
		// passes typeof, so construction used to accept a
		// dead canonicalizer/clock/wait and the failure
		// surfaced later as a raw throw or a silent
		// degradation to spelling-only keying / wall clock.
		if (canonicalizeChatIdOption !== undefined && (!isLiveFunction(canonicalizeChatIdOption) || hasDefinitiveFields(canonicalizeChatIdOption))) {
			fail('send-queue-invalid-options', 'canonicalizeChatId must be a function when supplied', { canonicalizeChatId: typeof canonicalizeChatIdOption })
		}

		// HB-775 addendum 9 (fix1807): bind the host callbacks
		// to their options object — snapshotted bare, a
		// method-style canonicalizer/clock/wait ran with this
		// queue as `this` and its state accumulated where the
		// host cannot read it.
		this.canonicalizeChatId =
			canonicalizeChatIdOption === undefined ? undefined : canonicalizeChatIdOption.bind(options)
		this.portTimeoutMs = sanitizePortTimeout(portTimeoutMsOption)
		// The injected clock/wait are validated like the port (HB-676):
		// a non-function now/sleep used to pass construction and then
		// throw inside pump(), where the failure dropped a shifted
		// entry and orphaned the caller's promise.
		if (nowOption !== undefined && (!isLiveFunction(nowOption) || hasDefinitiveFields(nowOption))) {
			fail('send-queue-invalid-options', 'now must be a function when supplied', { now: typeof nowOption })
		}

		if (sleepOption !== undefined && (!isLiveFunction(sleepOption) || hasDefinitiveFields(sleepOption))) {
			fail('send-queue-invalid-options', 'sleep must be a function when supplied', { sleep: typeof sleepOption })
		}

		// fix1338 (HB-858 addendum 25): pacing is measured
		// on a monotonic clock — a forward wall jump erased
		// the global gap, the per-chat gap and the
		// per-minute window at once, bursting past the caps
		// this queue exists to enforce. An injected now is
		// honoured as the host's own monotonic source; the
		// default is performance.now().
		this.now = nowOption === undefined ? () => performance.now() : nowOption.bind(options)
		this.sleep = sleepOption === undefined ? undefined : sleepOption.bind(options)
		this.disposedSignal = new Promise<void>((resolve) => {
			this.resolveDisposed = resolve
		})
	}

	/** Entries waiting to be sent (the in-flight entry is not counted). */
	get pending(): number {
		return this.entries.length
	}

	get isDisposed(): boolean {
		return this.disposed
	}

	/** Timed-out port calls still in flight (HB-676 addendum 123): observability for the zombie cap. */
	get zombieCount(): number {
		return this.zombies.size
	}

	/** Snapshot bytes retained by waiting and in-flight entries (HB-615 addendum 1): observability for the aggregate byte budget. */
	get pendingBytes(): number {
		return this.retainedBytes
	}

	/** Release one entry's retained bytes exactly once (fix1298): the settle paths overlap (a timed-out entry's verdict settles while its port call still holds the snapshot), so the release rides the port call's own settle where one ran, and the reject paths where none did. */
	private releaseEntryBytes(entry: QueueEntry): void {
		if (entry.bytesReleased === true) {
			return
		}

		entry.bytesReleased = true
		this.retainedBytes = Math.max(0, this.retainedBytes - entry.bytes)
	}

	/**
	 * Enqueue one message. The returned promise settles with the send
	 * port's own result or failure for this entry.
	 */
	send(chatId: string, content: ContentInput): Promise<unknown> {
		if (this.disposed) {
			return Promise.reject(new KernelError('runtime/send-queue-disposed', 'this send queue has been disposed'))
		}

		// HB-1018 addendum 1: a whitespace-bearing chatId is no
		// address — it used to ride through to the send port.
		// HB-982 addendum 93: the length cap joins the same gate —
		// a 100,000-character chatId was accepted and stored as a
		// pacing-map key, though the send path refuses it.
		// HB-858 addendum 7: the digit chat binding joins it
		// too — a ghost chatId is refused here, before any
		// pacing wait or window stamp, instead of burning a
		// per-minute slot on a send that can never leave.
		if (typeof chatId !== 'string' || chatId.length === 0 || chatId.length > MAX_CHAT_ID_LENGTH || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(chatId) || !isDigitChatAddress(chatId)) {
			return Promise.reject(new KernelError('runtime/send-queue-invalid-entry', 'a queued send needs a chatId naming a recorded chat address'))
		}

		// HB-975 addenda 28/47: an array is not a content record.
		if (!content || typeof content !== 'object' || isArrayValue(content)) {
			return Promise.reject(new KernelError('runtime/send-queue-invalid-entry', 'a queued send needs a content object'))
		}

		if (this.entries.length >= this.maxQueueSize) {
			return Promise.reject(
				new KernelError('runtime/send-queue-full', `this send queue is full (${this.maxQueueSize} entries waiting); the send was not enqueued`, {
					maxQueueSize: this.maxQueueSize,
					pending: this.entries.length
				})
			)
		}

		// Snapshot the content at enqueue (HB-1004 addendum 52):
		// the entry used to hold the caller's live object through
		// the pacing wait, so a mutation after enqueue changed
		// the message that eventually left. A snapshot failure
		// (nesting past the bound) rejects this entry structurally
		// instead of throwing raw out of send().
		let snapshot: ContentInput
		try {
			snapshot = snapshotPlainValue(content) as ContentInput
		} catch (error) {
			return Promise.reject(error)
		}

		// HB-615 addendum 1 (fix1298): the aggregate
		// retained-byte budget — the count ceiling
		// alone let 500 snapshots at the 16 MiB
		// per-entry cap retain gigabytes while pacing
		// drained. The snapshot is measured (never the
		// caller's live object, whose getters could
		// lie about its size), and a send that would
		// pass the budget takes the same send-queue-full
		// verdict as the count ceiling.
		const entryBytes = snapshotBytesOf(snapshot)
		if (this.retainedBytes + entryBytes > this.maxQueueBytes) {
			return Promise.reject(
				new KernelError('runtime/send-queue-full', `this send queue is full (${this.retainedBytes} of ${this.maxQueueBytes} retained bytes); the send was not enqueued`, {
					maxQueueBytes: this.maxQueueBytes,
					retainedBytes: this.retainedBytes,
					entryBytes
				})
			)
		}

		this.retainedBytes += entryBytes
		return new Promise<unknown>((resolve, reject) => {
			this.entries.push({ chatId, content: snapshot, resolve, reject, bytes: entryBytes })
			// HB-676 addendum 123: wake a pump waiting on
			// zombies — this entry may name an unblocked
			// chat and must not wait for another chat's
			// hung port call to settle.
			this.resolveArrival?.()
			void this.pump()
		})
	}

	/**
	 * Resolve when nothing is waiting and no send is in flight.
	 * A disposed queue is terminal — nothing more will start —
	 * so idle resolves at once after dispose() even while an
	 * unbounded in-flight port call is still settling on its
	 * own (HB-676 addendum 99: idle used to hang behind a hung
	 * port forever, dispose() included).
	 */
	idle(): Promise<void> {
		if (this.disposed || (!this.running && this.entries.length === 0)) {
			return Promise.resolve()
		}

		return new Promise<void>((resolve) => {
			this.idleWaiters.push(resolve)
		})
	}

	/**
	 * The per-chat pacing key for one send (HB-858 addenda 7
	 * and 11): the host canonicalizer, when bound, maps the
	 * chat id to its canonical identity first (LID and
	 * phone-number forms of one peer land on one key); the
	 * spelling normalisation then applies to whichever form
	 * keying uses. A canonicalizer that throws or answers a
	 * non-string/empty value degrades to spelling-only keying
	 * — a broken identity shim must not break the queue.
	 */
	private pacingKey(chatId: string): string {
		if (this.canonicalizeChatId !== undefined) {
			try {
				const canonical: unknown = this.canonicalizeChatId(chatId)
				if (typeof canonical === 'string' && canonical.length > 0) {
					return pacingKeyOf(canonical)
				}
			} catch {
				// Fall through to spelling-only keying.
			}
		}

		return pacingKeyOf(chatId)
	}

	/**
	 * Re-canonicalise the stored pacing state (HB-858
	 * addendum 21): stamps and zombies are written under
	 * the canonicalizer's answer at write time, and the
	 * addendum 15 revalidation only catches a key that
	 * flips during an entry's own wait. A link learned
	 * BETWEEN sends left the earlier stamp/zombie under
	 * the old key — the next send computed the new key,
	 * its stamp lookup missed (the per-chat gap did not
	 * apply) and its zombie lookup missed (two port calls
	 * for one peer overlapped). Every stored record
	 * carries its origin chatId, so lookups re-key the
	 * records under the canonicalizer's current answer
	 * first: stamps merge keeping the latest start, and
	 * zombies landing on one key settle together.
	 */
	private rekeyPacingState(): void {
		if (this.canonicalizeChatId === undefined) {
			return
		}

		for (const [key, stamp] of [...this.lastChatStartAt]) {
			const current = this.pacingKey(stamp.chatId)
			if (current === key) {
				continue
			}

			this.lastChatStartAt.delete(key)
			const existing = this.lastChatStartAt.get(current)
			if (existing === undefined || existing.startedAt < stamp.startedAt) {
				this.lastChatStartAt.set(current, stamp)
			}
		}

		for (const [key, zombie] of [...this.zombies]) {
			const current = this.pacingKey(zombie.chatId)
			if (current === key) {
				continue
			}

			this.zombies.delete(key)
			const existing = this.zombies.get(current)
			if (existing === undefined) {
				this.zombies.set(current, zombie)
			} else {
				const settled = Promise.all([existing.settled, zombie.settled]).then(
					() => undefined,
					() => undefined
				)
				const merged = { chatId: zombie.chatId, settled }
				this.zombies.set(current, merged)
				void settled.then(() => {
					if (this.zombies.get(current) === merged) {
						this.zombies.delete(current)
					}
				})
			}
		}
	}

	/**
	 * One send-port call (HB-676 addendum 99). With a port
	 * timeout bound, the call races a queue-owned timer: the
	 * timer is cleared the moment the port settles, fires a
	 * structural timeout rejection when the bound passes, and
	 * dispose() cuts it short (no timer outlives the queue).
	 * The port result is adopted either way, so a then()
	 * returning a rejected promise cannot orphan it — and a
	 * port settling after its timeout settles into handlers
	 * that are already attached, never an orphan.
	 */
	private callPort(entry: QueueEntry, key: string): Promise<unknown> {
		// HB-676 addendum 53: adopt the port result so a
		// then() returning a rejected promise cannot
		// orphan that rejection.
		// HB-615 addendum 2 (fix1750): a port that throws
		// synchronously never produced the promise the byte
		// release rides, so the entry's retained bytes leaked
		// permanently and the queue wedged full. The sync
		// throw becomes the rejected promise the release
		// handler below settles on, exactly like an async
		// rejection.
		let portPromise: Promise<unknown>
		try {
			portPromise = adoptThenable(this.port(entry.chatId, entry.content))
		} catch (error) {
			portPromise = Promise.reject(error)
		}
		// fix1298: the entry's snapshot stays retained
		// while the port call runs — past its timeout
		// verdict too, as a zombie — so the byte release
		// rides the port call's own settle, not the
		// verdict the pump observes.
		void portPromise.then(
			() => this.releaseEntryBytes(entry),
			() => this.releaseEntryBytes(entry)
		)
		if (this.portTimeoutMs === undefined) {
			return portPromise
		}

		const timeoutMs = this.portTimeoutMs
		return new Promise<unknown>((resolve, reject) => {
			let timedOut = false
			const clearPortTimer = (): void => {
				if (this.portTimer !== undefined) {
					clearTimeout(this.portTimer)
					this.portTimer = undefined
				}

				this.portReject = undefined
			}

			this.portReject = reject
			this.portTimer = setTimeout(() => {
				timedOut = true
				clearPortTimer()
				// HB-676 addendum 117: the call outlives its
				// verdict — register it as this chat's zombie
				// so the next same-chat entry waits for its
				// settle instead of overlapping it, and mark
				// the verdict may-still-deliver: the message
				// may yet arrive, so a blind retry duplicates.
				const settled = portPromise.then(
					() => undefined,
					() => undefined
				)
				// HB-676 addendum 138: no eviction here — the
				// pump never starts an entry while the map
				// sits at MAX_ZOMBIES, so this set can reach
				// the cap but never pass it, and every zombie
				// keeps its chat's serial slot until its own
				// settle below releases it.
				this.zombies.set(key, { chatId: entry.chatId, settled })
				void settled.then(() => {
					// HB-858 addendum 21: the record may have
					// been re-keyed since registration — the
					// settle releases whichever key holds it.
					for (const [zombieKey, zombie] of this.zombies) {
						if (zombie.settled === settled) {
							this.zombies.delete(zombieKey)
						}
					}
				})
				reject(
					new KernelError(
						'runtime/send-queue-port-timeout',
						`the send port did not settle within ${timeoutMs} ms; the entry was timed out and may still be delivered`,
						{
							portTimeoutMs: timeoutMs,
							mayStillDeliver: true
						}
					)
				)
			}, timeoutMs)
			portPromise.then(
				(value) => {
					if (!timedOut) {
						clearPortTimer()
						resolve(value)
					}
				},
				(error: unknown) => {
					if (!timedOut) {
						clearPortTimer()
						reject(error)
					}
				}
			)
		})
	}

	/**
	 * Reject every waiting entry and stop the queue. An unbounded
	 * in-flight send settles on its own; a bounded one is cut
	 * short with the disposed verdict so its timer never
	 * outlives the queue (HB-676 addendum 99). An entry still
	 * in its pacing wait is cut short and rejected at once
	 * (HB-996), and idle waiters settle immediately — none of
	 * them hangs until a timer happens to expire.
	 */
	dispose(): void {
		if (this.disposed) {
			return
		}

		this.disposed = true
		this.resolveDisposed()
		if (this.pacingTimer !== undefined) {
			clearTimeout(this.pacingTimer)
			this.pacingTimer = undefined
		}

		const pacingResolve = this.pacingResolve
		this.pacingResolve = undefined
		pacingResolve?.()
		// HB-676 addendum 99: an armed port timeout is cut
		// short here — its timer must not outlive the queue,
		// and the in-flight entry it guards settles with the
		// disposed verdict instead of hanging until the bound.
		// An unbounded in-flight send keeps the documented
		// must-settle contract and settles on its own.
		if (this.portTimer !== undefined) {
			clearTimeout(this.portTimer)
			this.portTimer = undefined
			const portReject = this.portReject
			this.portReject = undefined
			// HB-676 addendum 123: the cut-short in-flight
			// call may still deliver, exactly like a timeout
			// verdict — disposal cannot cancel the port call
			// either, and a blind retry would duplicate it.
			portReject?.(
				new KernelError('runtime/send-queue-disposed', 'this send queue has been disposed; the in-flight send may still be delivered', {
					mayStillDeliver: true
				})
			)
		}

		const waiting = this.entries.splice(0, this.entries.length)
		for (const entry of waiting) {
			this.releaseEntryBytes(entry)
			entry.reject(new KernelError('runtime/send-queue-disposed', 'this send queue has been disposed'))
		}

		this.lastChatStartAt.clear()
		this.recentStarts.length = 0
		// HB-676 addendum 99: idle waiters settle at dispose
		// unconditionally — the queue is terminal, so waiting
		// for the pump to drain behind a hung port would hang
		// them forever.
		const idleWaiters = this.idleWaiters
		this.idleWaiters = []
		for (const resolve of idleWaiters) {
			resolve()
		}
	}

	private async pump(): Promise<void> {
		if (this.running) {
			return
		}

		this.running = true
		try {
			for (;;) {
				if (this.disposed) {
					const waiting = this.entries.splice(0, this.entries.length)
					for (const entry of waiting) {
						this.releaseEntryBytes(entry)
						entry.reject(new KernelError('runtime/send-queue-disposed', 'this send queue has been disposed'))
					}

					break
				}

				// Pick the first entry whose chat has no zombie
				// port call in flight (HB-676 addendum 117): a
				// timed-out call keeps its chat's serial slot
				// until it settles, while other chats proceed.
				// The pacing key is computed on first
				// consideration and revalidated before the
				// start stamp (HB-858 addendum 15) — one key
				// governs the wait lookup and the stamp, so a
				// canonicalizer that learns a new spelling
				// mid-wait cannot split the gap across keys.
				// HB-858 addendum 21: stored stamps/zombies
				// re-key under the canonicalizer's current
				// answer before any lookup this round, and
				// each candidate's key is recomputed — a
				// key cached at an earlier consideration
				// may name the answer from before a link
				// was learned.
				this.rekeyPacingState()
				let pickedIndex = -1
				for (let index = 0; index < this.entries.length; index += 1) {
					const candidate = this.entries[index] as QueueEntry
					candidate.pacingKey = this.pacingKey(candidate.chatId)
					// HB-676 addendum 138: at the zombie cap
					// nothing new starts — a started entry
					// that times out would need a zombie slot
					// past the cap, and freeing one by
					// eviction released a live call's serial
					// slot. The wait below already sleeps
					// until a zombie settles, so the cap
					// costs liveness only while MAX_ZOMBIES
					// port calls are genuinely still running.
					if (this.zombies.size < MAX_ZOMBIES && !this.zombies.has(candidate.pacingKey)) {
						pickedIndex = index
						break
					}
				}

				if (pickedIndex === -1) {
					if (this.entries.length === 0 && this.zombies.size === 0) {
						break
					}

					// Everything left waits on a zombie (or the
					// queue is empty but a zombie is still in
					// flight, so idle() must not settle yet):
					// sleep until one settles, a new entry
					// arrives (HB-676 addendum 123 — it may
					// name an unblocked chat), or dispose cuts
					// in. The arrival signal is armed before
					// the race so an arrival during setup
					// cannot be missed.
					this.arrivalSignal = new Promise<void>((resolve) => {
						this.resolveArrival = resolve
					})
					await Promise.race([...this.zombies.values()].map((zombie) => zombie.settled).concat([this.disposedSignal, this.arrivalSignal]))
					this.resolveArrival = undefined
					continue
				}

				const [entry] = this.entries.splice(pickedIndex, 1) as [QueueEntry]
				let key = entry.pacingKey as string

				// The whole per-entry body is guarded (HB-676): the
				// entry is already shifted, so a throwing injected
				// clock/wait (waitForSlot, now) must reject THIS entry
				// and let the loop continue — an exception escaping
				// pump() dropped the entry (its caller's promise hung
				// forever) and left pump()'s own promise an unhandled
				// rejection.
				try {
					// HB-858 addendum 15: the pacing key is
					// revalidated after the wait until it is
					// stable — the wait lookup and the start
					// stamp must name the SAME key, and that
					// key must be the canonicalizer's current
					// answer: a link learned during the wait
					// (the wait can run a full per-minute
					// window) used to leave the wait honouring
					// the old key while the stamp landed under
					// the new one, whose last start could be
					// moments old — two starts to one peer
					// closer than perChatDelayMs. A key that
					// keeps flipping is a broken canonicalizer:
					// fail the entry structurally instead of
					// starting it under a guessed key. The
					// zombie slot is rechecked under the final
					// key for the same reason (HB-676
					// addendum 117).
					for (let round = 0; ; round += 1) {
						if (round > 16) {
							fail('send-queue-wait-failed', 'the send queue pacing key did not stabilise across waits')
						}

						// HB-858 addendum 21: re-key the stored
						// state before the wait lookup and the
						// zombie recheck, so both read the
						// canonicalizer's current answer.
						this.rekeyPacingState()
						await this.waitForSlot(key)
						if (this.disposed) {
							break
						}

						const rechecked = this.pacingKey(entry.chatId)
						if (rechecked !== key) {
							key = rechecked
							entry.pacingKey = key
							continue
						}

						this.rekeyPacingState()
						const zombie = this.zombies.get(key)
						if (zombie !== undefined) {
							await Promise.race([zombie.settled, this.disposedSignal])
							continue
						}

						break
					}

					if (this.disposed) {
						this.releaseEntryBytes(entry)
						entry.reject(new KernelError('runtime/send-queue-disposed', 'this send queue has been disposed'))
						continue
					}

					const startedAt = this.safeNow()
					this.lastGlobalStartAt = startedAt
					// HB-858 addendum 7: the per-chat stamp keys
					// on the canonical spelling, matching
					// waitForSlot's lookup. Addendum 11: the
					// host identity canonicalizer, when bound,
					// keys both spellings of one peer together.
					// Addendum 15: the stamp reads the entry's
					// revalidated key, the same one the final
					// wait used.
					// HB-858 addendum 17: prune before the
					// stamp lands — the final wait already
					// guaranteed room for this key (a live
					// stamp of its own, or a slot freed by
					// expiry), and the prune keeps the map
					// at the cap without evicting a live
					// stamp.
					this.pruneChatStamps(startedAt)
					this.lastChatStartAt.set(key, { chatId: entry.chatId, startedAt })
					// Start times are recorded ONLY when a per-minute cap
					// is configured (HB-610): the rolling window is the
					// array's only reader, and uncapped it was pushed on
					// every send and never pruned — unbounded dead weight
					// for the queue's whole lifetime (invariant A).
					if (this.maxPerMinute !== undefined) {
						this.recentStarts.push(startedAt)
					}

					try {
						entry.resolve(await this.callPort(entry, key))
					} catch (error) {
						entry.reject(error)
					}
				} catch (error) {
					this.releaseEntryBytes(entry)
					entry.reject(
						isKernelErrorValue(error)
							? error
							: new KernelError('runtime/send-queue-wait-failed', 'the send queue pacing wait failed for this entry', {
									cause: safeErrorMessage(error)
								})
					)
				}
			}
		} finally {
			this.running = false
			this.notifyIdle()
		}
	}

	/**
	 * The injected clock's value, sanitised at the point of use
	 * (HB-676 addendum 3): a host clock returning NaN or Infinity
	 * passes the constructor's typeof check, and the raw value used
	 * to spin waitForSlot forever (waitMs NaN is never <= 0, and
	 * sleep(NaN) resolves in ~1 ms) with the caller's promise never
	 * settling. A non-finite reading falls back to the monotonic
	 * clock (fix1338), the domain the pacing stamps live in.
	 */
	private safeNow(): number {
		// HB-1004 addendum 109: a clock that throws when called
		// degrades to the fallback clock — the raw throw used
		// to escape the pacing wait as a foreign error.
		// fix1338: the fallback is the monotonic clock, the
		// same domain the stamps live in — an epoch fallback
		// would read as a ~54-year pacing jump.
		try {
			const value = this.now()
			return Number.isFinite(value) ? value : performance.now()
		} catch {
			return performance.now()
		}
	}

	/**
	 * HB-858 addendum 17: drop the pacing stamps whose gap
	 * window has fully elapsed — they impose no wait, so
	 * retaining them only holds cap slots. With no per-chat
	 * gap configured every stamp is already elapsed. A
	 * stamp in the future (a skewed injected clock) is
	 * live by the same arithmetic the wait applies, so it
	 * is kept until its window passes.
	 */
	private pruneChatStamps(now: number): void {
		if (this.perChatDelayMs <= 0) {
			this.lastChatStartAt.clear()
			return
		}

		for (const [key, stamp] of this.lastChatStartAt) {
			if (now - stamp.startedAt >= this.perChatDelayMs) {
				this.lastChatStartAt.delete(key)
			}
		}
	}

	/**
	 * Wait until the global gap, the per-chat gap and the
	 * per-minute cap all allow the next start. The per-chat
	 * lookup reads the key the pump revalidates around the
	 * wait (HB-858 addendum 15), so lookup and stamp share
	 * one stable key.
	 */
	private async waitForSlot(key: string): Promise<void> {
		// HB-676 addendum 32: a finite but frozen injected clock
		// plus an instantly-resolving sleep left waitMs constant
		// forever — a microtask spin that starved dispose() and
		// every host timer. A wait that does not shrink across
		// sleeps is a broken pacing shim, not a wait: fail this
		// entry structurally instead of spinning. The iteration
		// ceiling is the backstop for a wait shrinking too slowly
		// to ever finish.
		let previousWaitMs = Number.POSITIVE_INFINITY
		let stagnantWaits = 0
		let firstWaitMs: number | undefined
		const waitStartedAt = performance.now()
		for (let iteration = 0; ; iteration++) {
			if (iteration > 10_000) {
				fail('send-queue-wait-failed', 'the send queue pacing wait did not converge')
			}

			const now = this.safeNow()
			let waitMs = 0
			if (this.lastGlobalStartAt !== undefined) {
				waitMs = Math.max(waitMs, this.lastGlobalStartAt + this.minDelayMs - now)
			}

			// HB-858 addendum 17: expired stamps leave
			// first — a stamp older than its gap window
			// imposes no wait and holds no slot. A live
			// stamp is never evicted to make room: while
			// the map sits at the cap, a chat with no
			// stamp waits for the oldest live stamp to
			// expire, so no peer's gap is dropped by
			// another peer's traffic.
			// HB-858 addendum 21: stored stamps re-key
			// under the canonicalizer's current answer
			// before the lookup — a link learned during
			// this very sleep moves the stamp onto the
			// key this wait reads.
			this.rekeyPacingState()
			this.pruneChatStamps(now)
			const lastChat = this.lastChatStartAt.get(key)?.startedAt
			if (lastChat !== undefined) {
				waitMs = Math.max(waitMs, lastChat + this.perChatDelayMs - now)
			} else if (this.perChatDelayMs > 0 && this.lastChatStartAt.size >= MAX_CHAT_TIMESTAMPS) {
				let oldest = Number.POSITIVE_INFINITY
				for (const stamp of this.lastChatStartAt.values()) {
					if (stamp.startedAt < oldest) {
						oldest = stamp.startedAt
					}
				}

				waitMs = Math.max(waitMs, oldest + this.perChatDelayMs - now)
			}

			if (this.maxPerMinute !== undefined) {
				while (this.recentStarts.length > 0 && now - (this.recentStarts[0] as number) >= MINUTE_MS) {
					this.recentStarts.shift()
				}

				if (this.recentStarts.length >= this.maxPerMinute) {
					waitMs = Math.max(waitMs, (this.recentStarts[0] as number) + MINUTE_MS - now)
				}
			}

			// `!(waitMs > 0)` rather than `waitMs <= 0` (HB-676
			// addendum 3): a NaN wait — from a poisoned start stamp —
			// also ends the wait instead of spinning on sleep(NaN).
			if (!(waitMs > 0)) {
				return
			}

			if (waitMs >= previousWaitMs) {
				stagnantWaits++
				if (stagnantWaits >= 8) {
					fail('send-queue-wait-failed', 'the send queue pacing clock did not advance across sleeps')
				}
			} else {
				stagnantWaits = 0
			}

			if (firstWaitMs === undefined) {
				firstWaitMs = waitMs
			} else if (performance.now() - waitStartedAt > firstWaitMs + 1_000) {
				// Real time already covers the whole first wait, yet
				// the pacing clock still demands more: it is frozen
				// behind a real sleep (the wedge facet).
				fail('send-queue-wait-failed', 'the send queue pacing clock did not advance across sleeps')
			}

			previousWaitMs = waitMs
			await this.pacingSleep(waitMs)
			if (this.disposed) {
				return
			}
		}
	}

	/**
	 * One pacing wait, interruptible by dispose() (HB-996). The
	 * default wait is a queue-owned timer dispose() clears, so no
	 * timer survives the queue; an injected sleep cannot be
	 * cancelled from here, so it is raced against the dispose signal
	 * (its own timer stays the injector's to own) and the entry
	 * settles immediately either way.
	 */
	private pacingSleep(ms: number): Promise<void> {
		if (this.sleep !== undefined) {
			// HB-676 addendum 47: adopt before racing so a then()
			// returning a rejected promise cannot orphan it.
			// Addendum 136: the injected sleep also races a
			// duration bound (the messages service's
			// ms×2+1000 pattern) — the stagnation guards in
			// waitForSlot only run after the sleep returns,
			// so a sleep that never settles froze the pump
			// (and idle()) forever with dispose() the only
			// rescue. Expiry fails the entry structurally;
			// the bound timer is queue-owned and cleared on
			// every settle, so no timer survives the wait.
			const boundMs = Math.min(ms * 2 + 1_000, MAX_TIMER_MS)
			let boundTimer: ReturnType<typeof setTimeout> | undefined
			const bound = new Promise<never>((_resolve, reject) => {
				boundTimer = setTimeout(() => {
					reject(
						new KernelError('runtime/send-queue-wait-failed', `the injected pacing sleep did not settle within its bound for a ${ms}ms wait`, {
							waitMs: ms,
							timeoutMs: boundMs
						})
					)
				}, boundMs)
			})
			void bound.catch(() => undefined)
			// fix2026 (HB-676 addendum 227): judge the sleep ack
			// before it counts as slept — a non-void primitive/
			// array (or false/null) answer never waited, and
			// takes the throw path instead of spinning the
			// pacing loop. The dispose race still wins when
			// disposal lands first.
			const slept = adoptThenable(this.sleep(ms)).then((ack: unknown) => {
				if (isRefusedAck(ack)) {
					throw new KernelError('runtime/send-queue-wait-failed', 'the injected pacing sleep refused the wait', {
						waitMs: ms
					})
				}
			})
			return Promise.race([slept, this.disposedSignal, bound]).finally(() => {
				if (boundTimer !== undefined) {
					clearTimeout(boundTimer)
				}
			})
		}

		return new Promise<void>((resolve) => {
			this.pacingResolve = resolve
			this.pacingTimer = setTimeout(() => {
				this.pacingTimer = undefined
				this.pacingResolve = undefined
				resolve()
			}, ms)
		})
	}

	private notifyIdle(): void {
		if (this.running || this.entries.length > 0) {
			return
		}

		const waiters = this.idleWaiters
		this.idleWaiters = []
		for (const resolve of waiters) {
			resolve()
		}
	}
}

/** Recorded one-call surface: build a send queue over a send port. */
export const createSendQueue = (port: SendQueuePort, options?: SendQueueOptions): SendQueue => new SendQueue(port, options)
