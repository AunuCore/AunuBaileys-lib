// Relay set (spec/catalog-fragments/p2-relay.md, D-1487-L..Q plus the
// two unlettered minors footerAudio and product-header).
//
// The recorded facts for this set are surface names plus one-line
// behaviour descriptions only — no new wire shapes. This module
// therefore builds ONLY on catalog-verified shapes through the shared
// encoder / outgoing builder (broadcast relay of ordinary content,
// location + interactive card, view-once text, the reaction shape), or
// runs through a caller-injected port where the engine or wire shape
// is not recorded (audio loudness processing, keep-in-chat), or refuses
// structurally where nothing at all is recorded (footerAudio,
// product-header). Nothing here invents a field, and no facet is
// dropped silently: unrecorded facets are named in `deferred` lists or
// in the structured refusal itself.

import { classifyAddress } from '../identity/identity.js'
import { parseJid } from '../kernel/codec/jid.js'
import { KernelError, safeStringify } from '../kernel/errors.js'
import { hasLoneSurrogate, safeErrorCode, sliceWellFormed } from '../kernel/safe-render.js'
import { adoptThenable } from '../kernel/thenable.js'
import { buildOutgoing, snapshotPlainValue } from './content.js'
import { parseInteropJid } from './interop.js'
import type { BuilderSender } from './message-builder.js'
import {
	buildMessageProto,
	MAX_MESSAGE_PROTO_BYTES,
	type ContentInput,
	type LocationInput,
	type MessageKeyInput,
	type ViewOnceVersion
} from './message-proto.js'

const serviceFail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`service/${code}`, message, context)
}

const contentFail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`content/${code}`, message, context)
}

// HB-1004 addendum 225: Array.isArray itself throws on a revoked
// proxy; the shape probes are guarded so a revoked host value
// takes the site's structured refusal instead of a raw TypeError.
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

		// fix2096 (HB-676 addendum 239): a record carrying
		// the definitive not-delivered fields —
		// acknowledged false, or a non-empty error — is the
		// same refusal false/null already were. Only those
		// fields judge; a throwing accessor is a refusal.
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

// fix2260/fix2310/fix2311/fix2312/fix2313/fix2314/fix2315
// (batch 3.1.6): the same definitive fields riding on
// otherwise lawful material — a JID/device array, a sender
// or port object, a send/processor function, audio bytes —
// state that material failed, so it must never drive a
// relay or a port call. This is the isRefusedAck field
// judgement above (acknowledged false, or a non-empty
// error/errors; this file's legacy error: 0 / [] reading
// stays definitive) applied to material shapes the ack
// predicate refuses wholesale. A throwing accessor is a
// refusal, never a raw escape.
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

// HB-1004 addendum 346: typeof alone answers 'function' for a
// revoked callable Proxy, yet every call on it throws — a dead
// port accepted on typeof reported a misleading port failure
// where an absent port takes the structured no-port verdict.
// A function that cannot answer its own prototype is not
// callable in any usable sense.
const isLiveFunction = (value: unknown): boolean => {
	if (typeof value !== 'function') {
		return false
	}

	try {
		Object.getPrototypeOf(value)
		return true
	} catch {
		return false
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
	try {
		return typeof value === 'object' && value !== null && !Array.isArray(value)
	} catch {
		return false
	}
}

// HB-1004 addendum 226: instanceof runs getPrototypeOf on the
// caught value, which throws afresh on a revoked proxy inside
// the catch that exists to produce the structured verdict.
const isKernelErrorValue = (error: unknown): error is KernelError => {
	try {
		return error instanceof KernelError
	} catch {
		return false
	}
}

// HB-1004 addendum 133: read one host-supplied field, converting a
// throwing getter into the call site's structured refusal instead
// of letting the raw host throw escape the snapshot.
const hostRead = <T>(read: () => T, fail: () => never): T => {
	try {
		return read()
	} catch (error) {
		if (isKernelErrorValue(error)) {
			throw error
		}

		return fail()
	}
}

/**
 * The digit chat-address binding the send path applies
 * (HB-858 addendum 5), mirrored from the encoder's predicate:
 * a known chat domain with a digit user part (the named
 * broadcast `status` included, group ids in their dash form).
 *
 * HB-858 addendum 14: the binding is the send path's own
 * (isDigitChatAddress in messages.ts), segment cap and
 * interop form included — a location card to an interop
 * peer the service delivers to used to refuse here, and a
 * 40-digit ghost user part the service refuses used to
 * pass. One target, one verdict, at every gate.
 */
const isCappedDigitSegment = (segment: string): boolean =>
	/^\d+$/.test(segment) && /^(?:0|[1-9][0-9]{0,31})$/.test(segment.replace(/^0+(?=\d)/, ''))

/**
 * HB-858 addendum 24 (fix1292): user "0" is no account —
 * the send path's binding took the non-zero segment
 * (HB-688 addendum 4) while this copy stayed capped, so
 * the proto-sender relay framed to 0@s.whatsapp.net and
 * resolved success with no downstream verdict to
 * correct it.
 */
const isNonZeroDigitSegment = (segment: string): boolean =>
	isCappedDigitSegment(segment) && segment.replace(/^0+(?=\d)/, '') !== '0'

/**
 * The keyable device index a JID carries, mirroring the
 * send path's deviceIndexOf (HB-858 addendum 20): the bare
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

	switch (classifyAddress(value)) {
		case 'user-pn':
		case 'user-lid':
			// HB-858 addendum 20: this copy never took
			// addendum 19 — a user spelling whose device
			// suffix is unkeyable names no device the
			// relay may frame to, exactly as the send
			// path judges it.
			return isNonZeroDigitSegment(parsed.user) && deviceIndexOf(value) !== undefined
		case 'newsletter':
			// HB-858 addendum 22: a channel address
			// carries no device suffix (the send path's
			// verdict, mirrored).
			return isNonZeroDigitSegment(parsed.user) && deviceIndexOf(value) === 0
		case 'group': {
			const segments = parsed.user.split('-')
			// HB-858 addendum 20: a group id carries no
			// device suffix (addendum 19's group arm).
			return segments.length <= 2 && segments.every(isNonZeroDigitSegment) && deviceIndexOf(value) === 0
		}

		case 'broadcast':
			// fix1962 (HB-858 addendum 31): status and list
			// addresses carry no device suffix.
			return (parsed.user === 'status' || isNonZeroDigitSegment(parsed.user)) && deviceIndexOf(value) === 0
		default:
			return false
	}
}

const reqJid = (value: unknown, what: string): string => {
	// HB-1018 addendum 1: a whitespace-bearing JID is no address.
	if (typeof value !== 'string' || value.length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)) {
		return serviceFail('invalid-request', `${what} must be a non-empty string`, { what })
	}

	// HB-858 addendum 5: the shape check alone let ghost
	// addresses ('abc@evil.example', a 100.015-character JID)
	// ride verbatim to the sender port and resolve as
	// success — on the proto-sender surface no downstream
	// send verdict ever corrects it. The target binds to a
	// digit chat address within the send path's length cap,
	// like the sticker surfaces already bind theirs.
	if (value.length > 256 || !isDigitChatAddress(value)) {
		return serviceFail('invalid-request', `${what} must name a recorded chat address`, { what })
	}

	return value as string
}

// HB-729 addendum 22: an unrecognised key at a relay
// options/spec boundary is refused, not dropped — a
// misspelt timeout or card field used to degrade the
// surface to its weaker default in silence. The refusal
// carries the surface's own code.
const rejectUnknownRelayKeys = (
	record: Record<string, unknown>,
	known: ReadonlySet<string>,
	fail: (code: string, message: string, context?: Record<string, unknown>) => never,
	code: string,
	what: string
): void => {
	let keys: string[] = []
	try {
		keys = Object.keys(record)
	} catch {
		fail(code, `${what} could not be read`)
	}

	for (const key of keys as string[]) {
		if (!known.has(key)) {
			fail(code, `${what} received an unrecognised key: ${key}`, { key })
		}
	}
}

const DEFAULT_RELAY_TIMEOUT_MS = 30_000
const MAX_RELAY_TIMER_MS = 2_147_483_647

const sanitizeRelayTimeout = (value: unknown, what: string): number => {
	if (value === undefined) {
		return DEFAULT_RELAY_TIMEOUT_MS
	}

	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
		return serviceFail('invalid-request', `${what} must be a positive safe integer when supplied`)
	}

	return Math.min(MAX_RELAY_TIMER_MS, value as number)
}

export interface RelayPortOptions {
	timeoutMs?: number
}

/**
 * HB-676 addendum 94: one sender-port handoff, wrapped like
 * the sticker surfaces wrap theirs (addendum 86) — a raw
 * synchronous throw or rejection from a host sender wrapper
 * used to escape these surfaces with no code. A structured
 * port failure keeps its own code.
 *
 * HB-1043 addendum 14: the handoff is bounded — a sender
 * port that never settles used to hang the surface (and
 * the location card's partial-delivery verdict) forever.
 * Expiry is a may-still-deliver timeout verdict; the
 * abandoned call stays subscribed through the race.
 */
const sendViaPort = async (what: string, send: () => unknown, timeoutMs: number = DEFAULT_RELAY_TIMEOUT_MS): Promise<unknown> => {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		const ack = await Promise.race([
			adoptThenable(send()),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					reject(
						new KernelError('service/sender-timeout', `${what} sender port did not settle within ${timeoutMs} ms and may still deliver`, {
							timeoutMs,
							mayStillDeliver: true
						})
					)
				}, timeoutMs)
			})
		])
		// HB-676 addendum 166 (fix1843): a false/null ack is the
		// sender port's definitive "not sent" verdict — it used
		// to resolve here as a landed handoff on every surface
		// riding this helper. It takes the throw path below;
		// a void or object ack (the location card reads its
		// id) stays lawful.
		// fix2004 (HB-676 addendum 215): a primitive/array ack
		// is refused exactly like false/null.
		if (isRefusedAck(ack)) {
			throw new KernelError('service/sender-failed', `${what} sender port refused the send`, {})
		}

		return ack
	} catch (error) {
		if (isKernelErrorValue(error)) {
			throw error
		}

		return serviceFail('sender-failed', `${what} sender port failed`, {
			reason: safeErrorMessage(error)
		})
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer)
		}
	}
}

// HB-676 addenda 155/156: a sender verdict can carry the
// may-still-deliver mark in its context (lock-timeout hold,
// send-timeout, bounded handoff) even when its code is not
// this relay's own timeout code. The failure entry must
// inherit that mark — dropping it reads as a certain
// failure a host would blindly retry into a duplicate.
// The context read is guarded: a throwing accessor must
// not abort the capture.
const errorMayStillDeliver = (error: unknown, code: string): boolean => {
	if (code === 'service/broadcast-send-timeout' || code === 'service/sender-timeout') {
		return true
	}

	if (!isKernelErrorValue(error)) {
		return false
	}

	try {
		return error.context?.['mayStillDeliver'] === true
	} catch {
		return false
	}
}

// HB-1004 addenda 58/64: read a sender port's send method
// exactly once and pin it for the whole call — a getter flip
// split one logical send across two transports, and a
// throwing second read escaped as a raw Error. Returns
// undefined for a missing/throwing/non-function method; the
// caller raises its own structured no-sender refusal.
const pinSend = <S extends { send: (...args: never[]) => Promise<unknown> }>(sender: unknown): S['send'] | undefined => {
	// HB-975 addendum 28: an array carrying a send property is
	// not a sender port.
	// fix2310/fix2314/fix2315: a sender object or send
	// function carrying definitive failure fields is no
	// sender either — the caller's own no-sender verdict
	// judges it, before any send.
	if (sender === null || sender === undefined || typeof sender !== 'object' || isArrayValue(sender) || hasDefinitiveFields(sender)) {
		return undefined
	}

	try {
		const send = (sender as S).send
		return isLiveFunction(send) && !hasDefinitiveFields(send) ? send : undefined
	} catch {
		return undefined
	}
}

// HB-1004 addendum 78: an own 'length' property shadows the
// typed-array length, so actually-empty audio could claim bytes
// at the gates below. Read the prototype getter.
const typedArrayLengthGetter = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array.prototype) as object,
	'length'
)?.get
const actualByteLength = (value: Uint8Array): number =>
	typedArrayLengthGetter === undefined ? value.length : (typedArrayLengthGetter.call(value) as number)

// HB-1004 addendum 82: stringifying a foreign error can itself
// throw (a throwing message getter, a hostile toString) — inside a
// failure-capture catch that raw throw replaced the recorded
// failure and aborted the surrounding recovery (later broadcast
// recipients were never attempted). Render defensively and cap
// the text like every other caller-supplied string.
const safeErrorMessage = (error: unknown): string => {
	try {
		const text = error instanceof Error ? error.message : String(error)
		// HB-1018 addendum 116: a raw slice landing between surrogate
		// halves manufactured a U+FFFD artifact in the echoed cause;
		// the kernel renderer drops the dangling half instead.
		return typeof text === 'string' ? sliceWellFormed(text, 512) : 'unknown error'
	} catch {
		return 'unknown error'
	}
}

const reqFiniteInRange = (value: unknown, what: string, min: number, max: number, code: string): number => {
	if (typeof value !== 'number' || !Number.isFinite(value) || (value as number) < min || (value as number) > max) {
		return serviceFail(code, `${what} must be a finite number in ${min}..${max}`, { what })
	}

	return value as number
}

/** Sender port for surfaces whose payload is finished proto bytes rather than a content value. */
export type RelayProtoSender = (chatJid: string, protoBytes: Uint8Array) => Promise<unknown>

// ---- L: broadcast-list relay ------------------------------------------------------

/** Local v3 bound on one broadcast relay fan-out (see the fragment entry). */
export const MAX_BROADCAST_JIDS = 256

/**
 * Options a relay sender port accepts on one send: the message
 * secret the single shared build stamped, forwarded so the sender
 * rebuilds the IDENTICAL proto instead of stamping a fresh random
 * secret per send (HB-616). This extends the builder sender
 * contract inside this module's own types: `MessagesService.send`
 * already accepts a caller secret through its send options, so the
 * messages service satisfies this port as-is; a host wrapper typed
 * strictly as BuilderSender must forward the third argument for the
 * parity to hold through it.
 */
export interface RelaySendOptions {
	messageSecret?: Uint8Array
	/**
	 * Parity options (HB-740 / HB-743 / HB-745): the relay's own
	 * validation build is made with the legacy shape kept and
	 * mentions unreconciled, so a sender that rebuilds for delivery
	 * (the messages service) must be told to build the same way —
	 * otherwise the bytes that leave are a converted/reconciled
	 * rebuild and the returned protoBytes are not what was sent.
	 */
	legacyInteractive?: boolean
	mentionFormat?: 'pn' | 'lid' | 'keep'
}

export interface BroadcastRelaySender {
	send: (chatJid: string, content: ContentInput, opts?: RelaySendOptions) => Promise<unknown>
}

/**
 * Caller options for one broadcast relay (HB-753): the catalog rule
 * is that a relay preserves the legacy buttons/list shape unless
 * asked otherwise, so `legacyInteractive` defaults to true (the
 * HB-740 parity behaviour). Passing false asks for the send path's
 * legacy-to-native conversion instead — the relay's single shared
 * build is then made WITH the conversion and every per-JID send is
 * told to convert the same way, so the returned protoBytes are the
 * converted bytes actually sent, never the legacy build nobody
 * received (or vice versa).
 */
export interface BroadcastRelayOptions {
	legacyInteractive?: boolean
	/**
	 * Bound on one per-recipient send, in milliseconds
	 * (HB-676 addendum 99): a recipient whose send has not
	 * settled within the bound records a
	 * 'service/broadcast-send-timeout' failure and the
	 * fan-out moves on, instead of one hung recipient
	 * blocking every recipient behind it forever. Must be
	 * a positive safe integer when supplied. Without this
	 * option the sender port contract is must-settle.
	 */
	sendTimeoutMs?: number
}

export interface BroadcastRelayFailure {
	jid: string
	code: string
	message: string
	/**
	 * True when the failure is a send timeout (HB-676
	 * addendum 117): the bound cannot cancel the sender
	 * call, so the message may yet be delivered to this
	 * recipient — retrying the entry blindly can
	 * duplicate it. Absent for certain failures.
	 */
	mayStillDeliver?: boolean
}

export interface BroadcastRelayResult {
	/** The deduplicated broadcast JIDs the relay was attempted against, in caller order. */
	jids: string[]
	/** The single shared build of the content (generate/relay parity: built once, relayed as-is). */
	protoBytes: Uint8Array
	requiresBiz: boolean
	messageSecret?: Uint8Array
	delivered: string[]
	failures: BroadcastRelayFailure[]
}

/** The canonical spelling of a device address: leading zeros drop, the device suffix stays (HB-737 addendum 8). */
const canonicalDeviceJid = (entry: string): string => {
	const parsed = parseJid(entry)
	if (parsed === undefined) {
		return entry
	}

	const user = parsed.user.replace(/^0+(?=\d)/, '')
	// fix1367 (HB-858 addendum 26): the hosted spellings fold
	// onto their plain class twins — one device named in its
	// hosted form and its plain form validated and
	// distributed twice.
	const server = parsed.server === 'hosted' ? 's.whatsapp.net' : parsed.server === 'hosted.lid' ? 'lid' : parsed.server
	// HB-858 addendum 29 (fix1811): device 0 is the bare
	// primary spelling — keeping an explicit :0 validated
	// the same primary device twice in one list.
	return parsed.device === undefined || parsed.device === 0 ? `${user}@${server}` : `${user}:${parsed.device}@${server}`
}

/**
 * HB-858 addendum 12: the canonical spelling of one broadcast
 * list address — device-stripped, with the digit user part
 * free of leading zeros. One list spelled three ways is one
 * list; keyed verbatim it was delivered three times.
 */
const canonicalBroadcastJid = (entry: string): string => {
	const parsed = parseJid(entry)
	if (parsed === undefined) {
		return entry
	}

	return `${parsed.user.replace(/^0+(?=\d)/, '')}@${parsed.server}`
}

/**
 * Validates a caller-supplied broadcast JID list: an array of
 * 1..MAX_BROADCAST_JIDS entries, every entry a broadcast list
 * address — classified `broadcast` with a digit user part, so
 * ghost addresses and the named status surface are refused
 * (HB-858 addendum 12). Duplicates collapse on the canonical
 * spelling keeping first-seen order (the local v3 decision
 * recorded in the fragment), and the canonical spellings are
 * what the relay sends to. Anything else is rejected
 * structurally before any send happens.
 */
export const validateBroadcastJidList = (input: unknown): string[] => {
	// HB-1004 addendum 261: the walk reads the caller's live
	// list — a throwing length, element getter or iterator
	// used to escape raw from this boundary. Every read
	// below runs under one guard: an unreadable list takes
	// the same structured refusal as a malformed one.
	try {
		return validateBroadcastJidListInner(input)
	} catch (error) {
		if (isKernelErrorValue(error)) {
			throw error
		}

		return serviceFail('broadcast-invalid-list', 'a broadcast relay list could not be read (an accessor threw)')
	}
}

const validateBroadcastJidListInner = (input: unknown): string[] => {
	// fix2260: a lawful list array carrying definitive
	// failure fields is a list stated failed — it takes
	// the malformed-list verdict, never the relay.
	if (!isArrayValue(input) || input.length === 0 || hasDefinitiveFields(input)) {
		return serviceFail('broadcast-invalid-list', 'a broadcast relay needs a non-empty array of broadcast JIDs')
	}

	if (input.length > MAX_BROADCAST_JIDS * 64) {
		return serviceFail('broadcast-invalid-list', `a broadcast relay list is capped at ${MAX_BROADCAST_JIDS} JIDs`, {
			count: input.length
		})
	}

	// HB-1004 addendum 34: snapshot the elements once — a Proxy
	// length answered the cap check with 1 and the iterator
	// with 300.
	// HB-982 addendum 60: validation and dedupe run during the
	// snapshot walk and the cap counts unique validated JIDs —
	// capping the raw snapshot first refused 256 copies of one
	// JID plus one distinct tail although the relay set holds
	// two. A separate examined budget keeps a lying iterator
	// bounded.
	const seen = new Set<string>()
	const jids: string[] = []
	let examined = 0
	for (const entry of input as unknown[]) {
		examined++
		if (examined > MAX_BROADCAST_JIDS * 64) {
			return serviceFail('broadcast-invalid-list', `a broadcast relay list is capped at ${MAX_BROADCAST_JIDS} JIDs`, {
				count: examined
			})
		}
		// HB-982 addendum 28: the entry STRING is capped too, not
		// only the list count — a 200.010-character target was
		// accepted verbatim.
		if (typeof entry !== 'string' || entry.length === 0 || entry.length > 256 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(entry)) {
			return serviceFail('broadcast-invalid-list', 'every broadcast JID must be a non-empty string within the length cap')
		}

		if (classifyAddress(entry) !== 'broadcast') {
			return serviceFail('broadcast-invalid-list', 'every relay target must be a broadcast address', { jid: entry })
		}

		// HB-858 addendum 12: the classification alone let
		// ghost addresses through — 'abc@broadcast' names no
		// list, and 'status@broadcast' is the status surface,
		// not a list a generic sender may deliver to. A
		// broadcast list carries a digit user part.
		// HB-858 addendum 14: the digit part takes the send
		// path's 32-digit segment cap — a 40-digit ghost
		// list the service refuses used to relay here.
		const parsed = parseJid(entry)
		if (parsed === undefined || !isNonZeroDigitSegment(parsed.user)) {
			return serviceFail('broadcast-invalid-list', 'every relay target must be a broadcast list address with a digit user part', { jid: entry })
		}

		const canonical = canonicalBroadcastJid(entry)
		if (!seen.has(canonical)) {
			if (jids.length >= MAX_BROADCAST_JIDS) {
				return serviceFail('broadcast-invalid-list', `a broadcast relay list is capped at ${MAX_BROADCAST_JIDS} JIDs`, {
					count: jids.length + 1
				})
			}

			seen.add(canonical)
			jids.push(canonical)
		}
	}

	return jids
}

/** Broadcast-list relay over an injected sender port. One instance, no module-level state. */
export class BroadcastRelay {
	constructor(private readonly sender?: BroadcastRelaySender) {}

	async relay(jidListInput: unknown, content: ContentInput, optionsInput?: BroadcastRelayOptions): Promise<BroadcastRelayResult> {
		// The relay options are shape-validated at the boundary
		// (HB-753): a JS host supplying a non-object options value, or
		// a non-boolean legacyInteractive, is refused structurally
		// instead of being silently read as the default.
		if (optionsInput !== undefined && !isRecord(optionsInput)) {
			return serviceFail('invalid-request', 'broadcast relay options must be an object when supplied')
		}

		// HB-1004 addendum 126: a throwing options getter is the
		// structured invalid-request verdict, never a raw escape.
		let legacyOption: unknown
		let sendTimeoutOption: unknown
		if (optionsInput !== undefined) {
			rejectUnknownRelayKeys(optionsInput as Record<string, unknown>, new Set(['legacyInteractive', 'sendTimeoutMs']), serviceFail, 'invalid-request', 'broadcast relay options')
		}

		try {
			legacyOption = (optionsInput as Record<string, unknown> | undefined)?.['legacyInteractive']
			sendTimeoutOption = (optionsInput as Record<string, unknown> | undefined)?.['sendTimeoutMs']
		} catch {
			return serviceFail('invalid-request', 'broadcast relay options could not be read')
		}
		if (legacyOption !== undefined && typeof legacyOption !== 'boolean') {
			return serviceFail('invalid-request', 'broadcast relay legacyInteractive must be a boolean when supplied')
		}

		// HB-676 addendum 99: the per-recipient send bound
		// takes the count domain — a fractional or zero bound
		// is a host mistake, not a silent "no timeout".
		if (sendTimeoutOption !== undefined && (typeof sendTimeoutOption !== 'number' || !Number.isSafeInteger(sendTimeoutOption) || sendTimeoutOption < 1)) {
			return serviceFail('invalid-request', 'broadcast relay sendTimeoutMs must be a positive safe integer when supplied')
		}

		const sendTimeoutMs = sendTimeoutOption === undefined ? undefined : Math.min(2_147_483_647, sendTimeoutOption as number)

		// HB-975 addendum 28: an array carrying a send()
		// property is no sender port — the absent-sender
		// verdict precedes list validation, as the
		// construction-level fact it is.
		if (this.sender === undefined || isArrayValue(this.sender)) {
			return serviceFail(
				'broadcast-no-sender',
				'this broadcast relay was created without a sender port; build the content yourself and deliver it per JID'
			)
		}

		const jids = validateBroadcastJidList(jidListInput)

		const legacyInteractive = legacyOption !== false
		// HB-1004 addendum 4: snapshot the content once — the
		// validation build, every per-JID send and the reported
		// protoBytes must name the same message, not whatever a
		// caller mutation during an earlier send turned it into.
		content = snapshotPlainValue(content) as ContentInput
		// Built once through the shared outgoing builder: an unencodable
		// content fails here, before any per-JID send is attempted. The
		// build carries the caller's legacy decision (HB-753): with
		// conversion requested it is made with legacyInteractive: false,
		// exactly the build the per-JID send path performs, so the
		// returned protoBytes are the bytes that leave.
		const built = buildOutgoing(content, { legacyInteractive })
		// HB-975 addendum 28: an array carrying a send()
		// property is no sender port.
		if (this.sender === undefined || isArrayValue(this.sender)) {
			return serviceFail(
				'broadcast-no-sender',
				'this broadcast relay was created without a sender port; build the content yourself and deliver it per JID'
			)
		}

		const sender = this.sender as BroadcastRelaySender
		// HB-1004 addendum 58: pin send once for the whole relay
		// instead of re-reading the getter per recipient.
		const send = pinSend<BroadcastRelaySender>(sender)
		// HB-1004 addendum 82: the absent-sender refusal belongs
		// before the loop — inside the per-recipient try it was
		// caught as that recipient's send failure, so a sender
		// with no send() resolved with N failures instead of the
		// structured sender-absent refusal.
		if (send === undefined) {
			return serviceFail('broadcast-no-sender', 'this broadcast relay sender port has no send() method')
		}

		const delivered: string[] = []
		const failures: BroadcastRelayFailure[] = []
		for (const jid of jids) {
			try {
				// The validation build's secret rides along on every
				// per-JID send (HB-616): without it each send rebuilt
				// the content with a FRESH random secret, so the
				// returned protoBytes / messageSecret matched nothing
				// that was ever sent. With it, every send stamps the
				// one shared secret and the returned build IS the build
				// each recipient received. The parity options ride
				// along too (HB-740 / HB-753): the validation build
				// was made with the caller's legacy decision and the
				// caller's mention forms, so the sender is told to
				// build the same way — its default rebuild converts
				// the shape and reconciles mentions through its
				// identity map, and the returned protoBytes then
				// named bytes no recipient ever received.
				// A fresh copy per recipient: a sender mutating the
				// content it was handed must not rewrite the next
				// recipient's message (HB-1004 addendum 4). The
				// secret is copied per recipient the same way
				// (HB-1004 addendum 52): the one built secret used
				// to ride as a live alias to every recipient and
				// into the result, so the first sender's mutation
				// rewrote what later recipients stamped and what
				// the result reported.
				const sendPromise = adoptThenable(send.call(sender, jid, snapshotPlainValue(content) as ContentInput, {
					legacyInteractive,
					mentionFormat: 'keep',
					...(built.messageSecret !== undefined ? { messageSecret: new Uint8Array(built.messageSecret) } : {})
				}))
				let ack: unknown
				if (sendTimeoutMs === undefined) {
					ack = await sendPromise
				} else {
					// HB-676 addendum 99: the send races a
					// relay-owned timer, cleared the moment
					// the send settles; a recipient settling
					// after its timeout settles into handlers
					// already attached, never an orphan.
					ack = await new Promise<unknown>((resolve, reject) => {
						const timer = setTimeout(() => {
							reject(
								new KernelError(
									'service/broadcast-send-timeout',
									`the broadcast send to ${jid} did not settle within ${sendTimeoutMs} ms and may still be delivered`,
									{
										jid,
										sendTimeoutMs,
										mayStillDeliver: true
									}
								)
							)
						}, sendTimeoutMs)
						sendPromise.then(
							(value) => {
								clearTimeout(timer)
								resolve(value)
							},
							(error: unknown) => {
								clearTimeout(timer)
								reject(error)
							}
						)
					})
				}

				// HB-676 addendum 165 (fix1842): judge the ack
				// before recording delivery — a false/null ack
				// is a certain failure (no mayStillDeliver),
				// not a delivered recipient the host must not
				// retry. Void/object acks stay lawful.
				// fix2005 (HB-676 addendum 216): primitive/array
				// acks record a failure, never a delivery.
				if (isRefusedAck(ack)) {
					throw new KernelError('service/broadcast-send-failed', `the broadcast send to ${jid} was refused by the sender port`, { jid })
				}

				delivered.push(jid)
			} catch (error) {
				const code = isKernelErrorValue(error) ? (safeErrorCode(error) ?? 'service/broadcast-send-failed') : 'service/broadcast-send-failed'
				failures.push({
					jid,
					// HB-1004 addendum 186: the code read is
					// guarded — a throwing code getter used
					// to escape this capture raw and abort
					// the fan-out before later recipients
					// were attempted.
					code,
					message: safeErrorMessage(error),
					// HB-676 addendum 117: a timeout failure is
					// its own class — the send may still land,
					// so the entry is marked may-still-deliver
					// instead of reading as a certain failure
					// a host would blindly retry. Addendum 155:
					// a sender verdict carrying the mark in its
					// context (lock-timeout hold, send-timeout)
					// inherits it here too.
					...(errorMayStillDeliver(error, code) ? { mayStillDeliver: true } : {})
				})
			}
		}

		const result: BroadcastRelayResult = {
			jids,
			protoBytes: built.protoBytes,
			requiresBiz: built.requiresBiz,
			delivered,
			failures
		}
		if (built.messageSecret !== undefined) {
			// A separate copy (HB-1004 addendum 52): the result
			// must not alias the build the sends were stamped from.
			result.messageSecret = new Uint8Array(built.messageSecret)
		}

		return result
	}
}

/** Convenience: relay one content value to a broadcast JID list through a sender port. */
export const broadcastJidList = async (
	sender: BroadcastRelaySender,
	jidList: unknown,
	content: ContentInput,
	options?: BroadcastRelayOptions
): Promise<BroadcastRelayResult> => {
	return new BroadcastRelay(sender).relay(jidList, content, options)
}

// ---- L2: sender-key broadcast-list relay (HB-1062) ---------------------------------

/**
 * HB-1062: a business broadcast list is addressed as one
 * `<id>@broadcast` chat and fanned out sender-key style,
 * like a group — one stanza to the list address, the
 * sender key distributed to the member devices behind the
 * port. The per-JID BroadcastRelay above cannot express
 * that shape (it sends individually per recipient), so the
 * list surface rides its own port: `sendSenderKey` puts
 * the one sender-key stanza on the wire for the list,
 * `distributeSenderKey` (when the port offers it) carries
 * the key distribution to the member devices first, and
 * `retryToDevice` is the recorded retry form — the stanza
 * re-sent with `to` naming the list and `participant`
 * naming the one device, without a participants node.
 */
export interface BroadcastListSender {
	sendSenderKey: (listJid: string, protoBytes: Uint8Array, opts?: RelaySendOptions) => Promise<unknown>
	distributeSenderKey?: (listJid: string, deviceJids: string[]) => Promise<unknown>
	retryToDevice: (listJid: string, participantDeviceJid: string, protoBytes: Uint8Array) => Promise<unknown>
}

/** Local v3 bound on the member devices one list distribution names. */
export const MAX_BROADCAST_LIST_DEVICES = 1024

export interface BroadcastListRelayResult {
	/** Canonical list address the stanza was sent to. */
	listJid: string
	/** The single shared build of the content (generate/relay parity: built once, sent as-is). */
	protoBytes: Uint8Array
	requiresBiz: boolean
	messageSecret?: Uint8Array
	/** Member devices the sender-key distribution was attempted for, in caller order. */
	distributedTo: string[]
	failures: BroadcastRelayFailure[]
}

/**
 * Pin one named method of a sender port, read exactly once
 * (the pinSend discipline, per method name). fix2311: a
 * sender or method carrying definitive failure fields
 * answers null, distinct from an absent method's undefined,
 * so an optional method stated failed is refused at the
 * gate instead of silently skipped.
 */
const pinPortMethod = (sender: unknown, method: string): ((...args: never[]) => Promise<unknown>) | undefined | null => {
	if (sender === null || sender === undefined || typeof sender !== 'object' || isArrayValue(sender)) {
		return undefined
	}

	if (hasDefinitiveFields(sender)) {
		return null
	}

	try {
		const fn = (sender as Record<string, unknown>)[method]
		if (hasDefinitiveFields(fn)) {
			return null
		}

		return isLiveFunction(fn) ? (fn as (...args: never[]) => Promise<unknown>) : undefined
	} catch {
		return undefined
	}
}

const isDigitDeviceAddress = (value: string): boolean => {
	const kind = classifyAddress(value)
	if (kind !== 'user-pn' && kind !== 'user-lid') {
		return false
	}

	const parsed = parseJid(value)
	// HB-858 addendum 20: a member device past the keyable
	// range names no device the distribution may address.
	return parsed !== undefined && isNonZeroDigitSegment(parsed.user) && deviceIndexOf(value) !== undefined
}

/**
 * Validate the member-device list of one broadcast-list
 * distribution (HB-1062): 1..MAX_BROADCAST_LIST_DEVICES
 * user addresses (a device suffix is kept — distribution
 * is per device), deduplicated on the full device form.
 */
export const validateBroadcastListDevices = (input: unknown): string[] => {
	// HB-1004 addendum 307: the walk reads the caller's
	// live list — a throwing length or element escaped
	// raw, and a length answering small at the cap check
	// then growing with the index walked without bound.
	// Every read below runs under one guard, the sibling
	// validateBroadcastJidList discipline: an unreadable
	// list takes the same structured refusal as a
	// malformed one.
	try {
		return validateBroadcastListDevicesInner(input)
	} catch (error) {
		if (isKernelErrorValue(error)) {
			throw error
		}

		return serviceFail('broadcast-list-invalid-devices', 'a broadcast-list device list could not be read (an accessor threw)')
	}
}

const validateBroadcastListDevicesInner = (input: unknown): string[] => {
	// fix2311: a lawful devices array carrying definitive
	// failure fields is a device list stated failed.
	if (!isArrayValue(input) || input.length === 0 || hasDefinitiveFields(input)) {
		return serviceFail('broadcast-list-invalid-devices', 'a broadcast-list distribution needs a non-empty array of member device JIDs')
	}

	if (input.length > MAX_BROADCAST_LIST_DEVICES * 64) {
		return serviceFail('broadcast-list-invalid-devices', `a broadcast-list distribution is capped at ${MAX_BROADCAST_LIST_DEVICES} devices`, {
			count: input.length
		})
	}

	// The snapshot walk validates and dedupes as it goes:
	// the cap counts unique validated devices in-loop,
	// and a separate examined budget (the sibling's
	// MAX*64) bounds a lying iterator whose length
	// answers small once and grows with the index.
	const devices: string[] = []
	const seen = new Set<string>()
	let examined = 0
	for (const entry of input as unknown[]) {
		examined += 1
		if (examined > MAX_BROADCAST_LIST_DEVICES * 64) {
			return serviceFail('broadcast-list-invalid-devices', `a broadcast-list distribution is capped at ${MAX_BROADCAST_LIST_DEVICES} devices`, {
				count: examined
			})
		}

		if (typeof entry !== 'string' || entry.length === 0 || entry.length > 512 || !isDigitDeviceAddress(entry)) {
			return serviceFail('broadcast-list-invalid-devices', 'every broadcast-list member must be a user device address', {
				index: examined - 1
			})
		}

		// HB-737 addendum 8: the device spelling
		// canonicalises like the broadcast list's own —
		// a leading-zero device and its canonical form
		// are one device, and the canonical spelling is
		// what the distribution names. The device suffix
		// stays: distribution is per device, so two
		// devices of one user are two members.
		const canonical = canonicalDeviceJid(entry)
		if (!seen.has(canonical)) {
			if (devices.length >= MAX_BROADCAST_LIST_DEVICES) {
				return serviceFail('broadcast-list-invalid-devices', `a broadcast-list distribution is capped at ${MAX_BROADCAST_LIST_DEVICES} devices`, {
					count: devices.length + 1
				})
			}

			seen.add(canonical)
			devices.push(canonical)
		}
	}

	return devices
}

/** Validate one broadcast-list address and answer its canonical spelling. */
const validateBroadcastListJid = (input: unknown): string => {
	const [listJid] = validateBroadcastJidList([input])
	return listJid as string
}

export class BroadcastListRelay {
	constructor(private readonly sender?: BroadcastListSender) {}

	/**
	 * Send one content value to a broadcast list sender-key
	 * style (HB-1062): the content is built once through the
	 * shared outgoing builder, the sender key is distributed
	 * to the member devices when the port offers
	 * distribution, and one sender-key stanza goes to the
	 * list address. A distribution failure is recorded and
	 * the send still proceeds — the retry form below is how
	 * an undistributed device recovers.
	 */
	async relay(listJidInput: unknown, deviceJidsInput: unknown, content: ContentInput, optionsInput?: BroadcastRelayOptions): Promise<BroadcastListRelayResult> {
		if (optionsInput !== undefined && !isRecord(optionsInput)) {
			return serviceFail('invalid-request', 'broadcast-list relay options must be an object when supplied')
		}

		let legacyOption: unknown
		let sendTimeoutOption: unknown
		if (optionsInput !== undefined) {
			rejectUnknownRelayKeys(optionsInput as Record<string, unknown>, new Set(['legacyInteractive', 'sendTimeoutMs']), serviceFail, 'invalid-request', 'broadcast-list relay options')
		}

		try {
			legacyOption = (optionsInput as Record<string, unknown> | undefined)?.['legacyInteractive']
			sendTimeoutOption = (optionsInput as Record<string, unknown> | undefined)?.['sendTimeoutMs']
		} catch {
			return serviceFail('invalid-request', 'broadcast-list relay options could not be read')
		}

		if (legacyOption !== undefined && typeof legacyOption !== 'boolean') {
			return serviceFail('invalid-request', 'broadcast-list relay legacyInteractive must be a boolean when supplied')
		}

		if (sendTimeoutOption !== undefined && (typeof sendTimeoutOption !== 'number' || !Number.isSafeInteger(sendTimeoutOption) || sendTimeoutOption < 1)) {
			return serviceFail('invalid-request', 'broadcast-list relay sendTimeoutMs must be a positive safe integer when supplied')
		}

		const timeoutMs = sendTimeoutOption === undefined ? DEFAULT_RELAY_TIMEOUT_MS : Math.min(MAX_RELAY_TIMER_MS, sendTimeoutOption as number)
		if (this.sender === undefined || isArrayValue(this.sender)) {
			return serviceFail('broadcast-list-no-sender', 'this broadcast-list relay was created without a sender port')
		}

		const sender = this.sender as BroadcastListSender
		const sendSenderKey = pinPortMethod(sender, 'sendSenderKey')
		if (sendSenderKey === undefined || sendSenderKey === null) {
			return serviceFail('broadcast-list-no-sender', 'this broadcast-list relay sender port has no sendSenderKey() method')
		}

		const distributeSenderKey = pinPortMethod(sender, 'distributeSenderKey')
		// fix2311: an optional distribution method stated
		// failed (null) is refused, never silently skipped
		// while the send proceeds undistributed.
		if (distributeSenderKey === null) {
			return serviceFail('broadcast-list-no-sender', 'this broadcast-list relay sender port has no distributeSenderKey() method')
		}
		const listJid = validateBroadcastListJid(listJidInput)
		const devices = validateBroadcastListDevices(deviceJidsInput)
		const legacyInteractive = legacyOption !== false
		content = snapshotPlainValue(content) as ContentInput
		const built = buildOutgoing(content, { legacyInteractive })
		const failures: BroadcastRelayFailure[] = []
		const distributedTo: string[] = []
		if (distributeSenderKey !== undefined) {
			try {
				await sendViaPort('broadcast-list distribution', () => distributeSenderKey.call(sender, listJid as never, [...devices] as never), timeoutMs)
				distributedTo.push(...devices)
			} catch (error) {
				const code = isKernelErrorValue(error) ? (safeErrorCode(error) ?? 'service/broadcast-list-distribution-failed') : 'service/broadcast-list-distribution-failed'
				failures.push({
					jid: listJid,
					code,
					message: safeErrorMessage(error),
					// HB-676 addendum 156: a distribution that
					// timed out may still land — the entry
					// carries the mark instead of reading as
					// a certain failure a retry would double.
					...(errorMayStillDeliver(error, code) ? { mayStillDeliver: true } : {})
				})
			}
		}

		try {
			await sendViaPort(
				'broadcast-list send',
				() =>
					sendSenderKey.call(sender, listJid as never, new Uint8Array(built.protoBytes) as never, {
						legacyInteractive,
						mentionFormat: 'keep',
						...(built.messageSecret !== undefined ? { messageSecret: new Uint8Array(built.messageSecret) } : {})
					} as never),
				timeoutMs
			)
		} catch (error) {
			// HB-1062 addendum 2 (fix1296): a send failure
			// after the distribution phase must not throw
			// the partial verdict away — the caller could
			// not tell "distribution failed AND send
			// failed" (the devices need a re-distribution
			// before any retry can land) from a clean send
			// failure. The structured error keeps the
			// send verdict's own code and message and
			// carries the distribution outcome beside it.
			if (failures.length === 0 && distributedTo.length === 0) {
				throw error
			}

			const code = safeErrorCode(error) ?? 'service/sender-failed'
			let originalContext: Record<string, unknown> = {}
			try {
				if (isKernelErrorValue(error) && error.context !== undefined) {
					originalContext = { ...error.context }
				}
			} catch {
				originalContext = {}
			}

			throw new KernelError(code, safeErrorMessage(error), {
				...originalContext,
				listJid,
				distributedTo: [...distributedTo],
				failures: failures.map((failure) => ({ ...failure }))
			})
		}

		const result: BroadcastListRelayResult = {
			listJid,
			protoBytes: built.protoBytes,
			requiresBiz: built.requiresBiz,
			distributedTo,
			failures
		}
		if (built.messageSecret !== undefined) {
			result.messageSecret = new Uint8Array(built.messageSecret)
		}

		return result
	}

	/**
	 * The recorded retry form (HB-1062): re-send the stanza
	 * bytes with `to` naming the list and `participant`
	 * naming the one device that missed it, without a
	 * participants node. The port owns the stanza shape;
	 * this surface owns the address verdicts.
	 */
	async retry(listJidInput: unknown, participantDeviceInput: unknown, protoBytesInput: unknown, optionsInput?: RelayPortOptions): Promise<{ listJid: string; participant: string }> {
		if (optionsInput !== undefined && !isRecord(optionsInput)) {
			return serviceFail('invalid-request', 'broadcast-list retry options must be an object when supplied')
		}

		if (optionsInput !== undefined) {
			rejectUnknownRelayKeys(optionsInput as Record<string, unknown>, new Set(['timeoutMs']), serviceFail, 'invalid-request', 'broadcast-list retry options')
		}

		const timeoutMs = sanitizeRelayTimeout(hostRead(() => (optionsInput as Record<string, unknown> | undefined)?.['timeoutMs'], () => serviceFail('invalid-request', 'broadcast-list retry options could not be read')), 'broadcast-list retry timeoutMs')
		if (this.sender === undefined || isArrayValue(this.sender)) {
			return serviceFail('broadcast-list-no-sender', 'this broadcast-list relay was created without a sender port')
		}

		const sender = this.sender as BroadcastListSender
		const retryToDevice = pinPortMethod(sender, 'retryToDevice')
		if (retryToDevice === undefined || retryToDevice === null) {
			return serviceFail('broadcast-list-no-sender', 'this broadcast-list relay sender port has no retryToDevice() method')
		}

		const listJid = validateBroadcastListJid(listJidInput)
		const [participant] = validateBroadcastListDevices([participantDeviceInput])
		let protoLength = -1
		try {
			protoLength = protoBytesInput instanceof Uint8Array ? actualByteLength(protoBytesInput) : -1
		} catch {
			protoLength = -1
		}

		if (protoLength <= 0) {
			return serviceFail('broadcast-list-invalid-retry', 'a broadcast-list retry needs the non-empty proto bytes of the original send')
		}

		// HB-982 addendum 163: bytes past the tree's own
		// message proto cap cannot be a build of this tree —
		// refuse before the copy instead of allocating an
		// unbounded duplicate for an impossible stanza.
		if (protoLength > MAX_MESSAGE_PROTO_BYTES) {
			return serviceFail('broadcast-list-invalid-retry', `a broadcast-list retry proto must be at most ${MAX_MESSAGE_PROTO_BYTES} bytes`, {
				length: protoLength
			})
		}

		await sendViaPort('broadcast-list retry', () => retryToDevice.call(sender, listJid as never, participant as never, new Uint8Array(protoBytesInput as Uint8Array) as never), timeoutMs)
		return { listJid, participant: participant as string }
	}
}

/** Convenience: relay one content value to a broadcast list through a sender-key port. */
export const broadcastListSend = async (
	sender: BroadcastListSender,
	listJid: unknown,
	deviceJids: unknown,
	content: ContentInput,
	options?: BroadcastRelayOptions
): Promise<BroadcastListRelayResult> => {
	return new BroadcastListRelay(sender).relay(listJid, deviceJids, content, options)
}

// ---- M: audio loudness normalisation (port-based, PARTIAL) -------------------------

export interface AudioNormalizeParams {
	/** Integrated loudness target in LUFS. Local v3 contract: default -16, range -60..0. */
	targetLufs?: number
	/** True-peak ceiling in dBTP. Local v3 contract: default -1, range -20..0. */
	truePeakDbtp?: number
	/** Optional loudness-range cap in LU. Local v3 contract: range 1..50 when present. */
	loudnessRangeLu?: number
}

export interface ResolvedAudioNormalizeParams {
	targetLufs: number
	truePeakDbtp: number
	loudnessRangeLu?: number
}

export const DEFAULT_TARGET_LUFS = -16
export const DEFAULT_TRUE_PEAK_DBTP = -1

/** Validates and resolves loudness parameters at the boundary; every number is sanitised here. */
export const validateAudioNormalizeParams = (input?: AudioNormalizeParams): ResolvedAudioNormalizeParams => {
	if (input !== undefined && !isRecord(input)) {
		return serviceFail('audio-normalize-invalid-params', 'audio normalisation parameters must be an object when present')
	}

	const record = (input ?? {}) as Record<string, unknown>
	rejectUnknownRelayKeys(record, new Set(['targetLufs', 'truePeakDbtp', 'loudnessRangeLu']), serviceFail, 'audio-normalize-invalid-params', 'audio normalisation parameters')
	// HB-1004 addendum 64: pin each field from one read — the
	// presence check and the range check used to read the same
	// getter twice, so a flip/throw escaped raw.
	const audioFail = (): never => serviceFail('audio-normalize-invalid-params', 'audio normalisation parameters could not be read (an accessor threw)')
	const targetLufs = hostRead(() => record['targetLufs'], audioFail)
	const truePeakDbtp = hostRead(() => record['truePeakDbtp'], audioFail)
	const loudnessRangeLu = hostRead(() => record['loudnessRangeLu'], audioFail)
	const resolved: ResolvedAudioNormalizeParams = {
		targetLufs: targetLufs === undefined ? DEFAULT_TARGET_LUFS : reqFiniteInRange(targetLufs, 'targetLufs', -60, 0, 'audio-normalize-invalid-params'),
		truePeakDbtp: truePeakDbtp === undefined ? DEFAULT_TRUE_PEAK_DBTP : reqFiniteInRange(truePeakDbtp, 'truePeakDbtp', -20, 0, 'audio-normalize-invalid-params')
	}
	if (loudnessRangeLu !== undefined) {
		resolved.loudnessRangeLu = reqFiniteInRange(loudnessRangeLu, 'loudnessRangeLu', 1, 50, 'audio-normalize-invalid-params')
	}

	return resolved
}

/**
 * Processor port: given raw audio bytes and the validated parameters,
 * return normalised audio bytes. The processing engine behind this
 * port is NOT recorded in this tree; implementations belong to the
 * host.
 */
export type AudioNormalizeProcessor = (input: {
	audio: Uint8Array
	params: ResolvedAudioNormalizeParams
}) => Promise<Uint8Array>

export interface AudioNormalizeResult {
	audio: Uint8Array
	params: ResolvedAudioNormalizeParams
}

// HB-1004 addendum 244: instanceof runs getPrototypeOf on
// the host value — a revoked proxy throws afresh inside
// the shape probe, replacing the structured refusal the
// probe exists to produce.
const isBytes = (value: unknown): value is Uint8Array => {
	try {
		return value instanceof Uint8Array
	} catch {
		return false
	}
}

// fix2099 (HB-982 addendum 247): audio bytes are copied
// across the processor port in both directions, so both
// arms take a written byte cap (the neighbouring audio
// surfaces' 16 MiB) judged before either copy is made.
const MAX_AUDIO_NORMALIZE_BYTES = 16 * 1024 * 1024

const reqAudioBytes = (value: unknown): Uint8Array => {
	// fix2313: lawful audio bytes carrying definitive
	// failure fields are audio stated failed.
	if (!isBytes(value) || actualByteLength(value) === 0 || hasDefinitiveFields(value)) {
		return serviceFail('audio-normalize-invalid-audio', 'audio normalisation needs a non-empty Uint8Array of audio bytes')
	}

	if (actualByteLength(value) > MAX_AUDIO_NORMALIZE_BYTES) {
		return serviceFail('audio-normalize-invalid-audio', `audio normalisation input must be at most ${MAX_AUDIO_NORMALIZE_BYTES} bytes`, {
			length: actualByteLength(value)
		})
	}

	return value as Uint8Array
}

/** Loudness normaliser with an injectable processor port. One instance, no module-level state. */
export class AudioNormalizer {
	private readonly timeoutMs: number

	constructor(
		private readonly processor?: AudioNormalizeProcessor,
		options?: RelayPortOptions
	) {
		if (options !== undefined && !isRecord(options)) {
			serviceFail('invalid-request', 'audio normaliser options must be an object when supplied')
		}

		if (options !== undefined) {
			rejectUnknownRelayKeys(options as Record<string, unknown>, new Set(['timeoutMs']), serviceFail, 'invalid-request', 'audio normaliser options')
		}

		this.timeoutMs = sanitizeRelayTimeout(hostRead(() => (options as Record<string, unknown> | undefined)?.['timeoutMs'], () => serviceFail('invalid-request', 'audio normaliser options could not be read')), 'audio normaliser timeoutMs')
	}

	async normalizeAudio(audioInput: unknown, paramsInput?: AudioNormalizeParams): Promise<AudioNormalizeResult> {
		const audio = reqAudioBytes(audioInput)
		const params = validateAudioNormalizeParams(paramsInput)
		// HB-1004 addendum 346: a revoked callable processor
		// is no processor — typeof alone let it through to a
		// processor-failed verdict where an absent processor
		// takes no-processor. A present non-function keeps
		// the guarded-call processor-failed verdict.
		// fix2313: a processor function carrying definitive
		// failure fields is a processor stated failed — the
		// processor-failed verdict, before any processing.
		if (hasDefinitiveFields(this.processor)) {
			return serviceFail('audio-normalize-processor-failed', 'the audio normalisation processor failed')
		}

		if (this.processor === undefined || (typeof this.processor === 'function' && !isLiveFunction(this.processor))) {
			return serviceFail(
				'audio-normalize-no-processor',
				'no audio normalisation processor is configured: the recorded surface is loudness normalisation, but no processing engine is recorded in this tree, so a processor port must be injected'
			)
		}

		let raw: unknown
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			// Copies across the port boundary (HB-1004 addendum
			// 52): the caller's audio buffer and the resolved
			// params object used to ride as live aliases, so a
			// processor mutating either rewrote the caller's
			// input and the params this result reports.
			// HB-1043 addendum 14: the processor await is
			// bounded — a processor that never settles used
			// to hang the surface with no verdict.
			raw = await Promise.race([
				adoptThenable((this.processor as AudioNormalizeProcessor)({
					audio: new Uint8Array(audio),
					params: snapshotPlainValue(params) as ResolvedAudioNormalizeParams
				})),
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => {
						reject(
							new KernelError('service/audio-normalize-processor-timeout', `the audio normalisation processor did not settle within ${this.timeoutMs} ms`, {
								timeoutMs: this.timeoutMs
							})
						)
					}, this.timeoutMs)
				})
			])
		} catch (error) {
			if (isKernelErrorValue(error)) {
				throw error
			}

			return serviceFail('audio-normalize-processor-failed', 'the audio normalisation processor failed', {
				reason: safeErrorMessage(error)
			})
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer)
			}
		}

		if (!isBytes(raw) || actualByteLength(raw) === 0) {
			return serviceFail('audio-normalize-invalid-response', 'the audio normalisation processor must answer with a non-empty Uint8Array')
		}

		// fix2099 (HB-982 addendum 247): the processor's
		// answer takes the same cap before the copy back.
		if (actualByteLength(raw) > MAX_AUDIO_NORMALIZE_BYTES) {
			return serviceFail('audio-normalize-invalid-response', `the audio normalisation processor must answer with at most ${MAX_AUDIO_NORMALIZE_BYTES} bytes`, {
				length: actualByteLength(raw)
			})
		}

		return { audio: new Uint8Array(raw as Uint8Array), params }
	}
}

/** Convenience matching the recorded surface name: normalise audio through an injected processor. */
export const normalizeAudioWith = async (
	processor: AudioNormalizeProcessor,
	audio: unknown,
	params?: AudioNormalizeParams,
	options?: RelayPortOptions
): Promise<AudioNormalizeResult> => {
	return new AudioNormalizer(processor, options).normalizeAudio(audio, params)
}

// ---- N: keep / unkeep keep-in-chat (port-based, PARTIAL) ----------------------------

/**
 * Validates a message key at the boundary for keep operations: chat
 * and id are required non-empty strings; participant and fromMe are
 * shape-checked when present.
 */
// HB-953 addendum 2: a keep key names a message in a real
// chat — the chat must be a known digit chat domain and a
// participant a digit user address, the same bindings the
// receive pipeline mints store keys under. A channel, group
// or status participant, or a foreign-domain chat, used to
// reach the port verbatim.
// HB-858 addendum 14: the bindings take the send path's
// segment cap and interop form — a 40-digit ghost chat the
// service refuses used to reach the port as a keep key.
const isKeepChatAddress = (jid: string): boolean => {
	const interop = parseInteropJid(jid)
	// HB-746 addendum 6 (fix1940): the interop arm binds its
	// server like fix1773's copy — an interop-shaped user
	// part on a channel/group/broadcast/ghost domain, or
	// with an unkeyable device, named a ghost chat the keep
	// port accepted verbatim.
	if (
		interop !== undefined &&
		(interop.server === 'interop' ||
			interop.server === 's.whatsapp.net' ||
			interop.server === 'hosted' ||
			interop.server === 'lid' ||
			interop.server === 'hosted.lid')
	) {
		return isNonZeroDigitSegment(interop.user) && deviceIndexOf(jid) !== undefined
	}

	const parsed = parseJid(jid)
	if (parsed === undefined) {
		return false
	}

	switch (classifyAddress(jid)) {
		case 'user-pn':
		case 'user-lid':
			// HB-858 addendum 20: the keep bindings take
			// addendum 19's device arms with the relay
			// gate above — one target, one verdict.
			return isNonZeroDigitSegment(parsed.user) && deviceIndexOf(jid) !== undefined
		case 'newsletter':
			// fix1292: a channel address carries no
			// device suffix (addendum 22's verdict) —
			// the keep arm shared the user arm's
			// keyable test.
			return isNonZeroDigitSegment(parsed.user) && deviceIndexOf(jid) === 0
		case 'broadcast':
			// fix1962 (HB-858 addendum 31): a keep key naming a
			// device-suffixed list address names no chat.
			return isNonZeroDigitSegment(parsed.user) && deviceIndexOf(jid) === 0
		case 'group': {
			const segments = parsed.user.split('-')
			return segments.length <= 2 && segments.every(isNonZeroDigitSegment) && deviceIndexOf(jid) === 0
		}

		default:
			return false
	}
}
const isKeepParticipantAddress = (jid: string): boolean => {
	// fix1940: a lawful interop participant binds with the
	// same server/device discipline as the chat arm — it
	// used to be refused outright, so a genuine interop
	// message key could not be stated whole.
	const interop = parseInteropJid(jid)
	if (
		interop !== undefined &&
		(interop.server === 'interop' ||
			interop.server === 's.whatsapp.net' ||
			interop.server === 'hosted' ||
			interop.server === 'lid' ||
			interop.server === 'hosted.lid')
	) {
		return isNonZeroDigitSegment(interop.user) && deviceIndexOf(jid) !== undefined
	}

	const kind = classifyAddress(jid)
	if (kind !== 'user-pn' && kind !== 'user-lid') {
		return false
	}

	const parsed = parseJid(jid)
	return parsed !== undefined && isNonZeroDigitSegment(parsed.user) && deviceIndexOf(jid) !== undefined
}

export const validateKeepMessageKey = (input: unknown): MessageKeyInput => {
	if (!isRecord(input)) {
		return serviceFail('keep-in-chat-invalid-key', 'a keep operation needs a message key object')
	}

	const record = input as Record<string, unknown>
	rejectUnknownRelayKeys(record, new Set(['chat', 'id', 'fromMe', 'participant']), serviceFail, 'keep-in-chat-invalid-key', 'a keep message key')
	const reqKeyString = (value: unknown, what: string): string => {
		// HB-1018 addendum 1: a whitespace-bearing key field
		// names no message — refuse it like the empty string.
		// HB-858 addendum 14: the 256-character caller cap
		// joins it — a 5.000-character id reached the port
		// verbatim while the send path refuses the same id.
		if (typeof value !== 'string' || value.length === 0 || value.length > 256 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)) {
			return serviceFail('keep-in-chat-invalid-key', `${what} must be a non-empty string within the length cap`, { what })
		}

		return value as string
	}

	// HB-1004 addendum 28: snapshot each field exactly once —
	// fromMe used to validate as true and land on the port as a
	// string from the same getter.
	const keepFail = (): never => serviceFail('keep-in-chat-invalid-key', 'a keep message key could not be read (an accessor threw)')
	const chat = hostRead(() => record['chat'], keepFail)
	const id = hostRead(() => record['id'], keepFail)
	const fromMe = hostRead(() => record['fromMe'], keepFail)
	const participant = hostRead(() => record['participant'], keepFail)
	const key: MessageKeyInput = {
		chat: reqKeyString(chat, 'key.chat'),
		id: reqKeyString(id, 'key.id')
	}
	if (!isKeepChatAddress(key.chat)) {
		return serviceFail('keep-in-chat-invalid-key', 'key.chat must be a known chat address', { what: 'key.chat' })
	}
	if (fromMe !== undefined) {
		if (typeof fromMe !== 'boolean') {
			return serviceFail('keep-in-chat-invalid-key', 'key.fromMe must be a boolean when present')
		}

		key.fromMe = fromMe as boolean
	}

	if (participant !== undefined) {
		key.participant = reqKeyString(participant, 'key.participant')
		if (!isKeepParticipantAddress(key.participant)) {
			return serviceFail('keep-in-chat-invalid-key', 'key.participant must be a user address', { what: 'key.participant' })
		}
	}

	return key
}

/**
 * Keep-in-chat port (local v3 contract): apply or remove the kept
 * state for one message key. The wire shape that carries this on the
 * server side is NOT recorded in this tree — see the fragment entry —
 * so the port is where a host with recorded facts plugs in.
 */
export interface KeepInChatPort {
	setKept: (input: { key: MessageKeyInput; keep: boolean }) => Promise<void>
}

/** Keep / unkeep surface over an injected port. One instance, no module-level state. */
export class KeepInChat {
	private readonly timeoutMs: number

	constructor(
		private readonly port?: KeepInChatPort,
		options?: RelayPortOptions
	) {
		if (options !== undefined && !isRecord(options)) {
			serviceFail('invalid-request', 'keep-in-chat options must be an object when supplied')
		}

		if (options !== undefined) {
			rejectUnknownRelayKeys(options as Record<string, unknown>, new Set(['timeoutMs']), serviceFail, 'invalid-request', 'keep-in-chat options')
		}

		this.timeoutMs = sanitizeRelayTimeout(hostRead(() => (options as Record<string, unknown> | undefined)?.['timeoutMs'], () => serviceFail('invalid-request', 'keep-in-chat options could not be read')), 'keep-in-chat timeoutMs')
	}

	async keepMessage(keyInput: unknown): Promise<{ key: MessageKeyInput; keep: true }> {
		const applied = await this.apply(keyInput, true)
		return { key: applied.key, keep: true }
	}

	async unkeepMessage(keyInput: unknown): Promise<{ key: MessageKeyInput; keep: false }> {
		const applied = await this.apply(keyInput, false)
		return { key: applied.key, keep: false }
	}

	private async apply(keyInput: unknown, keep: boolean): Promise<{ key: MessageKeyInput; keep: boolean }> {
		const key = validateKeepMessageKey(keyInput)
		// HB-975 addendum 28: an array port, or a record without a
		// callable setKept, is no port — it used to execute (array)
		// or fail as a misleading port failure (missing method).
		const port = this.port
		const setKept =
			port !== undefined && isRecord(port)
				? hostRead(
						() => (port as KeepInChatPort).setKept,
						() =>
							serviceFail(
								'keep-in-chat-no-port',
								'no keep-in-chat port is configured: the keep-in-chat wire shape is not recorded in this tree, so a port must be injected'
							)
					)
				: undefined
		// fix2312: a port object or setKept function carrying
		// definitive failure fields is no port.
		if (typeof setKept !== 'function' || !isLiveFunction(setKept) || hasDefinitiveFields(port) || hasDefinitiveFields(setKept)) {
			return serviceFail(
				'keep-in-chat-no-port',
				'no keep-in-chat port is configured: the keep-in-chat wire shape is not recorded in this tree, so a port must be injected'
			)
		}

		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			// A copy across the port boundary (HB-1004 addendum
			// 52): the validated key used to ride as a live alias
			// and the same object was returned, so a port
			// mutating it retargeted the reported key.
			// HB-1043 addendum 14: the port await is bounded —
			// a port that never settles used to hang the
			// surface; expiry is may-still-apply, since the
			// bound cannot cancel the port call.
			const ack: unknown = await Promise.race([
				adoptThenable(setKept.call(port, { key: snapshotPlainValue(key) as MessageKeyInput, keep })),
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => {
						reject(
							new KernelError('service/keep-in-chat-port-timeout', `the keep-in-chat port did not settle within ${this.timeoutMs} ms and may still apply`, {
								timeoutMs: this.timeoutMs,
								mayStillDeliver: true
							})
						)
					}, this.timeoutMs)
				})
			])
			// HB-676 addendum 175 (fix1882): a false/null ack is
			// the port's definitive "not applied" verdict — it
			// used to resolve as kept/unkept. It takes the throw
			// path below; a void ack stays lawful.
			// fix2006 (HB-676 addendum 217): primitive/array acks
			// are refused exactly like false/null.
			if (isRefusedAck(ack)) {
				throw new KernelError('service/keep-in-chat-port-failed', 'the keep-in-chat port refused the update', {})
			}
		} catch (error) {
			if (isKernelErrorValue(error)) {
				throw error
			}

			return serviceFail('keep-in-chat-port-failed', 'the keep-in-chat port failed', {
				reason: safeErrorMessage(error)
			})
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer)
			}
		}

		return { key, keep }
	}
}

/** Convenience matching the recorded surface names. */
export const keepInChat = async (port: KeepInChatPort, key: unknown, options?: RelayPortOptions): Promise<{ key: MessageKeyInput; keep: true }> => {
	return new KeepInChat(port, options).keepMessage(key)
}

export const unkeepInChat = async (port: KeepInChatPort, key: unknown, options?: RelayPortOptions): Promise<{ key: MessageKeyInput; keep: false }> => {
	return new KeepInChat(port, options).unkeepMessage(key)
}

// ---- O: location button card ---------------------------------------------------------

export interface LocationButtonCardSpec {
	latitude: number
	longitude: number
	name?: string
	address?: string
	/** Card body override; defaults to the address, then the name. */
	bodyText?: string
	footerText?: string
	/** Reply-button id carried in the cta params; defaults to 'open-location'. */
	buttonId?: string
}

export interface BuiltLocationButtonCard {
	location: ContentInput
	card: ContentInput
	locationBytes: Uint8Array
	cardBytes: Uint8Array
	/**
	 * The message secret stamped into the card build, present on the
	 * result of sendLocationButtonCard (whose cardBytes are the bytes
	 * actually sent). The pure builder below stamps no secret — its
	 * cardBytes are the secretless golden shape — so this stays
	 * absent there.
	 */
	messageSecret?: Uint8Array
	/** Recorded-but-unshaped facets that this surface does NOT send (see the fragment entry). */
	deferred: string[]
}

export const LOCATION_CARD_DEFERRED: readonly string[] = ['location-header-single-message']

/**
 * Builds a location button card as the two catalog-verified messages
 * that carry it: a location message, then an interactive card with one
 * cta reply button. A single-message location header is not a recorded
 * shape, so it is reported in `deferred`, never invented.
 */
export const buildLocationButtonCard = (specInput: LocationButtonCardSpec): BuiltLocationButtonCard => {
	if (!isRecord(specInput)) {
		return contentFail('location-card-invalid-spec', 'a location button card needs a specification object')
	}

	const record = specInput as unknown as Record<string, unknown>
	rejectUnknownRelayKeys(record, new Set(['latitude', 'longitude', 'name', 'address', 'bodyText', 'footerText', 'buttonId']), contentFail, 'location-card-invalid-spec', 'a location button card specification')
	const specFail = (): never => contentFail('location-card-invalid-spec', 'a location button card specification could not be read (an accessor threw)')
	const location: LocationInput = {
		latitude: hostRead(() => record['latitude'], specFail) as number,
		longitude: hostRead(() => record['longitude'], specFail) as number
	}
	// HB-1018 addendum 112: the card's display texts take
	// the builder text class (control/C1/bidi/zero-width
	// refused) beside the trim-empty and lone-surrogate
	// arms — an ESC-bearing location name rode out as
	// display text, the escape-injection class the media
	// caption gate already refuses.
	const isCardText = (value: unknown): value is string =>
		typeof value === 'string' &&
		value.trim().length > 0 &&
		!hasLoneSurrogate(value) &&
		!/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]/.test(value)
	const name = hostRead(() => record['name'], specFail)
	if (name !== undefined) {
		// HB-1018 add. 6: whitespace-only name/buttonId (and the
		// sibling text fields below) passed the length-only
		// guards as ghost card text; whitespace-only is not text.
		// Addendum 64: a lone surrogate is not text either — the
		// encoder mangles it to U+FFFD while the built content
		// record keeps the original.
		if (!isCardText(name)) {
			return contentFail('location-card-invalid-spec', 'location card name must be a non-empty string when present')
		}

		location.name = name as string
	}

	const address = hostRead(() => record['address'], specFail)
	if (address !== undefined) {
		if (!isCardText(address)) {
			return contentFail('location-card-invalid-spec', 'location card address must be a non-empty string when present')
		}

		location.address = address as string
	}

	const bodyText = hostRead(() => record['bodyText'], specFail) ?? address ?? name
	if (!isCardText(bodyText)) {
		return contentFail('location-card-missing-text', 'a location button card needs at least a name, an address or a body text')
	}

	// HB-1004 addendum 64: one read — presence check plus value
	// read let a getter answer 'open' then throw raw.
	const rawButtonId = hostRead(() => record['buttonId'], specFail)
	const buttonId = rawButtonId === undefined ? 'open-location' : rawButtonId
	// HB-1018 addendum 112: the button id is an identifier —
	// whitespace anywhere refuses beside the text class, or
	// the tap reports an id no reply matcher can name.
	if (!isCardText(buttonId) || /\s/.test(buttonId)) {
		return contentFail('location-card-invalid-spec', 'location card buttonId must be a non-empty string when present')
	}

	const footerText = hostRead(() => record['footerText'], specFail)
	if (footerText !== undefined && !isCardText(footerText)) {
		return contentFail('location-card-invalid-spec', 'location card footerText must be a non-empty string when present')
	}

	const card: ContentInput = {
		interactive: {
			...(location.name !== undefined ? { headerTitle: location.name } : {}),
			bodyText: bodyText as string,
			...(footerText !== undefined ? { footerText: footerText as string } : {}),
			buttons: [{ name: 'cta', paramsJson: JSON.stringify({ id: buttonId as string }) }]
		}
	}
	const locationContent: ContentInput = { location }
	// Both shapes go through the shared encoder now, so malformed
	// coordinates or card fields fail structurally before any send.
	const locationBytes = buildMessageProto(locationContent)
	const cardBytes = buildMessageProto(card)
	return { location: locationContent, card, locationBytes, cardBytes, deferred: [...LOCATION_CARD_DEFERRED] }
}

/**
 * Sends the location message first, then its button card, through a
 * sender port. The returned bytes are the bytes actually sent
 * (HB-616 addendum 1): both messages are rebuilt here through the
 * shared outgoing builder — the same path the sender's own build
 * takes — and the card's stamped secret is passed on the card send,
 * so the returned cardBytes byte-equal the sent card proto instead
 * of naming a secretless build nobody received. The location is not
 * a biz-required kind, so its bytes are unchanged by the rebuild.
 */
export const sendLocationButtonCard = async (
	sender: BroadcastRelaySender,
	jidInput: unknown,
	spec: LocationButtonCardSpec,
	options?: RelayPortOptions
): Promise<BuiltLocationButtonCard> => {
	if (options !== undefined && !isRecord(options)) {
		return serviceFail('invalid-request', 'location card options must be an object when supplied')
	}

	if (options !== undefined) {
		rejectUnknownRelayKeys(options as Record<string, unknown>, new Set(['timeoutMs']), serviceFail, 'invalid-request', 'location card options')
	}

	const timeoutMs = sanitizeRelayTimeout(hostRead(() => (options as Record<string, unknown> | undefined)?.['timeoutMs'], () => serviceFail('invalid-request', 'location card options could not be read')), 'location card timeoutMs')
	// The sender port is shape-guarded (S-1849): a null sender used
	// to throw a raw TypeError reading 'send' on the first send out
	// of this public API, instead of the structured refusal the
	// module's sibling surfaces give for a missing port.
	const send = pinSend<BroadcastRelaySender>(sender)
	if (send === undefined) {
		return serviceFail('location-card-no-sender', 'sendLocationButtonCard requires a sender port with a send() method')
	}

	const jid = reqJid(jidInput, 'jid')
	const built = buildLocationButtonCard(spec)
	const locationBuild = buildOutgoing(built.location)
	const cardBuild = buildOutgoing(built.card)
	// The parity options ride along on both sends (HB-740, second
	// site): these builds keep the caller's mention forms, so the
	// sender must not reconcile them away on its rebuild.
	// HB-1004 add. 55: snapshots cross the sender port, never
	// the objects this call returns — a sender mutating what
	// it was handed used to rewrite the returned location/card.
	const locationResult = await sendViaPort('location card', () => send.call(sender, jid, snapshotPlainValue(built.location) as ContentInput, {
		legacyInteractive: true,
		mentionFormat: 'keep'
	}), timeoutMs)
	// Read the location id exactly once, here (HB-1004 addendum
	// 52): it used to be read twice inside the failure branch, so
	// a getter answering a string then throwing replaced the
	// structured partial-delivery error with the raw getter throw.
	// A throwing read degrades to "no id reported", never raw.
	let locationId: string | undefined
	try {
		const rawId =
			typeof locationResult === 'object' && locationResult !== null
				? (locationResult as { id?: unknown }).id
				: undefined
		locationId = typeof rawId === 'string' ? rawId : undefined
	} catch {
		locationId = undefined
	}

	try {
		await sendViaPort('location card', () => send.call(sender, jid, snapshotPlainValue(built.card) as ContentInput, {
			legacyInteractive: true,
			mentionFormat: 'keep',
			// A copy, not the build's live secret (HB-1004
			// addendum 52, same alias class as the broadcast
			// relay): the sender must not rewrite the secret
			// this result reports.
			...(cardBuild.messageSecret !== undefined ? { messageSecret: new Uint8Array(cardBuild.messageSecret) } : {})
		}), timeoutMs)
	} catch (err) {
		// The location is already in the chat (HB-664): a bare sender
		// error here leaves the caller unable to tell a half-sent
		// pair from a clean failure, and the only retry the API
		// allowed — repeating the whole call — duplicated the
		// location under a fresh message id. The failure is
		// therefore rethrown as a structured partial-delivery error
		// carrying the fact (and, when the sender returned one, the
		// id) of the location send, so the caller can retry ONLY the
		// card.
		// HB-1004 addendum 186: guarded code read — a
		// throwing code getter replaced this structured
		// partial error with a raw throw, and repeating the
		// whole call duplicated the location.
		const cause = isKernelErrorValue(err) ? (safeErrorCode(err) ?? 'unknown') : 'unknown'
		// HB-676 addendum 143: a card handoff that TIMED OUT
		// may still have delivered the card — the partial
		// verdict must say so, or the "retry the card only"
		// guidance duplicates a card already in the chat. A
		// definite failure carries no such mark.
		let causeMayStillDeliver = cause === 'service/sender-timeout'
		if (!causeMayStillDeliver && isKernelErrorValue(err)) {
			try {
				causeMayStillDeliver = err.context?.['mayStillDeliver'] === true
			} catch {
				causeMayStillDeliver = false
			}
		}

		return contentFail(
			'location-card-partial',
			'the location message was sent but its button card failed; retry the card only — repeating the whole call would duplicate the location',
			{
				locationSent: true,
				...(locationId !== undefined ? { locationMessageId: locationId } : {}),
				...(causeMayStillDeliver ? { mayStillDeliver: true } : {}),
				cause
			}
		)
	}
	const sent: BuiltLocationButtonCard = {
		...built,
		locationBytes: locationBuild.protoBytes,
		cardBytes: cardBuild.protoBytes
	}
	if (cardBuild.messageSecret !== undefined) {
		sent.messageSecret = new Uint8Array(cardBuild.messageSecret)
	}

	return sent
}

// ---- P: view-once text -----------------------------------------------------------------

export interface BuiltViewOnceText {
	content: ContentInput
	viewOnce: ViewOnceVersion
	protoBytes: Uint8Array
}

const VIEW_ONCE_VERSIONS: ReadonlySet<string> = new Set(['v1', 'v2', 'v2ext'])

/** Builds a view-once text: plain conversation text under the catalogued view-once modifier (default v2). */
export const buildViewOnceText = (textInput: unknown, versionInput?: unknown): BuiltViewOnceText => {
	// HB-1018 add. 6: whitespace-only free text is not a
	// message; internal spaces in real text stay legal.
	if (typeof textInput !== 'string' || textInput.trim().length === 0 || hasLoneSurrogate(textInput)) {
		return contentFail('view-once-text-invalid-text', 'a view-once text needs a non-empty string')
	}

	const version = versionInput === undefined ? 'v2' : versionInput
	if (typeof version !== 'string' || !VIEW_ONCE_VERSIONS.has(version)) {
		return contentFail('view-once-text-invalid-version', 'a view-once text version must be one of v1, v2, v2ext', {
			version: safeStringify(version)
		})
	}

	const content: ContentInput = { text: textInput as string }
	const protoBytes = buildMessageProto(content, { viewOnce: version as ViewOnceVersion })
	return { content, viewOnce: version as ViewOnceVersion, protoBytes }
}

/** Delivers a view-once text's finished proto bytes through a proto sender port. */
export const sendViewOnceText = async (
	sender: RelayProtoSender,
	jidInput: unknown,
	text: unknown,
	version?: unknown,
	options?: RelayPortOptions
): Promise<BuiltViewOnceText> => {
	if (options !== undefined && !isRecord(options)) {
		return serviceFail('invalid-request', 'view-once text options must be an object when supplied')
	}

	if (options !== undefined) {
		rejectUnknownRelayKeys(options as Record<string, unknown>, new Set(['timeoutMs']), serviceFail, 'invalid-request', 'view-once text options')
	}

	const timeoutMs = sanitizeRelayTimeout(hostRead(() => (options as Record<string, unknown> | undefined)?.['timeoutMs'], () => serviceFail('invalid-request', 'view-once text options could not be read')), 'view-once text timeoutMs')
	// The sender port is shape-guarded (HB-781): a null/non-function
	// sender used to throw a raw TypeError out of this public API;
	// the module's sibling surfaces already refuse a missing port
	// structurally (broadcast-no-sender, keep-in-chat-no-port).
	// fix2315: a sender function carrying definitive
	// failure fields is no sender.
	if (typeof sender !== 'function' || hasDefinitiveFields(sender)) {
		return serviceFail('view-once-no-sender', 'sendViewOnceText requires a sender function to deliver the view-once proto bytes')
	}

	const jid = reqJid(jidInput, 'jid')
	const built = buildViewOnceText(text, version)
	// A copy across the port boundary (HB-1004 addendum 52): the
	// built protoBytes used to ride as a live alias, so a sender
	// mutating them rewrote the bytes this result reports as sent.
	await sendViaPort('view-once text', () => sender(jid, new Uint8Array(built.protoBytes)), timeoutMs)
	return built
}

// ---- Q: sticker reaction -----------------------------------------------------------------

export interface BuiltStickerReaction {
	content: ContentInput
	protoBytes: Uint8Array
}

/**
 * Builds a sticker reaction: the catalogued reaction shape aimed at a
 * sticker message's key. No distinct sticker-reaction wire shape is
 * recorded, so nothing is added over the reaction shape.
 */
export const buildStickerReaction = (keyInput: unknown, textInput: unknown, senderTimestampMsInput?: unknown): BuiltStickerReaction => {
	if (!isRecord(keyInput)) {
		return contentFail('sticker-reaction-invalid-key', 'a sticker reaction needs the target sticker message key')
	}

	// HB-1018 add. 6: as buildViewOnceText — whitespace-only
	// is not a reaction.
	if (typeof textInput !== 'string' || textInput.trim().length === 0 || hasLoneSurrogate(textInput)) {
		return contentFail('sticker-reaction-invalid-text', 'a sticker reaction needs a non-empty reaction text (emoji)')
	}

	// HB-1004 addendum 34: snapshot the key fields exactly once
	// and validate them — the caller's live key used to encode
	// one chat into protoBytes and aim the sender at another.
	const keyRecord = keyInput as Record<string, unknown>
	rejectUnknownRelayKeys(keyRecord, new Set(['chat', 'id', 'fromMe', 'participant']), contentFail, 'sticker-reaction-invalid-key', 'a sticker reaction key')
	const keyFail = (): never => contentFail('sticker-reaction-invalid-key', 'a sticker reaction key could not be read (an accessor threw)')
	const keyChat = hostRead(() => keyRecord['chat'], keyFail)
	const keyId = hostRead(() => keyRecord['id'], keyFail)
	const keyFromMe = hostRead(() => keyRecord['fromMe'], keyFail)
	const keyParticipant = hostRead(() => keyRecord['participant'], keyFail)
	// HB-1018 addendum 1: whitespace in chat/id is no key.
	if (typeof keyChat !== 'string' || keyChat.length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(keyChat) || typeof keyId !== 'string' || keyId.length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(keyId)) {
		return contentFail('sticker-reaction-invalid-key', 'a sticker reaction key needs non-empty chat and id strings')
	}

	if (keyFromMe !== undefined && typeof keyFromMe !== 'boolean') {
		return contentFail('sticker-reaction-invalid-key', 'a sticker reaction key fromMe must be a boolean when present')
	}

	if (keyParticipant !== undefined && (typeof keyParticipant !== 'string' || keyParticipant.length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(keyParticipant))) {
		return contentFail('sticker-reaction-invalid-key', 'a sticker reaction key participant must be a non-empty string when present')
	}

	const key: MessageKeyInput = {
		chat: keyChat as string,
		id: keyId as string,
		...(keyFromMe !== undefined ? { fromMe: keyFromMe as boolean } : {}),
		...(keyParticipant !== undefined ? { participant: keyParticipant as string } : {})
	}
	const reaction: { key: MessageKeyInput; text: string; senderTimestampMs?: number } = {
		key,
		text: textInput as string
	}
	if (senderTimestampMsInput !== undefined) {
		// HB-974 addendum 20: the timestamp takes the
		// encoder's count domain — a fractional value used
		// to be floored silently, stamping a time the
		// caller never supplied.
		// HB-974 addendum 43: the wire epoch domain the
		// receive side enforces (2100-01-01) bounds the
		// send side too — an absurd millisecond epoch
		// departed verbatim and no conformant peer could
		// read it back as the time supplied.
		if (typeof senderTimestampMsInput !== 'number' || !Number.isSafeInteger(senderTimestampMsInput) || senderTimestampMsInput < 0 || senderTimestampMsInput > 4_102_444_800_000) {
			return contentFail('sticker-reaction-invalid-timestamp', 'a sticker reaction timestamp must be a non-negative safe integer within the wire epoch domain when present')
		}

		reaction.senderTimestampMs = senderTimestampMsInput as number
	}

	const content: ContentInput = { reaction }
	// The shared encoder validates the key fully (chat + id required).
	const protoBytes = buildMessageProto(content)
	return { content, protoBytes }
}

/** Sends a sticker reaction through a sender port. */
export const sendStickerReaction = async (
	sender: BuilderSender,
	jidInput: unknown,
	key: unknown,
	text: unknown,
	senderTimestampMs?: unknown,
	options?: RelayPortOptions
): Promise<BuiltStickerReaction> => {
	if (options !== undefined && !isRecord(options)) {
		return serviceFail('invalid-request', 'sticker reaction options must be an object when supplied')
	}

	if (options !== undefined) {
		rejectUnknownRelayKeys(options as Record<string, unknown>, new Set(['timeoutMs']), serviceFail, 'invalid-request', 'sticker reaction options')
	}

	const timeoutMs = sanitizeRelayTimeout(hostRead(() => (options as Record<string, unknown> | undefined)?.['timeoutMs'], () => serviceFail('invalid-request', 'sticker reaction options could not be read')), 'sticker reaction timeoutMs')
	// The sender port is shape-guarded (S-1849): a null sender used
	// to throw a raw TypeError reading 'send' out of this public
	// API; the module's sibling surfaces refuse a missing port
	// structurally (broadcast-no-sender, view-once-no-sender).
	const send = pinSend<BuilderSender>(sender)
	if (send === undefined) {
		return serviceFail('sticker-reaction-no-sender', 'sendStickerReaction requires a sender port with a send() method')
	}

	const jid = reqJid(jidInput, 'jid')
	const built = buildStickerReaction(key, text, senderTimestampMs)
	// HB-914 addendum 3: the reaction key must name a message
	// in the chat this send targets — jid and key.chat were
	// each validated alone, so a reaction aimed at one chat's
	// sticker could depart to another chat. Bare/device forms
	// of one address name the same chat; a linked alternate
	// form is bound by the messages service's own check when
	// the sender is that service.
	// HB-858 addendum 5: the comparison form is canonical —
	// device-stripped AND leading-zero-normalised. Stripping
	// the device alone judged '00123@…' and '123@…' different
	// chats and refused a reaction naming its own chat.
	// HB-914 addendum 18: the hosted spelling class folds
	// with it — 'hosted' and 's.whatsapp.net' are one PN
	// class, 'hosted.lid' and 'lid' one LID class, so a
	// reaction naming its chat under the twin spelling was
	// refused as a mismatch although both name one chat.
	const bareOf = (address: string): string => {
		const parsed = parseJid(address)
		if (parsed === undefined) {
			return address
		}

		const user = parsed.user
			.split('-')
			.map((part) => (/^\d+$/.test(part) ? part.replace(/^0+(?=\d)/, '') : part))
			.join('-')
		const server = parsed.server === 'hosted' ? 's.whatsapp.net' : parsed.server === 'hosted.lid' ? 'lid' : parsed.server
		return `${user}@${server}`
	}
	const builtKey = (built.content as { reaction: { key: MessageKeyInput } }).reaction.key
	if (bareOf(builtKey.chat) !== bareOf(jid)) {
		return contentFail('sticker-reaction-key-chat-mismatch', 'a sticker reaction key must name a message in the chat it is sent to', {
			chatId: jid
		})
	}
	// HB-1004 add. 55: a snapshot crosses the sender port, so
	// a sender mutating what it was handed cannot rewrite the
	// content this call returns as sent.
	await sendViaPort('sticker reaction', () => send.call(sender, jid, snapshotPlainValue(built.content) as ContentInput), timeoutMs)
	return built
}

// ---- minors: footerAudio and product-header (DEFERRED, explicit refusal) ------------------

/**
 * footerAudio is DEFERRED: only its name and the recorder's own note
 * that clients do not render it are recorded; no footer-audio field
 * exists on any catalogued shape. This refuses structurally instead of
 * inventing a field or silently dropping the facet.
 */
export const buildFooterAudio = (input: unknown): never => {
	void input
	return contentFail(
		'footer-audio-unrecorded',
		'footerAudio is deferred: no footer-audio wire shape is recorded in this tree and the recorded note says clients do not render it'
	)
}

/**
 * product-header is DEFERRED: only its name and the recorder's note
 * that it needs a real business catalog are recorded; the catalogued
 * product shape is a whole product message, not a header on another
 * message, and no product-header field is recorded anywhere.
 */
export const buildProductHeader = (input: unknown): never => {
	void input
	return contentFail(
		'product-header-unrecorded',
		'product-header is deferred: no product-header wire shape is recorded in this tree; send a whole product message via the verified product content key instead'
	)
}
