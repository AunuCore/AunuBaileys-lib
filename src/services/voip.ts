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
// - the one recorded outbound call stanza is the reject:
//   <call from=me to=caller><reject call-id call-creator count="0"/>
//   sent through SessionPort.query and validated with assertIqOk.
//
// NOT recorded, and therefore NOT invented here: outbound
// offer/accept/terminate stanza construction, the relay transport
// wire protocol, audio/video frame formats, codec negotiation, and
// any media-engine implementation. Those surfaces are DEFERRED:
// VOIP_DEFERRED_WIRE_SURFACES names them and the outbound methods
// throw a structured 'voip/deferred-wire-shape' instead of
// fabricating a stanza. The relay / engine / frame-source ports
// below are local injection contracts defined by this module —
// opaque Uint8Array frames pass through untouched — not wire claims.
//
// All state lives in class instances (no module singleton). Every
// malformed caller input is rejected at the boundary with a
// structured KernelError whose code starts with 'voip/'.

import type { SessionPort } from '../client/client.js'
import type { BinaryNode } from '../kernel/codec/index.js'
import { KernelError } from '../kernel/errors.js'
import { BoundedMap } from '../store/bounded-map.js'
import { CallsService } from './calls.js'
import type { DomainService } from './host.js'
import { attrOf, childrenOf } from './iq.js'

// ---- bounds (local) -------------------------------------------------------------

/** Registry bound on simultaneously tracked calls (invariant A). */
export const MAX_TRACKED_CALLS = 1_000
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
	'outbound-offer-stanza',
	'outbound-accept-stanza',
	'outbound-terminate-stanza',
	'relay-transport-wire-protocol',
	'media-frame-format-and-codec-negotiation',
	'media-engine-implementation'
]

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

const deferredError = (surface: string): KernelError =>
	new KernelError(
		'voip/deferred-wire-shape',
		`the wire shape for "${surface}" is not recorded in this tree, so no stanza is fabricated for it`,
		{ surface, deferred: [...VOIP_DEFERRED_WIRE_SURFACES] }
	)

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
	if (!node || typeof node !== 'object' || (node as BinaryNode).tag !== 'call') {
		return []
	}

	const stanza = node as BinaryNode
	const from = attrOf(stanza, 'from')
	if (!from) {
		return []
	}

	const transitions: CallTransition[] = []
	for (const child of childrenOf(stanza)) {
		const callId = attrOf(child, 'call-id')
		if (!callId) {
			continue
		}

		const video = childrenOf(child).some((entry) => entry.tag === 'video')
		transitions.push({ from, callId, status: child.tag, ...(video ? { video: true } : {}) })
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

export interface TrackedCall {
	callId: string
	peer: string
	/** Last transition status seen for this call, verbatim from the wire child tag. */
	status: string
	video: boolean
	/** Monotonic per-instance sequence of the last transition applied. */
	sequence: number
}

export interface VoipSignalingOptions {
	/** Injected media engine (local port). Started/stopped only through explicit engine calls below. */
	engine?: VoipMediaEnginePort
	/** Injected relay transport (local port), handed to feeders built by feederFor(). */
	relay?: VoipRelayTransportPort
	/** Observer for every parsed inbound transition. */
	onTransition?: (transition: CallTransition, tracked: TrackedCall) => void
}

/**
 * Signaling layer over the recorded call facts. Inbound <call>
 * stanzas are parsed into transitions and tracked in a bounded
 * per-instance registry; the recorded reject stanza is sent through
 * CallsService unchanged. Outbound offer/accept/terminate are
 * DEFERRED (no recorded wire shape) and throw structurally.
 */
export class VoipSignalingService implements DomainService {
	readonly name = 'voip-signaling'
	private readonly calls: CallsService
	private readonly engine: VoipMediaEnginePort | undefined
	private readonly relay: VoipRelayTransportPort | undefined
	private readonly onTransition: VoipSignalingOptions['onTransition']
	private readonly tracked = new BoundedMap<string, TrackedCall>({ maxEntries: MAX_TRACKED_CALLS })
	private readonly feeders = new Set<MediaFeeder>()
	private sequence = 0
	private unsubscribe: (() => void) | undefined

	constructor(
		private readonly port: SessionPort,
		options: VoipSignalingOptions = {}
	) {
		if (!port || typeof port !== 'object' || typeof port.onNode !== 'function' || typeof port.query !== 'function') {
			fail('invalid-port', 'VoipSignalingService requires a session port with onNode and query functions')
		}

		this.calls = new CallsService(port)
		this.engine = options.engine
		this.relay = options.relay
		this.onTransition = options.onTransition
	}

	start(): void {
		if (this.unsubscribe) {
			return
		}

		this.unsubscribe = this.port.onNode('call', (node) => {
			try {
				this.handleCallNode(node)
			} catch {
				// Peer data must never break the receive loop.
			}
		})
	}

	dispose(): void {
		this.unsubscribe?.()
		this.unsubscribe = undefined
		for (const feeder of this.feeders) {
			feeder.dispose()
		}

		this.feeders.clear()
		this.tracked.clear()
	}

	private handleCallNode(node: BinaryNode): void {
		for (const transition of parseCallTransitions(node)) {
			const previous = this.tracked.get(transition.callId)
			const tracked: TrackedCall = {
				callId: transition.callId,
				peer: transition.from,
				status: transition.status,
				video: transition.video ?? previous?.video ?? false,
				sequence: ++this.sequence
			}
			this.tracked.set(transition.callId, tracked)
			// HB-689: a throwing host observer must not kill the
			// remaining transitions of the same stanza — the bus and
			// the message pipeline isolate host hooks the same way.
			try {
				this.onTransition?.(transition, tracked)
			} catch {
				// Observer failures are the host's, not the stanza's.
			}
		}
	}

	/** The tracked state of one call, or undefined when it is not (or no longer) tracked. */
	callState(callId: string): TrackedCall | undefined {
		return this.tracked.get(reqString(callId, 'callId'))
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
		if (tracked) {
			this.tracked.set(callId, { ...tracked, status: 'reject', sequence: ++this.sequence })
		}
	}

	/** DEFERRED: the outbound offer stanza shape is not recorded in this tree. */
	async offerCall(_peerJid: string, _options?: { video?: boolean }): Promise<never> {
		throw deferredError('outbound-offer-stanza')
	}

	/** DEFERRED: the outbound accept stanza shape is not recorded in this tree. */
	async acceptCall(_callId: string): Promise<never> {
		throw deferredError('outbound-accept-stanza')
	}

	/** DEFERRED: the outbound terminate stanza shape is not recorded in this tree. */
	async terminateCall(_callId: string): Promise<never> {
		throw deferredError('outbound-terminate-stanza')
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
