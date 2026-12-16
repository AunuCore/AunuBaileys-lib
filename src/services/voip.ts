// VoIP calling stack (D-1488-A) — signaling over the recorded call
// facts, plus LOCAL injected ports for relay transport, media
// feeders and a media engine.
//
// Recorded facts this module builds on (spec fragment
// spec/catalog-fragments/p2-voip.md, written before this code; the
// underlying facts live in src/services/calls.ts):
// - an inbound <call> stanza carries one child per transition
//   (offer, accept, reject, terminate, ...), each child carrying a
//   'call-id' attribute, and a transition carrying a <video> child
//   marks a video call;
// - the enriched transition parse (normalised statuses, caller /
//   date / offline / latency fields, group offers) lives in
//   calls.ts as parseCallEvents and drives the local call state
//   machine below;
// - the one recorded outbound call stanza is the reject:
//   <call from=me to=caller><reject call-id call-creator count="0"/>
//   sent through SessionPort.query and validated with assertIqOk.
//
// The state machine itself (ringing / accepted / missed / rejected
// / ended phases, per-call timestamps and duration, a bounded
// transition history per call and a bounded ended-call history, and
// the missed-call timer) is LOCAL bookkeeping over those facts —
// it defines no wire shape of its own.
//
// HB-1071 (D-1488-A addendum): the outbound offer/accept/
// terminate stanzas are allocated from the recorded transition
// shapes above — a <call> stanza whose offer/accept/terminate
// child carries call-id and call-creator, a <video> child marking
// video, and type="group" with group-jid on a group offer. No
// media binary is ported: the relay transport wire protocol,
// audio/video frame formats, codec negotiation beyond the
// recorded codec names, and any media-engine implementation stay
// DEFERRED (VOIP_DEFERRED_WIRE_SURFACES). The relay / engine /
// frame-source ports below are local injection contracts defined
// by this module — opaque Uint8Array frames pass through
// untouched — not wire claims.
//
// All state lives in class instances (no module singleton). Every
// malformed caller input is rejected at the boundary with a
// structured KernelError whose code starts with 'voip/'.

import type { TypedBus } from '../bus/bus.js'
import type { SessionPort } from '../client/client.js'
import { classifyAddress } from '../identity/identity.js'
import type { BinaryNode } from '../kernel/codec/index.js'
import { parseJid } from '../kernel/codec/jid.js'
import { KernelError } from '../kernel/errors.js'
import { adoptThenable, settleThenable } from '../kernel/thenable.js'
import { BoundedMap } from '../store/bounded-map.js'
import { CallsService, parseCallEvents, parseCallLink, type CallEvent } from './calls.js'
import type { ServiceEventMap } from './events-config.js'
import type { DomainService, ServiceHost } from './host.js'
import { assertIqOk, attrOf, isCleanIdentifier, iterateChildren } from './iq.js'

// ---- bounds (local) -------------------------------------------------------------

/** Registry bound on simultaneously tracked calls (invariant A). */
export const MAX_TRACKED_CALLS = 1_000
/** Bound on the per-call transition history (invariant A). */
export const MAX_CALL_HISTORY_ENTRIES = 16
/** Bound on the service-level ended-call history (invariant A). */
export const MAX_ENDED_CALL_HISTORY = 100
/** Default window after which an unanswered ringing call is recorded as missed (local policy). */
export const DEFAULT_MISSED_CALL_TIMEOUT_MS = 60_000
/** Local per-frame byte cap enforced by the feeders before a frame reaches the relay port. */
export const MAX_CALL_FRAME_BYTES = 1_048_576
/** Local hard cap on frames per feeder pump run. */
export const MAX_FRAMES_PER_PUMP = 10_000

/**
 * Wire surfaces named by the recon delta whose shapes are NOT
 * recorded in this tree. Each stays DEFERRED until its shape is
 * recorded; the outbound methods below fail structurally rather
 * than fabricate a stanza.
 */
export const VOIP_DEFERRED_WIRE_SURFACES: readonly string[] = [
	'relay-transport-wire-protocol',
	'media-frame-format-and-codec-negotiation',
	'media-engine-implementation'
]

/** HB-1071: the recorded audio codec name of the donor stack. */
export const VOIP_AUDIO_CODEC = 'opus'
/** HB-1071: the recorded video codec name of the donor stack. */
export const VOIP_VIDEO_CODEC = 'h.264'
/** HB-1071: the recorded codec pair, by media kind. Negotiation beyond the names stays deferred. */
export const VOIP_CODECS: Readonly<{ audio: string; video: string }> = { audio: VOIP_AUDIO_CODEC, video: VOIP_VIDEO_CODEC }

// ---- errors and guards -------------------------------------------------------------

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`voip/${code}`, message, context)
}

const reqString = (value: unknown, what: string): string => {
	if (typeof value !== 'string' || value.length === 0) {
		fail('invalid-input', `${what} must be a non-empty string`, { what })
	}

	return value as string
}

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

const isKernelErrorValue = (error: unknown): error is KernelError => {
	try {
		return error instanceof KernelError
	} catch {
		return false
	}
}

const CANONICAL_VOIP_USERPART = /^(?:0|[1-9][0-9]{0,31})$/

/** The canonical user address a value names (device-stripped), or undefined — the calls binding (HB-897 addendum 9). */
const canonicalVoipUserAddressOf = (value: unknown): string | undefined => {
	if (!isCleanIdentifier(value)) {
		return undefined
	}

	const kind = classifyAddress(value)
	if (kind !== 'user-pn' && kind !== 'user-lid') {
		return undefined
	}

	const parsed = parseJid(value)
	return parsed !== undefined && CANONICAL_VOIP_USERPART.test(parsed.user) ? `${parsed.user}@${parsed.server}` : undefined
}

/** The canonical group address a value names (device-stripped), or undefined. */
const canonicalVoipGroupAddressOf = (value: unknown): string | undefined => {
	if (!isCleanIdentifier(value) || classifyAddress(value) !== 'group') {
		return undefined
	}

	const parsed = parseJid(value)
	return parsed !== undefined && CANONICAL_VOIP_USERPART.test(parsed.user) ? `${parsed.user}@g.us` : undefined
}

/** The canonical chat address (user or group) a value names, or undefined. */
const canonicalVoipChatAddressOf = (value: unknown): string | undefined =>
	canonicalVoipUserAddressOf(value) ?? canonicalVoipGroupAddressOf(value)

const reqVoipUserAddress = (value: unknown, what: string): string => {
	const address = canonicalVoipUserAddressOf(value)
	if (address === undefined) {
		fail('invalid-input', `${what} must be a user address`, { what })
	}

	return address as string
}

const reqVoipCallId = (value: unknown, what: string): string => {
	if (!isCleanIdentifier(value)) {
		fail('invalid-input', `${what} must be a clean call id`, { what })
	}

	return value as string
}

// ---- outbound stanza builders (HB-1071) -----------------------------------------------------
//
// Allocated from the recorded transition shapes: a <call> stanza
// from the own identity to the peer, whose transition child
// carries call-id and call-creator; a <video> child marks video;
// a group offer carries type="group" and group-jid.

export interface VoipOfferInput {
	/** The peer (user) or group the call is addressed to. */
	to: string
	/** The own identity addressing the stanza (the call creator). */
	from: string
	callId: string
	video?: boolean
	/** Group address for a group offer; defaults to `to` when `to` is a group. */
	groupJid?: string
}

/** Build the recorded outbound offer stanza (HB-1071). */
export const buildVoipOfferNode = (input: VoipOfferInput): BinaryNode => {
	if (!input || typeof input !== 'object') {
		fail('invalid-input', 'a voip offer input object is required')
	}

	const from = reqVoipUserAddress(input.from, 'offer from')
	const callId = reqVoipCallId(input.callId, 'offer callId')
	const groupJid =
		input.groupJid !== undefined ? canonicalVoipGroupAddressOf(input.groupJid) : canonicalVoipGroupAddressOf(input.to)
	if (input.groupJid !== undefined && groupJid === undefined) {
		fail('invalid-input', 'offer groupJid must be a group address', { what: 'groupJid' })
	}

	const to = groupJid ?? reqVoipUserAddress(input.to, 'offer to')
	if (input.video !== undefined && typeof input.video !== 'boolean') {
		fail('invalid-input', 'offer video must be a boolean when present', { what: 'video' })
	}

	return {
		tag: 'call',
		attrs: { from, to },
		content: [
			{
				tag: 'offer',
				attrs: {
					'call-id': callId,
					'call-creator': from,
					...(groupJid !== undefined ? { type: 'group', 'group-jid': groupJid } : {})
				},
				...(input.video === true ? { content: [{ tag: 'video', attrs: {} }] } : {})
			}
		]
	}
}

export interface VoipTransitionInput {
	/** The peer the stanza is addressed to (the call creator for an accept). */
	to: string
	/** The own identity addressing the stanza. */
	from: string
	callId: string
	/** The call's creator; defaults to `to` (the peer created the call being answered/ended). */
	callCreator?: string
}

/** Build the recorded outbound accept stanza (HB-1071). */
export const buildVoipAcceptNode = (input: VoipTransitionInput): BinaryNode => {
	if (!input || typeof input !== 'object') {
		fail('invalid-input', 'a voip accept input object is required')
	}

	const from = reqVoipUserAddress(input.from, 'accept from')
	const to = canonicalVoipChatAddressOf(input.to)
	if (to === undefined) {
		fail('invalid-input', 'accept to must be a user or group address', { what: 'to' })
	}

	const target = to as string
	const callId = reqVoipCallId(input.callId, 'accept callId')
	const creator = input.callCreator !== undefined ? reqVoipUserAddress(input.callCreator, 'accept callCreator') : reqVoipUserAddress(target, 'accept callCreator')
	return {
		tag: 'call',
		attrs: { from, to: target },
		content: [{ tag: 'accept', attrs: { 'call-id': callId, 'call-creator': creator } }]
	}
}

/** Build the recorded outbound terminate stanza (HB-1071). */
export const buildVoipTerminateNode = (input: VoipTransitionInput): BinaryNode => {
	if (!input || typeof input !== 'object') {
		fail('invalid-input', 'a voip terminate input object is required')
	}

	const from = reqVoipUserAddress(input.from, 'terminate from')
	const to = canonicalVoipChatAddressOf(input.to)
	if (to === undefined) {
		fail('invalid-input', 'terminate to must be a user or group address', { what: 'to' })
	}

	const target = to as string
	const callId = reqVoipCallId(input.callId, 'terminate callId')
	const creator = input.callCreator !== undefined ? reqVoipUserAddress(input.callCreator, 'terminate callCreator') : from
	return {
		tag: 'call',
		attrs: { from, to: target },
		content: [{ tag: 'terminate', attrs: { 'call-id': callId, 'call-creator': creator } }]
	}
}

// ---- recorded inbound transition parse ----------------------------------------------

export interface CallTransition {
	/** The peer that sent the <call> stanza. */
	from: string
	callId: string
	/** The child tag verbatim: 'offer', 'accept', 'reject', 'terminate', or any other recorded-by-peer tag. */
	status: string
	/** Present and true only when the transition carries a <video> child. */
	video?: boolean
}

/**
 * Parse one inbound <call> stanza into its transitions, following
 * exactly the recorded pattern of CallsService: the stanza needs a
 * 'from', each child with a 'call-id' is one transition, and a
 * <video> child marks video. Peer data never throws here — a
 * malformed stanza simply yields no transitions.
 */
export const parseCallTransitions = (node: unknown): CallTransition[] => {
	// HB-1004 addendum 293: the stanza tag probe is guarded
	// and every child tag is pinned by the walk — a revoked
	// node yields no transitions and a flipping tag getter
	// cannot change a status after the walk judged it.
	let stanzaTag: unknown
	try {
		stanzaTag = node !== null && typeof node === 'object' ? (node as BinaryNode).tag : undefined
	} catch {
		return []
	}

	if (stanzaTag !== 'call') {
		return []
	}

	const stanza = node as BinaryNode
	const from = canonicalVoipChatAddressOf(attrOf(stanza, 'from'))
	if (from === undefined) {
		return []
	}

	const transitions: CallTransition[] = []
	for (const { tag: childTag, node: child } of iterateChildren(stanza)) {
		if (transitions.length >= 256) {
			break
		}

		const callId = attrOf(child, 'call-id')
		if (!isCleanIdentifier(callId)) {
			continue
		}

		let video = false
		for (const { tag: nestedTag } of iterateChildren(child)) {
			if (nestedTag === 'video') {
				video = true
				break
			}
		}

		transitions.push({ from, callId, status: childTag, ...(video ? { video: true } : {}) })
	}

	return transitions
}

// ---- injected ports (local contracts, not wire claims) ---------------------------------

export type VoipMediaKind = 'audio' | 'video'

/**
 * Relay transport port: the caller injects whatever carries opaque
 * media frames for a call. The wire protocol behind this port is
 * DEFERRED (see VOIP_DEFERRED_WIRE_SURFACES); this module only
 * guarantees frames are validated before they reach it.
 */
export interface VoipRelayTransportPort {
	sendFrame(callId: string, kind: VoipMediaKind, frame: Uint8Array): Promise<void>
	dispose?(): void
}

/**
 * Media engine port: the caller injects the actual media engine
 * (its implementation is DEFERRED in this tree). The signaling
 * layer only ever calls start/stop through this contract.
 */
export interface VoipMediaEnginePort {
	startCall(callId: string, kind: VoipMediaKind): Promise<void>
	stopCall(callId: string): Promise<void>
	dispose?(): void
}

/** Frame source port: one opaque frame per call, undefined when the source is exhausted. */
export interface VoipFrameSourcePort {
	nextFrame(): Promise<Uint8Array | undefined>
}

// ---- media feeder -------------------------------------------------------------------------

/**
 * Pump opaque frames from an injected source to an injected relay
 * for one call. Frames are validated at this boundary (non-empty
 * Uint8Array, at most MAX_CALL_FRAME_BYTES) BEFORE the relay sees
 * them; an invalid frame stops the pump with a structured error and
 * is never forwarded. The pump is bounded by the caller's maxFrames
 * (sanitised to 1..MAX_FRAMES_PER_PUMP) and by dispose().
 */
export class MediaFeeder {
	private disposed = false

	constructor(
		private readonly relay: VoipRelayTransportPort,
		private readonly callId: string,
		private readonly kind: VoipMediaKind
	) {
		if (!relay || typeof relay !== 'object' || typeof relay.sendFrame !== 'function') {
			fail('invalid-relay', 'MediaFeeder requires a relay port with a sendFrame function')
		}

		reqString(callId, 'feeder callId')
		if (kind !== 'audio' && kind !== 'video') {
			fail('invalid-input', 'feeder kind must be "audio" or "video"', { kind: String(kind) })
		}
	}

	/** Feed frames until the source is exhausted, the bound is hit, or dispose() runs. Returns the frames forwarded. */
	async pump(source: VoipFrameSourcePort, maxFrames?: number): Promise<number> {
		if (!source || typeof source !== 'object' || typeof source.nextFrame !== 'function') {
			fail('invalid-source', 'pump requires a frame source with a nextFrame function')
		}

		const bound =
			maxFrames !== undefined && Number.isFinite(maxFrames) ? Math.min(MAX_FRAMES_PER_PUMP, Math.max(1, Math.trunc(maxFrames))) : MAX_FRAMES_PER_PUMP
		let forwarded = 0
		while (!this.disposed && forwarded < bound) {
			const frame = await source.nextFrame()
			if (frame === undefined) {
				break
			}

			if (!(frame instanceof Uint8Array) || frame.length === 0) {
				fail('invalid-frame', 'a media frame must be a non-empty Uint8Array', { callId: this.callId, kind: this.kind })
			}

			if (frame.length > MAX_CALL_FRAME_BYTES) {
				fail('frame-too-large', `a media frame is at most ${MAX_CALL_FRAME_BYTES} bytes, got ${frame.length}`, {
					callId: this.callId,
					kind: this.kind,
					size: frame.length
				})
			}

			try {
				await this.relay.sendFrame(this.callId, this.kind, frame)
			} catch (err) {
				if (err instanceof KernelError) {
					throw err
				}

				throw new KernelError('voip/relay-failed', 'the relay transport failed to accept a media frame', {
					callId: this.callId,
					kind: this.kind
				})
			}

			forwarded++
		}

		return forwarded
	}

	dispose(): void {
		this.disposed = true
	}

	get isDisposed(): boolean {
		return this.disposed
	}
}

// ---- signaling service -----------------------------------------------------------------------

// ---- local call state machine -----------------------------------------------------------

/** Lifecycle phase of a tracked call (local bookkeeping over the recorded transitions). */
export type CallPhase = 'ringing' | 'accepted' | 'missed' | 'rejected' | 'ended'

/** One recorded transition in a call's bounded local history. */
export interface CallHistoryEntry {
	/** The normalised status of the transition. */
	status: string
	/** Local clock time (ms) at which the transition was applied. */
	at: number
}

export interface TrackedCall {
	callId: string
	/** The chat the call belongs to (the stanza sender). */
	peer: string
	/** The child-level caller identity ('from' / 'call-creator'), when the wire named one beyond the chat. */
	caller?: string
	callerPn?: string
	/** Last normalised transition status applied to this call. */
	status: string
	/** Current lifecycle phase of the local state machine. */
	phase: CallPhase
	video: boolean
	isGroup?: boolean
	groupJid?: string
	/** HB-1071: the call was placed (or joined) locally, not received. */
	outbound?: boolean
	/** HB-1071: the call-link token a joined call arrived through. */
	linkToken?: string
	/** Local clock time the call was first seen. */
	startedAt: number
	/** Local clock time the call was accepted, when it was. */
	answeredAt?: number
	/** Local clock time the call reached a terminal phase, when it did. */
	endedAt?: number
	/** endedAt minus the answer time (or the start, when never answered). */
	durationMs?: number
	/** Monotonic per-instance sequence of the last transition applied. */
	sequence: number
	/** Bounded transition history, oldest first. */
	history: CallHistoryEntry[]
}

/** The payload of the 'call.state' event: the tracked snapshot after one applied transition. */
export interface CallStateEvent {
	callId: string
	peer: string
	status: string
	phase: CallPhase
	video: boolean
	startedAt: number
	answeredAt?: number
	endedAt?: number
	durationMs?: number
	sequence: number
}

export type VoipCallEventMap = {
	'call.state': CallStateEvent
}

const TERMINAL_PHASES: ReadonlySet<CallPhase> = new Set(['missed', 'rejected', 'ended'])

const isTerminalPhase = (phase: CallPhase): boolean => TERMINAL_PHASES.has(phase)

/** Append one entry to a call's transition history, dropping the oldest beyond the bound. */
const pushHistory = (history: CallHistoryEntry[], status: string, at: number): CallHistoryEntry[] => {
	const next = [...history, { status, at }]
	while (next.length > MAX_CALL_HISTORY_ENTRIES) {
		next.shift()
	}

	return next
}

export interface VoipSignalingOptions {
	/** Injected media engine (local port). Started/stopped only through explicit engine calls below. */
	engine?: VoipMediaEnginePort
	/** Injected relay transport (local port), handed to feeders built by feederFor(). */
	relay?: VoipRelayTransportPort
	/** Observer for every parsed inbound transition (the enriched recorded event shape). */
	onTransition?: (transition: CallEvent, tracked: TrackedCall) => void
	/** Bus receiving the normalised 'call.state' event after every applied transition. */
	bus?: TypedBus<VoipCallEventMap>
	/** Clock override for tests; a non-finite reading falls back to the wall clock. */
	now?: () => number
	/**
	 * Window after which an unanswered ringing call is recorded as
	 * missed. Sanitised to a positive finite value (default
	 * DEFAULT_MISSED_CALL_TIMEOUT_MS); 0 disables the timer.
	 */
	missedCallTimeoutMs?: number
}

/**
 * Signaling layer over the recorded call facts. Inbound <call>
 * stanzas are parsed into enriched transitions (parseCallEvents)
 * and folded into a bounded per-instance registry by the local
 * state machine: offers ring (arming the missed-call timer),
 * accepts answer, rejects and terminations close the call out as
 * rejected / missed / ended with timestamps and a duration, and
 * every applied transition is announced on the optional bus as a
 * normalised 'call.state' event. The recorded reject stanza is
 * sent through CallsService unchanged. Outbound offer/accept/
 * terminate (HB-1071) send the recorded transition stanzas
 * through the port query, fold the result into the registry,
 * and start/stop the injected media engine when one is present;
 * a call link joins through the engine port only (no join
 * stanza is recorded, so none is invented).
 */
export class VoipSignalingService implements DomainService {
	readonly name = 'voip-signaling'
	private readonly calls: CallsService
	private readonly portOnNode: SessionPort['onNode']
	private readonly portQuery: SessionPort['query']
	private readonly portCreds: SessionPort['creds'] | undefined
	private readonly engine: VoipMediaEnginePort | undefined
	private readonly relay: VoipRelayTransportPort | undefined
	private readonly onTransition: VoipSignalingOptions['onTransition']
	private readonly bus: VoipSignalingOptions['bus']
	private readonly nowFn: () => number
	private readonly missedCallTimeoutMs: number
	private readonly tracked = new BoundedMap<string, TrackedCall>({
		maxEntries: MAX_TRACKED_CALLS,
		onEvict: (callId) => {
			// A capacity-evicted call must not keep a live timer.
			this.clearMissedTimer(callId)
		}
	})
	private readonly missedTimers = new Map<string, ReturnType<typeof setTimeout>>()
	private readonly endedHistory: TrackedCall[] = []
	private readonly feeders = new Set<MediaFeeder>()
	private sequence = 0
	private unsubscribe: (() => void) | undefined
	private subscribed = false
	private subscriptionGeneration = 0
	private outboundSequence = 0

	constructor(port: SessionPort, options: VoipSignalingOptions = {}) {
		// HB-1071: the port slots are snapshotted and bound
		// at construction (the CallsService shape) — the
		// outbound sends below read query/creds, and a slot
		// revoked after construction must take the
		// structured invalid-port verdict, not a raw throw
		// at first use. sendNode is required because the
		// composed CallsService snapshots it.
		const readSlot = (name: string): unknown => {
			try {
				return port !== null && typeof port === 'object' ? (port as unknown as Record<string, unknown>)[name] : undefined
			} catch {
				return undefined
			}
		}
		const onNodeSlot = readSlot('onNode')
		const querySlot = readSlot('query')
		const sendNodeSlot = readSlot('sendNode')
		if (!isLiveFunction(onNodeSlot) || !isLiveFunction(querySlot) || !isLiveFunction(sendNodeSlot)) {
			fail('invalid-port', 'VoipSignalingService requires a session port with onNode, query and sendNode functions')
		}

		const bindSlot = <T extends (...args: never[]) => unknown>(slot: unknown): T => {
			try {
				return (slot as T).bind(port) as T
			} catch {
				return fail('invalid-port', 'VoipSignalingService port slots could not be bound')
			}
		}
		this.portOnNode = bindSlot<SessionPort['onNode']>(onNodeSlot)
		this.portQuery = bindSlot<SessionPort['query']>(querySlot)
		const credsSlot = readSlot('creds')
		this.portCreds = isLiveFunction(credsSlot) ? bindSlot<SessionPort['creds']>(credsSlot) : undefined

		if (!options || typeof options !== 'object') {
			fail('invalid-input', 'VoipSignalingService options must be an object when supplied')
		}

		this.calls = new CallsService(port)
		this.engine = options.engine
		this.relay = options.relay
		this.onTransition = options.onTransition
		this.bus = options.bus
		this.nowFn = options.now ?? Date.now
		this.missedCallTimeoutMs =
			options.missedCallTimeoutMs !== undefined && Number.isFinite(options.missedCallTimeoutMs) && options.missedCallTimeoutMs >= 0
				? Math.min(2_147_483_647, Math.trunc(options.missedCallTimeoutMs))
				: DEFAULT_MISSED_CALL_TIMEOUT_MS
	}

	start(): void {
		if (this.subscribed) {
			return
		}

		const generation = this.subscriptionGeneration + 1
		this.subscriptionGeneration = generation
		let unsubscribe: unknown
		try {
			unsubscribe = this.portOnNode('call', (node) => {
				if (!this.subscribed || generation !== this.subscriptionGeneration) {
					return
				}

				try {
					this.handleCallNode(node)
				} catch {
					// Peer data must never break the receive loop.
				}
			})
		} catch (error) {
			this.subscriptionGeneration += 1
			if (isKernelErrorValue(error)) {
				throw error
			}

			fail('invalid-port', 'the voip signaling subscription could not be started')
		}

		if (typeof unsubscribe === 'function') {
			if (!isLiveFunction(unsubscribe)) {
				this.subscriptionGeneration += 1
				fail('invalid-port', 'the voip signaling subscription returned a dead unsubscribe handle')
			}

			this.subscribed = true
			this.unsubscribe = unsubscribe as () => void
			return
		}

		let thenable = false
		try {
			thenable =
				unsubscribe !== null &&
				(typeof unsubscribe === 'object' || typeof unsubscribe === 'function') &&
				typeof (unsubscribe as { then?: unknown }).then === 'function'
		} catch {
			thenable = false
		}

		if (unsubscribe !== undefined && !thenable) {
			this.subscriptionGeneration += 1
			fail('invalid-port', 'the voip signaling subscription returned a non-function unsubscribe handle')
		}

		this.subscribed = true
		if (thenable) {
			void adoptThenable(unsubscribe as PromiseLike<unknown>).then(
				(resolved) => {
					if (typeof resolved === 'function' && isLiveFunction(resolved)) {
						if (this.subscribed && generation === this.subscriptionGeneration) {
							this.unsubscribe = resolved as () => void
						} else {
							try {
								settleThenable((resolved as () => unknown)())
							} catch {
								// The generation guard already silences it.
							}
						}
					}
				},
				() => {
					// A failed adoption leaves the flag-held
					// subscription; dispose still silences it.
				}
			)
		}
	}

	dispose(): void {
		this.subscriptionGeneration += 1
		const unsubscribe = this.unsubscribe
		this.unsubscribe = undefined
		this.subscribed = false
		for (const timer of this.missedTimers.values()) {
			clearTimeout(timer)
		}

		this.missedTimers.clear()
		for (const feeder of this.feeders) {
			feeder.dispose()
		}

		this.feeders.clear()
		this.tracked.clear()
		this.endedHistory.length = 0
		if (unsubscribe !== undefined) {
			try {
				settleThenable(unsubscribe())
			} catch {
				fail('unsubscribe-failed', 'the voip signaling subscription could not be released')
			}
		}
	}

	/** The session's own canonical user address from one guarded creds snapshot. */
	private ownIdentity(): string {
		let meId: unknown
		try {
			meId = this.portCreds?.()?.me?.id
		} catch {
			meId = undefined
		}

		const identity = canonicalVoipUserAddressOf(meId)
		if (identity === undefined) {
			fail('not-authenticated', 'cannot place a call before the session identity is known')
		}

		return identity as string
	}

	/** Send one outbound call stanza through the port query and validate the iq reply (HB-1071). */
	private async sendCallNode(node: BinaryNode, operation: string): Promise<void> {
		let result: BinaryNode | undefined
		try {
			result = await adoptThenable(this.portQuery(node))
		} catch (error) {
			if (isKernelErrorValue(error)) {
				throw error
			}

			fail('send-failed', `the ${operation} stanza could not be sent`, { operation })
		}

		if (!result || typeof result !== 'object' || result.tag !== 'iq') {
			fail('invalid-response', `the ${operation} stanza received no usable iq response`, { operation })
		}

		assertIqOk(result as BinaryNode, `voip:${operation}`)
	}

	/** Start the injected engine for a call, when one is present; a failure is structured (HB-1071). */
	private async startEngineIfPresent(callId: string, kind: VoipMediaKind): Promise<void> {
		if (!this.engine) {
			return
		}

		try {
			await adoptThenable(this.engine.startCall(callId, kind))
		} catch (error) {
			if (isKernelErrorValue(error)) {
				throw error
			}

			fail('engine-failed', 'the media engine failed to start the call', { callId, kind })
		}
	}

	/** Stop the injected engine for a call, when one is present; a failure is structured (HB-1071). */
	private async stopEngineIfPresent(callId: string): Promise<void> {
		if (!this.engine) {
			return
		}

		try {
			await adoptThenable(this.engine.stopCall(callId))
		} catch (error) {
			if (isKernelErrorValue(error)) {
				throw error
			}

			fail('engine-failed', 'the media engine failed to stop the call', { callId })
		}
	}

	/** The injected clock's value, sanitised at the point of use: a non-finite reading falls back to the wall clock. */
	private now(): number {
		const value = this.nowFn()
		return Number.isFinite(value) ? value : Date.now()
	}

	private handleCallNode(node: BinaryNode): void {
		for (const event of parseCallEvents(node)) {
			const tracked = this.applyEvent(event)
			// HB-689: a throwing host observer must not kill the
			// remaining transitions of the same stanza — the bus and
			// the message pipeline isolate host hooks the same way.
			try {
				this.onTransition?.(event, tracked)
			} catch {
				// Observer failures are the host's, not the stanza's.
			}

			this.emitState(tracked)
		}
	}

	/** Fold one parsed transition into the registry and return the resulting tracked snapshot. */
	private applyEvent(event: CallEvent): TrackedCall {
		const at = this.now()
		const previous = this.tracked.get(event.id)
		const sequence = ++this.sequence

		if (previous && isTerminalPhase(previous.phase) && event.status !== 'offer') {
			// A late transition for a finished call is recorded in
			// its history but never resurrects the phase or a timer.
			const tracked: TrackedCall = {
				...previous,
				status: event.status,
				sequence,
				history: pushHistory(previous.history, event.status, at)
			}
			this.tracked.set(event.id, tracked)
			return tracked
		}

		if (!previous || (previous && isTerminalPhase(previous.phase))) {
			// First sight of the call — or a fresh offer reusing the
			// id of a finished one: the record starts over.
			const tracked: TrackedCall = {
				callId: event.id,
				peer: event.chatId,
				...(event.from !== event.chatId ? { caller: event.from } : {}),
				...(event.callerPn !== undefined ? { callerPn: event.callerPn } : {}),
				status: event.status,
				phase: 'ringing',
				video: event.isVideo ?? false,
				...(event.isGroup !== undefined ? { isGroup: event.isGroup } : {}),
				...(event.groupJid !== undefined ? { groupJid: event.groupJid } : {}),
				startedAt: at,
				sequence,
				history: [{ status: event.status, at }]
			}
			if (event.status === 'accept') {
				// First seen already answered: no ring window ever ran.
				tracked.phase = 'accepted'
				tracked.answeredAt = at
			}

			this.closeOut(tracked, event.status, at)
			this.tracked.set(event.id, tracked)
			if (tracked.phase === 'ringing') {
				this.armMissedTimer(tracked.callId)
			} else {
				this.recordEnded(tracked)
			}

			return tracked
		}

		const tracked: TrackedCall = {
			...previous,
			...(previous.caller === undefined && event.from !== event.chatId ? { caller: event.from } : {}),
			...(event.callerPn !== undefined ? { callerPn: event.callerPn } : {}),
			status: event.status,
			video: event.isVideo ?? previous.video,
			...(event.isGroup !== undefined ? { isGroup: event.isGroup } : {}),
			...(event.groupJid !== undefined ? { groupJid: event.groupJid } : {}),
			sequence,
			history: pushHistory(previous.history, event.status, at)
		}
		if (event.status === 'accept' && tracked.phase === 'ringing') {
			tracked.phase = 'accepted'
			tracked.answeredAt = at
			this.clearMissedTimer(event.id)
		} else if (event.status === 'offer') {
			// A re-offer restarts the ring window.
			this.armMissedTimer(event.id)
		}

		this.closeOut(tracked, event.status, at)
		this.tracked.set(event.id, tracked)
		if (isTerminalPhase(tracked.phase)) {
			this.clearMissedTimer(event.id)
			this.recordEnded(tracked)
		}

		return tracked
	}

	/**
	 * Apply the terminal half of a transition: a reject closes the
	 * call as rejected; a terminate/timeout closes an answered call
	 * as ended and an unanswered one as missed. Stamps endedAt and
	 * the duration. Non-terminal statuses leave the record open.
	 */
	private closeOut(tracked: TrackedCall, status: string, at: number): void {
		if (status === 'reject') {
			tracked.phase = 'rejected'
		} else if (status === 'terminate' || status === 'timeout') {
			tracked.phase = tracked.phase === 'accepted' ? 'ended' : 'missed'
		} else {
			return
		}

		tracked.endedAt = at
		tracked.durationMs = at - (tracked.answeredAt ?? tracked.startedAt)
	}

	private recordEnded(tracked: TrackedCall): void {
		this.endedHistory.push({ ...tracked, history: [...tracked.history] })
		while (this.endedHistory.length > MAX_ENDED_CALL_HISTORY) {
			this.endedHistory.shift()
		}
	}

	private emitState(tracked: TrackedCall): void {
		if (!this.bus) {
			return
		}

		try {
			this.bus.emit('call.state', {
				callId: tracked.callId,
				peer: tracked.peer,
				status: tracked.status,
				phase: tracked.phase,
				video: tracked.video,
				startedAt: tracked.startedAt,
				...(tracked.answeredAt !== undefined ? { answeredAt: tracked.answeredAt } : {}),
				...(tracked.endedAt !== undefined ? { endedAt: tracked.endedAt } : {}),
				...(tracked.durationMs !== undefined ? { durationMs: tracked.durationMs } : {}),
				sequence: tracked.sequence
			})
		} catch {
			// A throwing bus listener is the host's failure, not the stanza's.
		}
	}

	private armMissedTimer(callId: string): void {
		this.clearMissedTimer(callId)
		if (this.missedCallTimeoutMs <= 0) {
			return
		}

		const timer = setTimeout(() => {
			this.missedTimers.delete(callId)
			this.expireMissed(callId)
		}, this.missedCallTimeoutMs)
		if (typeof timer.unref === 'function') {
			timer.unref()
		}

		this.missedTimers.set(callId, timer)
	}

	private clearMissedTimer(callId: string): void {
		const timer = this.missedTimers.get(callId)
		if (timer !== undefined) {
			clearTimeout(timer)
			this.missedTimers.delete(callId)
		}
	}

	/** The missed-call deadline elapsed with the call still ringing: close it out as missed. */
	private expireMissed(callId: string): void {
		const tracked = this.tracked.get(callId)
		if (!tracked || tracked.phase !== 'ringing') {
			return
		}

		const at = this.now()
		const missed: TrackedCall = {
			...tracked,
			phase: 'missed',
			endedAt: at,
			durationMs: at - tracked.startedAt,
			sequence: ++this.sequence,
			history: pushHistory(tracked.history, 'timeout', at)
		}
		this.tracked.set(callId, missed)
		this.recordEnded(missed)
		this.emitState(missed)
	}

	/** Test-visible: how many missed-call timers are currently armed. */
	get pendingMissedTimers(): number {
		return this.missedTimers.size
	}

	/** The tracked state of one call, or undefined when it is not (or no longer) tracked. */
	callState(callId: string): TrackedCall | undefined {
		return this.tracked.get(reqString(callId, 'callId'))
	}

	/** Snapshots of calls that reached a terminal phase, oldest first (bounded). */
	callHistory(): TrackedCall[] {
		return [...this.endedHistory]
	}

	get trackedCallCount(): number {
		return this.tracked.size
	}

	/** Build the recorded reject stanza (delegates to CallsService unchanged). */
	buildRejectNode(fromJid: string, callId: string): BinaryNode {
		reqString(fromJid, 'reject peer jid')
		reqString(callId, 'reject callId')
		return this.calls.buildRejectNode(fromJid, callId)
	}

	/** Send the recorded reject stanza and validate the reply exactly as CallsService does. */
	async rejectCall(fromJid: string, callId: string): Promise<void> {
		reqString(fromJid, 'reject peer jid')
		reqString(callId, 'reject callId')
		await this.calls.rejectCall(fromJid, callId)
		const tracked = this.tracked.get(callId)
		if (tracked && !isTerminalPhase(tracked.phase)) {
			const at = this.now()
			const rejected: TrackedCall = {
				...tracked,
				status: 'reject',
				phase: 'rejected',
				endedAt: at,
				durationMs: at - (tracked.answeredAt ?? tracked.startedAt),
				sequence: ++this.sequence,
				history: pushHistory(tracked.history, 'reject', at)
			}
			this.tracked.set(callId, rejected)
			this.clearMissedTimer(callId)
			this.recordEnded(rejected)
			this.emitState(rejected)
		}
	}

	/**
	 * HB-1071: place an outbound call — send the recorded
	 * offer stanza, track the ringing call, arm the
	 * no-answer window, and start the injected engine when
	 * one is present. Resolves the tracked snapshot.
	 */
	async offerCall(peerJid: string, options?: { video?: boolean; callId?: string; groupJid?: string }): Promise<TrackedCall> {
		if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
			fail('invalid-input', 'offerCall options must be an object when supplied')
		}

		let video = false
		let callId: string | undefined
		let groupJid: string | undefined
		if (options !== undefined) {
			try {
				if (options.video !== undefined && typeof options.video !== 'boolean') {
					fail('invalid-input', 'offerCall video must be a boolean when supplied', { what: 'video' })
				}

				video = options.video === true
				callId = options.callId !== undefined ? reqVoipCallId(options.callId, 'offerCall callId') : undefined
				if (options.groupJid !== undefined) {
					groupJid = canonicalVoipGroupAddressOf(options.groupJid)
					if (groupJid === undefined) {
						fail('invalid-input', 'offerCall groupJid must be a group address', { what: 'groupJid' })
					}
				}
			} catch (error) {
				if (isKernelErrorValue(error)) {
					throw error
				}

				fail('invalid-input', 'offerCall options could not be read')
			}
		}

		const peerGroup = canonicalVoipGroupAddressOf(peerJid)
		const peer = groupJid ?? peerGroup ?? reqVoipUserAddress(peerJid, 'offerCall peerJid')
		const effectiveGroupJid = groupJid ?? peerGroup
		const from = this.ownIdentity()
		const id = callId ?? `voip-${this.now().toString(36)}-${(++this.outboundSequence).toString(36)}`
		const node = buildVoipOfferNode({ to: peer, from, callId: id, video, ...(effectiveGroupJid !== undefined ? { groupJid: effectiveGroupJid } : {}) })
		await this.sendCallNode(node, 'offer')

		const at = this.now()
		const tracked: TrackedCall = {
			callId: id,
			peer,
			status: 'offer',
			phase: 'ringing',
			video,
			...(effectiveGroupJid !== undefined ? { isGroup: true, groupJid: effectiveGroupJid } : {}),
			outbound: true,
			startedAt: at,
			sequence: ++this.sequence,
			history: [{ status: 'offer', at }]
		}
		this.tracked.set(id, tracked)
		this.armMissedTimer(id)
		this.emitState(tracked)
		await this.startEngineIfPresent(id, video ? 'video' : 'audio')
		return tracked
	}

	/**
	 * HB-1071: accept a tracked ringing call — send the
	 * recorded accept stanza, answer the registry entry,
	 * and start the injected engine when one is present.
	 */
	async acceptCall(callId: string): Promise<TrackedCall> {
		const id = reqVoipCallId(callId, 'acceptCall callId')
		const trackedRaw = this.tracked.get(id)
		if (trackedRaw === undefined || isTerminalPhase(trackedRaw.phase)) {
			fail('invalid-input', 'acceptCall names no ringing tracked call', { callId: id })
		}

		const tracked = trackedRaw as TrackedCall
		const from = this.ownIdentity()
		const creator = tracked.caller ?? reqVoipUserAddress(tracked.peer, 'acceptCall call creator')
		const node = buildVoipAcceptNode({ to: tracked.peer, from, callId: id, callCreator: creator })
		await this.sendCallNode(node, 'accept')

		const at = this.now()
		const accepted: TrackedCall = {
			...tracked,
			status: 'accept',
			phase: 'accepted',
			answeredAt: at,
			sequence: ++this.sequence,
			history: pushHistory(tracked.history, 'accept', at)
		}
		this.tracked.set(id, accepted)
		this.clearMissedTimer(id)
		this.emitState(accepted)
		await this.startEngineIfPresent(id, accepted.video ? 'video' : 'audio')
		return accepted
	}

	/**
	 * HB-1071: terminate a tracked call — send the recorded
	 * terminate stanza, close the registry entry as ended,
	 * and stop the injected engine when one is present. A
	 * call already in a terminal phase resolves its
	 * snapshot without a second stanza.
	 */
	async terminateCall(callId: string): Promise<TrackedCall> {
		const id = reqVoipCallId(callId, 'terminateCall callId')
		const trackedRaw = this.tracked.get(id)
		if (trackedRaw === undefined) {
			fail('invalid-input', 'terminateCall names no tracked call', { callId: id })
		}

		const tracked = trackedRaw as TrackedCall
		if (isTerminalPhase(tracked.phase)) {
			return tracked
		}

		const from = this.ownIdentity()
		const creator = tracked.outbound === true ? from : (tracked.caller ?? reqVoipUserAddress(tracked.peer, 'terminateCall call creator'))
		const node = buildVoipTerminateNode({ to: tracked.peer, from, callId: id, callCreator: creator })
		await this.sendCallNode(node, 'terminate')

		const at = this.now()
		const ended: TrackedCall = {
			...tracked,
			status: 'terminate',
			phase: 'ended',
			endedAt: at,
			durationMs: at - (tracked.answeredAt ?? tracked.startedAt),
			sequence: ++this.sequence,
			history: pushHistory(tracked.history, 'terminate', at)
		}
		this.tracked.set(id, ended)
		this.clearMissedTimer(id)
		this.recordEnded(ended)
		this.emitState(ended)
		await this.stopEngineIfPresent(id)
		return ended
	}

	/**
	 * HB-1071: join a call through its link. The link is
	 * parsed by the recorded call-link shape; no join
	 * stanza is recorded, so the join starts the injected
	 * media engine and tracks the joined call — without an
	 * engine there is nothing to join with, a structured
	 * refusal.
	 */
	async joinCallLink(url: string): Promise<TrackedCall> {
		const parsedLink = parseCallLink(url)
		if (parsedLink === undefined) {
			fail('invalid-input', 'joinCallLink requires a recorded call link url', { what: 'url' })
		}

		const link = parsedLink as { kind: 'audio' | 'video'; token: string }

		if (!this.engine) {
			fail('engine-not-configured', 'no media engine was injected; joining a call link needs the engine port', {})
		}

		const at = this.now()
		const tracked: TrackedCall = {
			callId: link.token,
			peer: url,
			status: 'accept',
			phase: 'accepted',
			video: link.kind === 'video',
			outbound: true,
			linkToken: link.token,
			startedAt: at,
			answeredAt: at,
			sequence: ++this.sequence,
			history: [{ status: 'accept', at }]
		}
		this.tracked.set(link.token, tracked)
		this.emitState(tracked)
		await this.startEngineIfPresent(link.token, link.kind)
		return tracked
	}

	/**
	 * Start the injected media engine for a tracked call. Without an
	 * injected engine this is a structured failure — no engine
	 * implementation exists in this tree (DEFERRED).
	 */
	async startMedia(callId: string, kind: VoipMediaKind): Promise<void> {
		const id = reqString(callId, 'media callId')
		if (kind !== 'audio' && kind !== 'video') {
			fail('invalid-input', 'media kind must be "audio" or "video"', { kind: String(kind) })
		}

		if (!this.engine) {
			fail('engine-not-configured', 'no media engine was injected; the media engine implementation is deferred in this tree', {
				callId: id
			})
		}

		await (this.engine as VoipMediaEnginePort).startCall(id, kind)
	}

	/** Stop the injected media engine for a call; a no-op report (false) when no engine is injected. */
	async stopMedia(callId: string): Promise<boolean> {
		const id = reqString(callId, 'media callId')
		if (!this.engine) {
			return false
		}

		await this.engine.stopCall(id)
		return true
	}

	/**
	 * Build a feeder binding the injected relay to one call. Without
	 * an injected relay this fails structurally — the relay wire
	 * protocol is DEFERRED, so there is nothing built in to fall
	 * back to.
	 */
	feederFor(callId: string, kind: VoipMediaKind): MediaFeeder {
		const id = reqString(callId, 'feeder callId')
		if (!this.relay) {
			fail('relay-not-configured', 'no relay transport was injected; the relay wire protocol is deferred in this tree', { callId: id })
		}

		const feeder = new MediaFeeder(this.relay as VoipRelayTransportPort, id, kind)
		this.feeders.add(feeder)
		return feeder
	}
}

// ---- facade wiring (opt-in) ------------------------------------------------------------------

/** The call stack assembled by registerCallServices. */
export interface CallServices {
	/** The stanza processor: normalised 'call' events, the call ACK, the recorded reject, call links. */
	calls: CallsService
	/** The signaling layer: the local call state machine over the same stanzas. */
	signaling: VoipSignalingService
}

export interface CallServicesOptions {
	/** Service bus for CallsService's generic 'call' events. */
	bus?: TypedBus<ServiceEventMap>
	/** Bus for the signaling layer's normalised 'call.state' events. */
	voipBus?: TypedBus<VoipCallEventMap>
	/** Options handed to the signaling layer (its bus is options.voipBus). */
	signaling?: VoipSignalingOptions
}

/**
 * Opt-in facade wiring for the call stack: construct the call
 * services against a session port and register them on the host —
 * the composition pattern every domain service in this tree uses.
 * Each service subscribes to the 'call' tag exactly once (its own
 * role: stanza processing vs state tracking), the host refuses a
 * duplicate registration, and the host owns start/dispose, so a
 * disposed stack holds no subscription and no timer. Nothing is
 * wired unless the host calls this.
 */
/** HB-1071: the call manager surface — the signaling service under its manager name. */
export type CallManager = VoipSignalingService

/**
 * HB-1071: create the call manager for one session port —
 * the factory form of VoipSignalingService (offer / accept /
 * terminate / reject / joinCallLink over the recorded stanzas,
 * with the injected engine/relay ports). The caller owns
 * start/dispose, like every service in this tree.
 */
export const createCallManager = (port: SessionPort, options: VoipSignalingOptions = {}): CallManager =>
	new VoipSignalingService(port, options)

export const registerCallServices = (host: ServiceHost, port: SessionPort, options: CallServicesOptions = {}): CallServices => {
	if (!host || typeof host !== 'object' || typeof (host as ServiceHost).register !== 'function') {
		fail('invalid-input', 'registerCallServices requires a service host with a register function')
	}

	if (!options || typeof options !== 'object') {
		fail('invalid-input', 'registerCallServices options must be an object when supplied')
	}

	const calls = new CallsService(port, options.bus)
	const signaling = new VoipSignalingService(port, {
		...(options.signaling ?? {}),
		...(options.voipBus ? { bus: options.voipBus } : {})
	})
	host.register(calls)
	host.register(signaling)
	return { calls, signaling }
}
