// MessagesService (L5): the send/receive pipeline of
// spec/send-receive-pipeline.md.
//
// Locked invariants implemented here:
// - Receive order (Bagian 3): decrypt -> identity normalisation -> dedup
//   -> store commit -> receipt -> announce. A receipt is never sent for a
//   message that was not committed; a decrypt failure produces a
//   structured event and stops, with no receipt and no store write.
// - Dedup keys are namespaced `chat|sender|direction|id` (Bagian 5).
// - Sends are serialised per chat by a lock with a 30 s bound (Bagian 6);
//   the bound applies to the WAIT and to the HOLD: a waiter that
//   outlives it fails with 'messages/lock-timeout', and a holder that
//   outlives it has its operation rejected with the same structured
//   error while the watchdog event fires — the lock is then released
//   so the chat is never wedged by one stuck send (HB-562).
// - Outbound messages are committed to the store (outbound dedup) only
//   after the send itself succeeds (Bagian 6.5): when the port offers a
//   tracked send, that means after its promise resolves (the frame is
//   flushed); a failed send commits nothing and flows into the bounded
//   retry / dead-letter path instead of being recorded as sent.
// - Retries are bounded (3 attempts, exponential backoff through an
//   injectable sleep) and exhausted/permanent failures land in an
//   observable bounded dead-letter list (Bagian 7).

import { randomBytes } from 'node:crypto'

import type { TypedBus } from '../bus/bus.js'
import type { SessionPort } from '../client/client.js'
import { classifyAddress } from '../identity/identity.js'
import type { BinaryNode } from '../kernel/codec/index.js'
import { KernelError, SessionError, SignalError, TransportError } from '../kernel/errors.js'
import type { CiphertextKind, PeerPreKeyBundle } from '../signal/provider.js'
import { BoundedMap } from '../store/bounded-map.js'
import { assertAddressable, buildOutgoing } from './content.js'
import type { ServiceEventMap } from './events-config.js'
import type { DomainService } from './host.js'
import { parseMsmsgBotMessage } from './meta-ai.js'
import {
	buildSenderKeyDistributionProto,
	contentKindOf,
	parseMessageProto,
	type ContentInput,
	type DeleteInput,
	type ParsedMessage,
	type ReactionInput,
	type ViewOnceVersion
} from './message-proto.js'

export interface StoredMessage {
	id: string
	chatId: string
	from: string
	fromMe: boolean
	content: ContentInput
	timestamp: number
	/**
	 * Envelope preserved from the original send / receive, so a 1:1
	 * retry-receipt re-send rebuilds the same wrapper instead of
	 * degrading the message to a plain one (HB-533 addendum): the
	 * stamped secret (a copy — never the caller's buffer), the
	 * view-once wrapper version, and the AI label. Absent when the
	 * original message carried none of them.
	 */
	messageSecret?: Uint8Array
	viewOnce?: ViewOnceVersion
	aiLabel?: boolean
	/**
	 * Send-side only: the secure-meta label is a stanza-level <biz>
	 * decision, not a proto field, so the parser never recovers it
	 * from a received message — an inbound commit leaves this absent
	 * and a retry of a received message cannot restore the label.
	 * The outbound commit records the caller's option, and the retry
	 * re-send replays it so the <biz> companion node is rebuilt.
	 */
	secureMetaServiceLabel?: boolean
}

export interface MessageStore {
	upsert(chatId: string, message: StoredMessage): void
	get(chatId: string, id: string): StoredMessage | undefined
}

const MAX_CHATS_IN_STORE = 1_000
const MAX_MESSAGES_PER_CHAT = 1_000
/**
 * Cap on distinct per-sender receive queues (HB-540). Senders beyond
 * the cap share one overflow chain, so the map stays bounded while
 * serialisation coarsens instead of disappearing (invariant A).
 */
const MAX_RECEIVE_QUEUES = 1_000

/** In-memory store: per-chat bounded maps inside a bounded chat map. */
export class MemoryMessageStore implements MessageStore {
	private readonly chats = new BoundedMap<string, BoundedMap<string, StoredMessage>>({ maxEntries: MAX_CHATS_IN_STORE })

	upsert(chatId: string, message: StoredMessage): void {
		let chat = this.chats.get(chatId)
		if (chat === undefined) {
			chat = new BoundedMap<string, StoredMessage>({ maxEntries: MAX_MESSAGES_PER_CHAT })
			this.chats.set(chatId, chat)
		}

		chat.set(message.id, message)
	}

	get(chatId: string, id: string): StoredMessage | undefined {
		return this.chats.get(chatId)?.get(id)
	}
}

export interface DeadLetterEntry {
	chatId: string
	content: ContentInput
	errorCode: string
	attempts: number
	at: number
}

export type MessagesEventMap = {
	'messages.upsert': { message: StoredMessage }
	'messages.decrypt-failure': { chatId: string; id: string; code: string }
	/**
	 * Consecutive decrypt failures from one peer reached the escalation
	 * threshold (O-1470-A): at this point the host should rebuild the
	 * session with that peer — the signal provider contract exposes
	 * no session-rebuild primitive, so the rebuild itself is the
	 * host's move, surfaced here instead of silently retrying message
	 * by message (spec Bagian 7).
	 */
	'messages.decrypt-failure-escalation': { chatId: string; peerId: string; failures: number; code: string }
	'messages.dead-letter': { entry: DeadLetterEntry }
	'messages.receipt-failed': { chatId: string; id: string; code: string }
	'messages.lock-watchdog': { chatId: string; waitedMs: number }
	/** A retry-receipt re-send of the sender-key distribution failed (inbound path; outbound failures throw to the send caller instead). */
	'messages.distribution-failed': { chatId: string; member: string; code: string }
	/** A 1:1 retry receipt could not be answered: the message is not in the store, or the per-message re-send budget is exhausted. */
	'messages.retry-not-found': { chatId: string; messageId: string; reason: 'not-in-store' | 'retry-limit' }
}

export interface SendOptions {
	messageId?: string
	messageSecret?: Uint8Array
	peerBundle?: PeerPreKeyBundle
	alternateAddress?: string
	allowLidWhenPnUnknown?: boolean
	viewOnce?: ViewOnceVersion
	aiLabel?: boolean
	secureMetaServiceLabel?: boolean
	/**
	 * Group sends only: the member JIDs the sender-key distribution
	 * must be encrypted for, one authenticated 1:1 stanza each. The
	 * distribution is never broadcast to the group in the clear — a
	 * group send without members is a structured error, not a
	 * plaintext fallback.
	 */
	groupMembers?: string[]
	/** Pre-key bundles for group members without an established 1:1 session, keyed by peer id (peerIdFromJid(member)). */
	groupPeerBundles?: Record<string, PeerPreKeyBundle>
}

export interface MessagesServiceOptions {
	store?: MessageStore
	/** Injectable sleep for retry backoff; tests pass an instant one. */
	sleep?: (ms: number) => Promise<void>
	/** Per-chat lock bound in milliseconds (spec default 30 s). */
	lockTimeoutMs?: number
	now?: () => number
	/**
	 * Initial cached value of the 'readreceipts' privacy setting, when
	 * the host already knows it. The cache is kept current afterwards by
	 * 'settings.update' events on the shared bus; until a value is known
	 * the service behaves as if the setting were 'all'.
	 */
	readReceiptsPrivacy?: string
	/**
	 * Host-supplied bot message secret resolver (D-1457-A): when it
	 * returns the 32-byte secret for an incoming stanza, an `msmsg`
	 * bot payload on that stanza is decrypted and surfaced as the
	 * 'messages.meta-ai' service event. When it returns undefined (or
	 * is not configured), msmsg payloads are left untouched — the key
	 * material lives with the host, never in this service.
	 */
	botMessageSecret?: (info: { chatId: string; id: string; sender: string }) => Uint8Array | undefined
}

const DEDUP_LIMIT = 10_000
const DEAD_LETTER_LIMIT = 500
const MAX_SEND_ATTEMPTS = 3
const LOCK_DEFAULT_TIMEOUT_MS = 30_000
/** Largest delay a platform timer accepts without overflowing to ~1ms. */
const MAX_TIMER_MS = 2_147_483_647
/** Consecutive decrypt failures from one peer that trigger the session-recovery escalation event (O-1470-A). */
const DECRYPT_FAILURE_ESCALATION_THRESHOLD = 3
/** Separate retry budget for sender-key distribution (HB-518): it is not charged against the message-send budget. */
const MAX_DISTRIBUTION_ATTEMPTS = 3
/** Delivery records are an optimisation (re-sending a distribution is always safe), so the map is capped and evicts oldest-first. */
const MAX_DISTRIBUTION_GROUPS = 1_000
/** Per-message cap on 1:1 retry-receipt re-sends: a peer that keeps asking beyond this is answered with 'retry-limit', not another copy. */
const MAX_MESSAGE_RETRY_RESENDS = 5
/** The retry counter map is bookkeeping only, so it is capped like every other collection. */
const RETRY_COUNT_LIMIT = 1_000

const defaultSleep = (ms: number): Promise<void> =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms)
	})

/** Generate one message id: 16 random bytes as upper-case hex (this layer's own generator). */
export const generateMessageId = (): string => randomBytes(16).toString('hex').toUpperCase()

const errorCodeOf = (err: unknown): string => {
	if (err instanceof KernelError) {
		return err.code
	}

	return 'messages/unknown-error'
}

const isPermanent = (err: unknown): boolean => {
	if (err instanceof KernelError) {
		return (
			err.code.startsWith('content/') ||
			err.code === 'messages/no-session' ||
			err.code === 'messages/lock-timeout' ||
			err.code === 'messages/invalid-input'
		)
	}

	return false
}

const isTransient = (err: unknown): boolean =>
	err instanceof TransportError || err instanceof SessionError || err instanceof SignalError

/** The signal peer id for a JID: its user part, device-stripped. */
export const peerIdFromJid = (jid: string): string => {
	const at = jid.lastIndexOf('@')
	const userPart = at > 0 ? jid.slice(0, at) : jid
	const colon = userPart.lastIndexOf(':')
	return colon > 0 ? userPart.slice(0, colon) : userPart
}

const stanzaTypeFor = (kind: string): string => {
	switch (kind) {
		case 'reaction':
			return 'reaction'
		case 'pollCreation':
		case 'pollVote':
		case 'pollResult':
			return 'poll'
		case 'event':
			return 'event'
		case 'image':
		case 'video':
		case 'audio':
		case 'document':
		case 'sticker':
		case 'stickerAudio':
		case 'stickerPack':
		case 'album':
			return 'media'
		default:
			return 'text'
	}
}

interface LockEntry {
	tail: Promise<void>
	waiters: number
}

/**
 * One acquisition of the per-chat lock. `release()` frees the lock and
 * disarms the hold watchdog. `expired` rejects with
 * 'messages/lock-timeout' when the HOLD outlives the lock bound
 * (HB-562, spec Bagian 6.2): the holder's operation is raced against
 * it, so a stuck send fails structurally instead of holding the chat
 * forever. The watchdog never touches the transport.
 */
interface LockHandle {
	release: () => void
	expired: Promise<never>
}

interface ReceiveQueueEntry {
	tail: Promise<void>
	pending: number
}

/**
 * The optional tracked-send capability of the session port: when the
 * port provides it, the returned promise resolves only once the stanza
 * is flushed to the transport and rejects with a structured
 * TransportError ('send-failed') or SessionError
 * ('session/transport-closed') when the frame never left. Declared here
 * as a structural view so this service does not depend on the port's
 * concrete class.
 */
interface TrackedSendPort {
	sendNodeTracked?: (node: BinaryNode) => Promise<void>
}

export class MessagesService implements DomainService {
	readonly name = 'messages'

	/**
	 * Optional hook invoked after a received message is committed (and
	 * after its receipt is on the wire). PollManager registers here to
	 * ingest encrypted votes. Hook failures are isolated: they never break
	 * the receive pipeline.
	 */
	onContent: ((info: { message: StoredMessage; parsed: ParsedMessage }) => void) | undefined

	private readonly port: SessionPort
	private readonly bus: TypedBus<MessagesEventMap>
	private readonly store: MessageStore
	private readonly sleep: (ms: number) => Promise<void>
	private readonly lockTimeoutMs: number
	private readonly now: () => number
	private readonly dedup = new BoundedMap<string, true>({ maxEntries: DEDUP_LIMIT })
	private readonly deadLetterList: DeadLetterEntry[] = []
	private readonly locks = new Map<string, LockEntry>()
	/**
	 * Per-sender receive queues (HB-540): stanzas from one sender are
	 * handled strictly in arrival order, so a sender-key distribution
	 * commits before a group ciphertext from the same sender decrypts.
	 * Entries are deleted as soon as they drain; see MAX_RECEIVE_QUEUES
	 * for the overflow rule.
	 */
	private readonly receiveQueues = new Map<string, ReceiveQueueEntry>()
	/** Shared chain for senders arriving while the queue map is at budget. */
	private overflowReceive: ReceiveQueueEntry | undefined
	/**
	 * Groups whose current sender-key distribution is known delivered,
	 * per member peer id. Keyed by the sender-key id, the chain's
	 * stable identity (the distribution bytes themselves are a
	 * creation-time snapshot, so they are stable too). A group send
	 * consults this before distributing: members already recorded are
	 * skipped, members that failed are retried on the next send, and a
	 * rotated chain (a new key id) invalidates the record so everyone
	 * is re-supplied.
	 */
	private readonly distributionDelivered = new Map<string, { keyId: number; members: Set<string> }>()
	/** Re-send counts for 1:1 retry receipts, keyed `${peerChat}:${messageId}`. */
	private readonly retryCounts = new BoundedMap<string, number>({ maxEntries: RETRY_COUNT_LIMIT })
	/**
	 * Dedup keys whose receipt actually left (HB-561): a committed
	 * message whose receipt send failed is NOT in here, so a
	 * redelivery of that message re-sends the receipt instead of being
	 * swallowed by the dedup early-return. Same bound as the dedup map.
	 */
	private readonly receipted = new BoundedMap<string, true>({ maxEntries: DEDUP_LIMIT })
	/** Consecutive decrypt-failure counts per canonical peer JID (O-1470-A); reset by the next successful decrypt from that peer. */
	private readonly decryptFailures = new BoundedMap<string, number>({ maxEntries: RETRY_COUNT_LIMIT })
	/** Cached 'readreceipts' privacy value; undefined until the host or a settings event supplies one. */
	private readReceiptsPrivacy: string | undefined
	/** Host-supplied bot message secret resolver (D-1457-A); see MessagesServiceOptions. */
	private readonly botMessageSecret: MessagesServiceOptions['botMessageSecret']
	private unsubscribe: (() => void) | undefined
	private receiptUnsubscribe: (() => void) | undefined
	private settingsUnsubscribe: (() => void) | undefined
	private disposed = false

	constructor(port: SessionPort, bus: TypedBus<MessagesEventMap>, options: MessagesServiceOptions = {}) {
		this.port = port
		this.bus = bus
		this.store = options.store ?? new MemoryMessageStore()
		this.sleep = options.sleep ?? defaultSleep
		this.lockTimeoutMs =
			options.lockTimeoutMs !== undefined && Number.isFinite(options.lockTimeoutMs) && options.lockTimeoutMs > 0
				? // Clamped to the 32-bit timer range (HB-547): an
					// unclamped lockTimeoutMs above MAX_TIMER_MS overflows
					// the watchdog setTimeout to ~1ms and every waiter
					// would time out almost immediately.
					Math.min(Math.round(options.lockTimeoutMs), MAX_TIMER_MS)
				: LOCK_DEFAULT_TIMEOUT_MS
		this.now = options.now ?? Date.now
		this.readReceiptsPrivacy =
			typeof options.readReceiptsPrivacy === 'string' && options.readReceiptsPrivacy.length > 0
				? options.readReceiptsPrivacy
				: undefined
		this.botMessageSecret = options.botMessageSecret
	}

	get messageStore(): MessageStore {
		return this.store
	}

	deadLetters(): DeadLetterEntry[] {
		return [...this.deadLetterList]
	}

	start(): void {
		// A service restarted after dispose (ServiceHost startAll after
		// disposeAll) must send again: the disposed latch is a property
		// of the current run, not of the instance's lifetime.
		this.disposed = false
		if (this.unsubscribe !== undefined) {
			return
		}

		this.unsubscribe = this.port.onNode('message', (node) => {
			this.enqueueReceive(node)
		})
		this.receiptUnsubscribe = this.port.onNode('receipt', (node) => {
			void this.handleRetryReceipt(node).catch(() => {
				// A failed re-send is reported on the bus inside the
				// handler; nothing may escape as an orphaned rejection.
			})
		})
		// The host shares one bus across services: PrivacyService emits
		// 'settings.update' on that same bus, but the event is typed in
		// ServiceEventMap, not in this service's MessagesEventMap — hence
		// the typed view over the same bus instance.
		const sharedBus = this.bus as unknown as TypedBus<ServiceEventMap>
		this.settingsUnsubscribe = sharedBus.on('settings.update', (payload) => {
			if (payload.category === 'readreceipts' && typeof payload.value === 'string') {
				this.readReceiptsPrivacy = payload.value
			}
		})
	}

	dispose(): void {
		this.disposed = true
		this.unsubscribe?.()
		this.unsubscribe = undefined
		this.receiptUnsubscribe?.()
		this.receiptUnsubscribe = undefined
		this.settingsUnsubscribe?.()
		this.settingsUnsubscribe = undefined
		this.locks.clear()
		this.receiveQueues.clear()
		this.overflowReceive = undefined
	}

	// ---- send ---------------------------------------------------------------

	async send(chatJid: string, content: ContentInput, opts: SendOptions = {}): Promise<StoredMessage> {
		if (typeof chatJid !== 'string' || chatJid.length === 0) {
			throw new KernelError('messages/invalid-input', 'send requires a non-empty chat JID')
		}

		// The lock is keyed on the RESOLVED address (HB-556): two
		// callers naming the same peer in different address forms
		// resolve to one target, and serialisation must follow the
		// target, not the caller's spelling. A resolution failure is
		// not thrown here — sendOnce reproduces it inside the
		// retry/dead-letter path, exactly as before.
		let lockKey = chatJid
		try {
			lockKey = assertAddressable(contentKindOf(content), chatJid, {
				...(opts.alternateAddress !== undefined ? { alternateAddress: opts.alternateAddress } : {}),
				...(opts.allowLidWhenPnUnknown !== undefined ? { allowLidWhenPnUnknown: opts.allowLidWhenPnUnknown } : {}),
				identity: this.port.identity
			}).address
		} catch {
			lockKey = chatJid
		}

		// One message id is pinned for the whole call (HB-557): a
		// retry re-sends the SAME message, so every attempt must carry
		// the id the first attempt used — regenerating per attempt
		// would deliver duplicates under different ids and defeat the
		// receiver's dedup. A caller-supplied id is honoured as-is.
		const pinnedOpts: SendOptions = opts.messageId !== undefined ? opts : { ...opts, messageId: generateMessageId() }
		const lock = await this.acquireLock(lockKey)
		try {
			return await Promise.race([this.sendWithRetry(chatJid, content, pinnedOpts), lock.expired])
		} finally {
			lock.release()
		}
	}

	/**
	 * The one send path for every stanza this service emits with content
	 * (messages and sender-key distributions): the tracked send when the
	 * port offers it, the synchronous handoff otherwise. A distribution
	 * sent through the untracked path used to report success while its
	 * frame never left (HB-526 addendum): the caller then recorded the
	 * member as delivered and never re-supplied the chain. Routing both
	 * paths through here keeps a tracked rejection visible to the
	 * caller's retry budget instead of silently recorded as delivered.
	 * Receipt stanzas stay on the plain sendNode — they are
	 * fire-and-forget by design and never feed a delivery record.
	 */
	private async sendStanza(node: BinaryNode): Promise<void> {
		const trackedSend = (this.port as SessionPort & TrackedSendPort).sendNodeTracked
		if (typeof trackedSend === 'function') {
			await trackedSend.call(this.port, node)
		} else {
			this.port.sendNode(node)
		}
	}

	private async sendWithRetry(chatJid: string, content: ContentInput, opts: SendOptions): Promise<StoredMessage> {
		let attempts = 0
		for (;;) {
			attempts += 1
			try {
				return await this.sendOnce(chatJid, content, opts, attempts)
			} catch (err) {
				const retryable = !isPermanent(err) && isTransient(err) && attempts < MAX_SEND_ATTEMPTS
				if (retryable) {
					await this.sleep(100 * 2 ** (attempts - 1))
					continue
				}

				this.recordDeadLetter(chatJid, content, err, attempts)
				throw err
			}
		}
	}

	private async sendOnce(chatJid: string, content: ContentInput, opts: SendOptions, _attempt: number): Promise<StoredMessage> {
		const kind = contentKindOf(content)
		const decision = assertAddressable(kind, chatJid, {
			...(opts.alternateAddress !== undefined ? { alternateAddress: opts.alternateAddress } : {}),
			...(opts.allowLidWhenPnUnknown !== undefined ? { allowLidWhenPnUnknown: opts.allowLidWhenPnUnknown } : {}),
			identity: this.port.identity
		})
		const target = decision.address
		const built = buildOutgoing(content, {
			...(opts.messageSecret !== undefined ? { messageSecret: opts.messageSecret } : {}),
			...(opts.viewOnce !== undefined ? { viewOnce: opts.viewOnce } : {}),
			...(opts.aiLabel !== undefined ? { aiLabel: opts.aiLabel } : {}),
			...(opts.secureMetaServiceLabel !== undefined ? { secureMetaServiceLabel: opts.secureMetaServiceLabel } : {})
		})
		const id = opts.messageId ?? generateMessageId()
		const isGroup = classifyAddress(target) === 'group'
		let encType: string
		let ciphertext: Uint8Array
		if (isGroup) {
			// The distribution must be delivered before the first
			// group ciphertext that needs it — and, on a retry, before
			// a re-encrypted one: ensureGroupDistribution consults the
			// delivery record, so members already supplied are skipped
			// and members that failed are retried instead of assumed.
			await this.ensureGroupDistribution(target, opts)
			ciphertext = await this.port.signal.encryptForGroup(target, built.protoBytes)
			encType = 'skmsg'
		} else {
			const peerId = peerIdFromJid(target)
			try {
				const encrypted = await this.port.signal.encryptForPeer(peerId, built.protoBytes)
				encType = encrypted.kind
				ciphertext = encrypted.body
			} catch (err) {
				if (err instanceof SignalError && opts.peerBundle !== undefined) {
					await this.port.signal.processPeerBundle(peerId, opts.peerBundle)
					const encrypted = await this.port.signal.encryptForPeer(peerId, built.protoBytes)
					encType = encrypted.kind
					ciphertext = encrypted.body
				} else if (err instanceof SignalError) {
					throw new KernelError(
						'messages/no-session',
						`no signal session exists for ${target} and no peer bundle was supplied`,
						{ chatId: target, cause: err.code }
					)
				} else {
					throw err
				}
			}
		}

		const stanzaContent: BinaryNode[] = [{ tag: 'enc', attrs: { v: '2', type: encType }, content: ciphertext }]
		if (built.requiresBiz) {
			// The <biz> companion node (catalog 4.3): without it the server
			// accepts an interactive stanza but the recipient never renders it.
			stanzaContent.push({
				tag: 'biz',
				attrs: {
					actual_actors: '2',
					host_storage: '2',
					privacy_mode_ts: `${Math.floor(this.now() / 1000)}`
				},
				content: []
			})
		}

		const stanza: BinaryNode = {
			tag: 'message',
			attrs: { to: target, id, type: stanzaTypeFor(kind) },
			content: stanzaContent
		}
		// Bagian 6.5: the commit below happens only once the send itself
		// has succeeded. With a tracked send that is the moment the frame
		// is flushed; a rejection is a structured transient failure, so it
		// flows into sendWithRetry (and, once attempts are exhausted, the
		// dead-letter list) instead of being committed as sent. Ports
		// without a tracked send keep the synchronous handoff.
		await this.sendStanza(stanza)

		// Commit the outbound message to the store (and the outbound
		// dedup namespace) immediately after the successful send, before
		// waiting on anything else. The envelope rides along: a retry
		// receipt answers from this record, so the re-send must rebuild
		// the same wrapper — built.messageSecret is the secret actually
		// stamped (supplied, or generated for a biz-required kind), not
		// just the one the caller passed in.
		const stored: StoredMessage = {
			id,
			chatId: target,
			from: this.port.creds()?.me?.id ?? '',
			fromMe: true,
			content,
			timestamp: this.now(),
			...(built.messageSecret !== undefined ? { messageSecret: new Uint8Array(built.messageSecret) } : {}),
			...(opts.viewOnce !== undefined ? { viewOnce: opts.viewOnce } : {}),
			...(opts.aiLabel !== undefined ? { aiLabel: opts.aiLabel } : {}),
			...(opts.secureMetaServiceLabel !== undefined ? { secureMetaServiceLabel: opts.secureMetaServiceLabel } : {})
		}
		this.store.upsert(target, stored)
		this.dedup.set(`${target}|${stored.from}|out|${id}`, true)
		return stored
	}

	/**
	 * Deliver the current sender-key distribution to every member that
	 * does not already hold it, one authenticated 1:1 stanza per member.
	 * The distribution bytes are secret key material: they are encrypted
	 * under each member's 1:1 session and never sent to the group
	 * itself, so no router — including the server — ever sees the chain
	 * key. Each member has its own bounded retry budget, separate from
	 * the message-send budget; a member that ultimately cannot be
	 * reached fails the send loudly instead of being silently skipped.
	 */
	private async ensureGroupDistribution(groupId: string, opts: SendOptions): Promise<void> {
		const members = opts.groupMembers
		if (!members || members.length === 0) {
			throw new KernelError(
				'messages/group-members-required',
				'a group send requires groupMembers: the sender-key distribution is encrypted per recipient and is never broadcast in the clear',
				{ chatId: groupId }
			)
		}

		const { distributionMessage, keyId } = await this.port.signal.createGroupSession(groupId)
		let record = this.distributionDelivered.get(groupId)
		if (record && record.keyId !== keyId) {
			// The sender key rotated: the record belongs to a different
			// chain, so every member needs the new distribution.
			this.distributionDelivered.delete(groupId)
			record = undefined
		}

		const selfJid = this.port.creds()?.me?.id
		const selfId = selfJid !== undefined ? peerIdFromJid(selfJid) : undefined
		const delivered = record?.members ?? new Set<string>()
		const pending = members.filter((member) => {
			const peerId = peerIdFromJid(member)
			return peerId !== selfId && (record === undefined || !record.members.has(peerId))
		})
		for (const member of pending) {
			await this.sendDistributionToMember(groupId, member, distributionMessage, opts.groupPeerBundles)
			delivered.add(peerIdFromJid(member))
		}

		if (this.distributionDelivered.size >= MAX_DISTRIBUTION_GROUPS && !this.distributionDelivered.has(groupId)) {
			// Oldest-first eviction: the record is only an optimisation,
			// re-distributing is always safe.
			const oldest = this.distributionDelivered.keys().next().value
			if (oldest !== undefined) {
				this.distributionDelivered.delete(oldest)
			}
		}

		this.distributionDelivered.set(groupId, { keyId, members: delivered })
	}

	/**
	 * Encrypt one distribution for one member and send it, with its own
	 * bounded retry budget. The send is tracked when the port offers
	 * it (HB-526 addendum): a rejected tracked send is a transient
	 * failure inside this budget, and the member is only marked
	 * delivered by the caller once this resolves — a frame that never
	 * left must never become a delivery record.
	 */
	private async sendDistributionToMember(
		groupId: string,
		member: string,
		distributionMessage: Uint8Array,
		bundles: Record<string, PeerPreKeyBundle> | undefined
	): Promise<void> {
		const peerId = peerIdFromJid(member)
		const protoBytes = buildSenderKeyDistributionProto(groupId, distributionMessage)
		let attempts = 0
		for (;;) {
			attempts += 1
			try {
				let encrypted
				try {
					encrypted = await this.port.signal.encryptForPeer(peerId, protoBytes)
				} catch (err) {
					if (err instanceof SignalError) {
						const bundle = bundles?.[peerId]
						if (bundle !== undefined) {
							await this.port.signal.processPeerBundle(peerId, bundle)
							encrypted = await this.port.signal.encryptForPeer(peerId, protoBytes)
						} else {
							throw new KernelError(
								'messages/no-session',
								`no signal session exists for group member ${member} and no bundle was supplied`,
								{ chatId: groupId, cause: err.code }
							)
						}
					} else {
						throw err
					}
				}

				await this.sendStanza({
					tag: 'message',
					attrs: { to: member, id: generateMessageId(), type: 'text' },
					content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
				})
				return
			} catch (err) {
				const retryable = isTransient(err) && attempts < MAX_DISTRIBUTION_ATTEMPTS
				if (retryable) {
					await this.sleep(100 * 2 ** (attempts - 1))
					continue
				}

				throw err
			}
		}
	}

	// ---- receive --------------------------------------------------------------

	/**
	 * The receive-queue key for a stanza: the SENDER's peer id, never
	 * the chat. A sender-key distribution arrives in the sender's 1:1
	 * chat while the group ciphertext it unlocks arrives in the group
	 * chat — only the shared sender key serialises the two (HB-540).
	 * Stanzas whose sender cannot be determined share the empty key;
	 * handleIncoming rejects them with a structured event either way.
	 */
	private receiveKeyOf(node: BinaryNode): string {
		const from = typeof node.attrs?.['from'] === 'string' ? node.attrs['from'] : ''
		if (from.length === 0) {
			return ''
		}

		let sender = from
		if (classifyAddress(from) === 'group') {
			const participant = typeof node.attrs?.['participant'] === 'string' ? node.attrs['participant'] : ''
			if (participant.length === 0) {
				return ''
			}

			sender = participant
		}

		// Canonicalise through the identity map when the sender's other
		// address form is already linked, so a distribution arriving
		// under one form serialises with group traffic under the other.
		let canonical = sender
		try {
			canonical = this.port.identity.pnFor(sender) ?? sender
		} catch {
			canonical = sender
		}

		return peerIdFromJid(canonical)
	}

	/**
	 * Serialise handleIncoming per sender (HB-540, invariant C: receive
	 * order decrypt → commit → receipt). The stanza dispatcher hands
	 * stanzas over synchronously without awaiting, so without this
	 * queue a group ciphertext could start decrypting before the
	 * distribution stanza right ahead of it had committed its sender
	 * key — the message then failed with 'signal/no-sender-key' and,
	 * v3 sending no retry receipt on decrypt failure, was lost.
	 *
	 * The wait for a turn is bounded by the same watchdog as the send
	 * locks: on timeout the watchdog event fires and the stanza
	 * proceeds anyway — the wait is cancelled, the holder is never
	 * killed mid-operation, and no message is dropped over a stuck
	 * queue. Queue entries delete themselves as soon as they drain.
	 */
	private enqueueReceive(node: BinaryNode): void {
		const key = this.receiveKeyOf(node)
		let entry = this.receiveQueues.get(key)
		if (entry === undefined) {
			if (this.receiveQueues.size >= MAX_RECEIVE_QUEUES) {
				entry = this.overflowReceive ??= { tail: Promise.resolve(), pending: 0 }
			} else {
				entry = { tail: Promise.resolve(), pending: 0 }
				this.receiveQueues.set(key, entry)
			}
		}

		const current = entry
		const isOverflow = current === this.overflowReceive
		current.pending += 1
		const previous = current.tail
		let releaseInner: (() => void) | undefined
		const mine = new Promise<void>((resolve) => {
			releaseInner = resolve
		})
		current.tail = previous.then(() => mine)
		const startedAt = this.now()
		void (async () => {
			let timer: ReturnType<typeof setTimeout> | undefined
			try {
				await Promise.race([
					previous,
					new Promise<void>((resolve) => {
						timer = setTimeout(() => {
							this.bus.emit('messages.lock-watchdog', { chatId: key, waitedMs: this.now() - startedAt })
							resolve()
						}, this.lockTimeoutMs)
					})
				])
			} finally {
				if (timer !== undefined) {
					clearTimeout(timer)
				}
			}

			try {
				if (!this.disposed) {
					await this.handleIncoming(node)
				}
			} catch {
				// handleIncoming routes every expected failure to an event;
				// this catch is the last line against an orphaned rejection.
			} finally {
				releaseInner?.()
				current.pending -= 1
				if (!isOverflow && current.pending <= 0 && this.receiveQueues.get(key) === current) {
					this.receiveQueues.delete(key)
				}
			}
		})()
	}

	private async handleIncoming(node: BinaryNode): Promise<void> {
		const chatId = typeof node.attrs?.['from'] === 'string' ? node.attrs['from'] : ''
		const id = typeof node.attrs?.['id'] === 'string' ? node.attrs['id'] : ''
		if (chatId.length === 0 || id.length === 0) {
			this.bus.emit('messages.decrypt-failure', { chatId, id, code: 'messages/missing-address' })
			return
		}

		const isGroup = classifyAddress(chatId) === 'group'
		const participant = typeof node.attrs?.['participant'] === 'string' ? node.attrs['participant'] : undefined
		const sender = isGroup ? (participant ?? '') : chatId
		if (sender.length === 0) {
			this.bus.emit('messages.decrypt-failure', { chatId, id, code: 'messages/missing-participant' })
			return
		}

		const children = Array.isArray(node.content) ? node.content : []
		// Wire children are typed as nodes, but a malformed stanza can
		// carry null / non-object entries; reading `.tag` off one throws
		// a raw TypeError and the stanza then dies silently in the
		// handler's catch. Filter to real nodes first, so a malformed
		// child yields the structured 'messages/no-enc-node' event.
		const isNodeChild = (child: unknown): child is BinaryNode => child !== null && typeof child === 'object'
		// Bot msmsg payloads (D-1457-A) ride beside the signal ciphertext:
		// either as their own `msmsg` child or as an `enc` child typed
		// 'msmsg'. They are NOT signal ciphertext, so they are peeled off
		// before the enc lookup and decrypted on their own key schedule;
		// the ordinary enc flow below is untouched when one is present.
		const botNode =
			children.find((child) => isNodeChild(child) && child.tag === 'msmsg') ??
			children.find((child) => isNodeChild(child) && child.tag === 'enc' && child.attrs?.['type'] === 'msmsg')
		let botHandled = false
		if (botNode !== undefined && botNode.content instanceof Uint8Array) {
			botHandled = this.handleBotMsmsg(botNode, chatId, id, sender)
		}

		const encNode = children.find((child) => isNodeChild(child) && child.tag === 'enc' && child !== botNode)
		if (encNode === undefined || !(encNode.content instanceof Uint8Array)) {
			if (botHandled) {
				// A bot-only stanza: the msmsg payload was the message.
				return
			}

			this.bus.emit('messages.decrypt-failure', { chatId, id, code: 'messages/no-enc-node' })
			return
		}

		// Canonicalise the sender BEFORE any decryption (HB-549):
		// sessions and sender keys are keyed by peer id, and a peer
		// whose two address forms are already linked must decrypt
		// under ONE canonical id — decrypting under the raw form the
		// stanza happened to arrive in looks up a session that was
		// established under the other form and fails. Only mappings
		// known before this stanza are used; the participant_alt link
		// below still runs after decryption, in spec order.
		const canonicalSenderJid = this.canonicalJid(sender)
		const senderPeerId = peerIdFromJid(canonicalSenderJid)

		const encType = typeof encNode.attrs?.['type'] === 'string' ? encNode.attrs['type'] : 'msg'
		// A sender-key distribution in the clear: the chain key inside
		// would be visible to anyone routing the stanza, including the
		// server. Refuse it outright — distributions only arrive
		// encrypted inside an authenticated 1:1 session (decrypted
		// below), never as a plaintext group stanza. Real group
		// ciphertext does not parse as a distribution shape, so the
		// check cannot misroute it.
		let parsed: ParsedMessage | undefined
		if (isGroup && encType === 'skmsg') {
			try {
				const candidate = parseMessageProto(encNode.content)
				if ('senderKeyDistribution' in candidate.content) {
					this.bus.emit('messages.decrypt-failure', { chatId, id, code: 'messages/plaintext-distribution-rejected' })
					return
				}
			} catch {
				// Not a distribution stanza: fall through to decryption.
			}
		}

		if (parsed === undefined) {
			let plaintext: Uint8Array
			try {
				plaintext = isGroup
					? await this.port.signal.decryptFromGroup(chatId, senderPeerId, encNode.content)
					: await this.port.signal.decryptFromPeer(senderPeerId, encType as CiphertextKind, encNode.content)
			} catch (err) {
				this.noteDecryptFailure(chatId, id, canonicalSenderJid, errorCodeOf(err))
				return
			}

			try {
				parsed = parseMessageProto(plaintext)
			} catch (err) {
				this.noteDecryptFailure(chatId, id, canonicalSenderJid, errorCodeOf(err))
				return
			}

			// A successful decrypt breaks the consecutive-failure run
			// for this peer (O-1470-A).
			this.decryptFailures.delete(canonicalSenderJid)
		}

		// Identity normalisation (Bagian 3 step 2): when the stanza carries
		// both address forms of the sender, link them so later dedup and
		// addressing see one canonical peer.
		const alternate = typeof node.attrs?.['participant_alt'] === 'string' ? node.attrs['participant_alt'] : undefined
		if (alternate !== undefined) {
			try {
				if (classifyAddress(sender) === 'user-pn' && classifyAddress(alternate) === 'user-lid') {
					this.port.identity.link(sender, alternate)
					this.serviceBus().emit('lid-mapping.update', { mappings: [{ lid: alternate, pn: sender }] })
				} else if (classifyAddress(sender) === 'user-lid' && classifyAddress(alternate) === 'user-pn') {
					this.port.identity.link(alternate, sender)
					this.serviceBus().emit('lid-mapping.update', { mappings: [{ lid: sender, pn: alternate }] })
				}
			} catch {
				// A malformed pairing hint never blocks the message itself.
			}
		}

		const canonicalSender = this.port.identity.pnFor(sender) ?? sender
		const dedupKey = `${chatId}|${canonicalSender}|in|${id}`
		if (this.dedup.has(dedupKey)) {
			// Already committed once: no reprocessing. But a committed
			// message whose receipt failed to leave is owed that
			// receipt (HB-561): the redelivery that dedup just caught
			// is the retry opportunity, so re-send the receipt before
			// returning instead of acknowledging nothing, forever.
			if (!this.receipted.has(dedupKey)) {
				try {
					this.port.sendNode(this.buildReceiptNode(chatId, id, sender, isGroup))
					this.receipted.set(dedupKey, true)
				} catch (err) {
					this.bus.emit('messages.receipt-failed', { chatId, id, code: errorCodeOf(err) })
				}
			}

			return
		}

		// A sender-key distribution is processed as part of handling, before
		// the commit point, so a following group message can decrypt. Only
		// distributions decrypted from the sender's authenticated 1:1
		// session reach this point — a distribution in the clear was
		// rejected above and never passed to the provider — so `sender`
		// here is the authenticated 1:1 peer, never an unverified
		// participant attribute.
		if ('senderKeyDistribution' in parsed.content) {
			const distribution = (parsed.content as { senderKeyDistribution: { groupId: string; distribution: Uint8Array } })
				.senderKeyDistribution
			try {
				// The group is named inside the distribution itself: the
				// stanza arrived as a 1:1 message, so `chatId` here is
				// the sender's chat, not the group.
				await this.port.signal.processGroupDistribution(distribution.groupId, senderPeerId, distribution.distribution)
			} catch (err) {
				this.bus.emit('messages.decrypt-failure', { chatId, id, code: errorCodeOf(err) })
				return
			}
		}

		const stored: StoredMessage = {
			id,
			chatId,
			from: sender,
			fromMe: false,
			content: parsed.content,
			timestamp: this.now(),
			// The envelope is part of the message: a retry receipt
			// answers from this record, and the re-send must rebuild
			// the same view-once wrapper / secret / label the peer
			// originally sent (HB-533 addendum). The secret is copied
			// — parsed bytes alias the decrypted buffer.
			...(parsed.messageSecret !== undefined ? { messageSecret: new Uint8Array(parsed.messageSecret) } : {}),
			...(parsed.viewOnce !== undefined ? { viewOnce: parsed.viewOnce } : {}),
			...(parsed.aiLabel !== undefined ? { aiLabel: parsed.aiLabel } : {})
		}
		this.store.upsert(chatId, stored)
		this.dedup.set(dedupKey, true)

		// Receipt strictly after commit (Bagian 3 step 5). Success is
		// recorded against the dedup key (HB-561): a failure leaves
		// the key unmarked, so a redelivery re-sends the receipt from
		// the dedup branch above.
		try {
			this.port.sendNode(this.buildReceiptNode(chatId, id, sender, isGroup))
			this.receipted.set(dedupKey, true)
		} catch (err) {
			this.bus.emit('messages.receipt-failed', { chatId, id, code: errorCodeOf(err) })
		}

		this.bus.emit('messages.upsert', { message: stored })
		// Reaction and delete-for-everyone arrive as ordinary protocol
		// messages whose parsed content carries the target key; surface
		// them on their dedicated events as well, after the commit.
		if ('reaction' in parsed.content) {
			const reaction = (parsed.content as { reaction: ReactionInput }).reaction
			this.serviceBus().emit('messages.reaction', { reactions: [{ key: reaction.key, text: reaction.text }] })
		}

		if ('delete' in parsed.content) {
			const deletion = (parsed.content as { delete: DeleteInput }).delete
			this.serviceBus().emit('messages.delete', { keys: [deletion.key] })
		}

		if (this.onContent !== undefined) {
			try {
				this.onContent({ message: stored, parsed })
			} catch {
				// Hook failures are isolated from the pipeline by design.
			}
		}
	}

	/** The canonical (phone-number) form of a JID when the identity map already links its other form; the JID itself otherwise. */
	private canonicalJid(jid: string): string {
		try {
			return this.port.identity.pnFor(jid) ?? jid
		} catch {
			return jid
		}
	}

	private buildReceiptNode(chatId: string, id: string, sender: string, isGroup: boolean): BinaryNode {
		const attrs: Record<string, string> = { id, to: chatId }
		if (isGroup) {
			attrs['participant'] = sender
		}

		return { tag: 'receipt', attrs }
	}

	/**
	 * Decrypt one bot msmsg payload (D-1457-A) and surface it as the
	 * 'messages.meta-ai' service event. Returns false when the host
	 * supplied no secret for this stanza — the payload is then not
	 * this service's to open and the stanza flows on untouched. A
	 * decryption failure is reported on 'messages.decrypt-failure'
	 * with the structured 'meta-ai/...' code and still counts as
	 * handled: the payload was addressed to this path, not to the
	 * signal pipeline. The candidate message ids are the id forms the
	 * stanza itself names, plus the stanza id; the candidate targets
	 * are the account's own ids (its phone-number form and, when the
	 * identity map links one, its LID form).
	 */
	private handleBotMsmsg(node: BinaryNode, chatId: string, id: string, sender: string): boolean {
		if (this.botMessageSecret === undefined || !(node.content instanceof Uint8Array)) {
			return false
		}

		let secret: Uint8Array | undefined
		try {
			secret = this.botMessageSecret({ chatId, id, sender })
		} catch {
			secret = undefined
		}

		if (secret === undefined) {
			return false
		}

		const attr = (name: string): string | undefined => {
			const value = node.attrs?.[name]
			return typeof value === 'string' && value.length > 0 ? value : undefined
		}
		const messageIdCandidates = [attr('botEditTargetId'), attr('stanzaId'), attr('metaTargetId'), id].filter(
			(candidate): candidate is string => candidate !== undefined
		)
		const targetJidCandidates: string[] = []
		try {
			const me = this.port.creds()?.me?.id
			if (typeof me === 'string' && me.length > 0) {
				targetJidCandidates.push(me)
				const lid = this.port.identity.lidFor(me)
				if (lid !== undefined && lid !== me) {
					targetJidCandidates.push(lid)
				}
			}
		} catch {
			// No usable own-id candidates: decryption still proceeds
			// with the bare (id-only) combinations.
		}

		try {
			const outcome = parseMsmsgBotMessage({
				encrypted: node.content,
				secret,
				messageIdCandidates,
				targetJidCandidates
			})
			this.serviceBus().emit('messages.meta-ai', {
				payload: {
					chatId,
					id,
					from: sender,
					text: outcome.text,
					response: outcome.response,
					...(outcome.messageId !== undefined ? { messageId: outcome.messageId } : {})
				}
			})
			return true
		} catch (err) {
			this.bus.emit('messages.decrypt-failure', { chatId, id, code: errorCodeOf(err) })
			return true
		}
	}

	/**
	 * One decrypt failure (O-1470-A): the failure event fires and the
	 * peer's consecutive-failure counter advances; at the threshold
	 * the escalation event fires. Spec Bagian 7 wants a session
	 * rebuild on a run of failures, and the provider contract has no
	 * rebuild primitive, so the rebuild is surfaced to the host
	 * through that event instead of being faked here. Answering the
	 * failure with a retry receipt was considered and deliberately
	 * NOT done: the pinned pipeline tests require a decrypt failure
	 * to produce no receipt of any kind (a receipt may only follow a
	 * commit, Bagian 3), so the re-send request stays the peer's and
	 * the server's business, driven by the missing receipt.
	 */
	private noteDecryptFailure(chatId: string, id: string, canonicalSenderJid: string, code: string): void {
		this.bus.emit('messages.decrypt-failure', { chatId, id, code })
		const failures = (this.decryptFailures.get(canonicalSenderJid) ?? 0) + 1
		this.decryptFailures.set(canonicalSenderJid, failures)
		if (failures >= DECRYPT_FAILURE_ESCALATION_THRESHOLD) {
			this.bus.emit('messages.decrypt-failure-escalation', {
				chatId,
				peerId: peerIdFromJid(canonicalSenderJid),
				failures,
				code
			})
		}
	}

	// ---- retry receipts -----------------------------------------------------------

	/**
	 * Answer a retry receipt: the peer reports it could not decrypt a
	 * message and asks for it again.
	 *
	 * v3-defined shape (the retry-receipt wire shape is NOT yet verified
	 * against the real protocol — see WORKLOG): a `receipt` stanza with
	 * `type: 'retry'` and `id` the undecryptable message's id. Group
	 * form: `to` the group, `participant` (or `from`) the requesting
	 * member. 1:1 form: `from` the peer, with `to` either absent or our
	 * own JID (the server-routed form).
	 *
	 * The group request is honoured only for members the local delivery
	 * record already lists for the group: handing the sender key to
	 * anyone else would let a non-member decrypt the group. A member
	 * whose record was lost (e.g. restart) gets the distribution again
	 * on the next group send instead.
	 *
	 * A 1:1 request is answered from the store (spec Bagian 10): the
	 * stored content is re-sent under the same message id with fresh
	 * encryption, carrying the stored envelope (view-once version,
	 * message secret, AI label, secure-meta label) so the re-send is
	 * the same message, not a plain one (HB-533 addendum). Re-sends per message are capped; a message that is
	 * not in the store, or a request beyond the cap, is answered with a
	 * structured 'messages.retry-not-found' event, never silence.
	 */
	/** The shared service bus viewed with the service event map (see start()). */
	private serviceBus(): TypedBus<ServiceEventMap> {
		return this.bus as unknown as TypedBus<ServiceEventMap>
	}

	/**
	 * Surface a non-retry receipt stanza as 'message-receipt.update'.
	 * Only the attributes this layer already reads on receipts are
	 * carried (id, chat, type, participant); a stanza without an id or
	 * an addressable chat is not an event.
	 */
	private emitReceiptUpdate(node: BinaryNode): void {
		const attr = (name: string): string | undefined => {
			const value = node.attrs?.[name]
			return typeof value === 'string' && value.length > 0 ? value : undefined
		}
		const messageId = attr('id')
		const chatId = attr('from') ?? attr('to')
		if (messageId === undefined || chatId === undefined) {
			return
		}

		const receipt: Record<string, string> = { chatId, messageId }
		const type = attr('type')
		if (type !== undefined) {
			receipt['type'] = type
		}

		const participant = attr('participant')
		if (participant !== undefined) {
			receipt['participant'] = participant
		}

		this.serviceBus().emit('message-receipt.update', { receipts: [receipt] })
	}

	private async handleRetryReceipt(node: BinaryNode): Promise<void> {
		if (node.attrs?.['type'] !== 'retry') {
			this.emitReceiptUpdate(node)
			return
		}

		const toAttr = typeof node.attrs?.['to'] === 'string' && node.attrs['to'].length > 0 ? node.attrs['to'] : undefined
		const fromAttr = typeof node.attrs?.['from'] === 'string' && node.attrs['from'].length > 0 ? node.attrs['from'] : undefined
		// Group form (HB-548): the group may sit in EITHER attribute —
		// the direct form addresses the receipt to the group, the
		// server-routed form addresses it to our own JID with the
		// group as `from`. Checking only `to ?? from` routed the
		// server-routed form into the 1:1 branch below, where the
		// group JID became the "peer chat" and the request was lost.
		const groupJid = [toAttr, fromAttr].find((jid) => jid !== undefined && classifyAddress(jid) === 'group')
		if (groupJid !== undefined) {
			await this.handleGroupRetryReceipt(node, groupJid)
			return
		}

		// 1:1: the requesting peer is always `from`, in both the bare
		// form (no `to`) and the server-routed form (`to` is our JID).
		// The peer chat is canonicalised before the store lookup, the
		// retry counter and the re-send (HB-549 faset 2): outbound
		// messages are stored under the resolved (canonical) chat, so
		// a request arriving under the peer's other address form would
		// otherwise miss the store and be answered not-in-store.
		const peerChat = fromAttr === undefined ? undefined : this.canonicalJid(fromAttr)
		const messageId = typeof node.attrs?.['id'] === 'string' && node.attrs['id'].length > 0 ? node.attrs['id'] : undefined
		if (peerChat === undefined || messageId === undefined) {
			return
		}

		const retryKey = `${peerChat}:${messageId}`
		const retryCount = (this.retryCounts.get(retryKey) ?? 0) + 1
		this.retryCounts.set(retryKey, retryCount)
		if (retryCount > MAX_MESSAGE_RETRY_RESENDS) {
			this.bus.emit('messages.retry-not-found', { chatId: peerChat, messageId, reason: 'retry-limit' })
			return
		}

		const stored = this.store.get(peerChat, messageId)
		if (stored === undefined) {
			this.bus.emit('messages.retry-not-found', { chatId: peerChat, messageId, reason: 'not-in-store' })
			return
		}

		// The re-send goes through send(), not sendWithRetry directly:
		// send() owns the per-chat lock, so a retry re-send is serialised
		// with any in-flight send to the same chat instead of jumping
		// the queue (spec Bagian 6). The stored envelope rides along,
		// so the re-send rebuilds the same view-once wrapper / secret /
		// label instead of degrading to a plain message (HB-533
		// addendum). The handler stays fire-and-forget — a failed
		// re-send is reported on the bus, never an orphaned rejection
		// — but the send itself now waits its turn.
		void this.send(peerChat, stored.content, {
			messageId,
			...(stored.messageSecret !== undefined ? { messageSecret: stored.messageSecret } : {}),
			...(stored.viewOnce !== undefined ? { viewOnce: stored.viewOnce } : {}),
			...(stored.aiLabel !== undefined ? { aiLabel: stored.aiLabel } : {}),
			...(stored.secureMetaServiceLabel !== undefined ? { secureMetaServiceLabel: stored.secureMetaServiceLabel } : {})
		}).catch((err: unknown) => {
			this.bus.emit('messages.receipt-failed', { chatId: peerChat, id: messageId, code: errorCodeOf(err) })
		})
	}

	/** Group branch of handleRetryReceipt: re-send the sender-key distribution to a recorded member. */
	private async handleGroupRetryReceipt(node: BinaryNode, groupId: string): Promise<void> {
		const requester =
			typeof node.attrs?.['participant'] === 'string'
				? node.attrs['participant']
				: typeof node.attrs?.['from'] === 'string'
					? node.attrs['from']
					: ''
		if (requester.length === 0) {
			return
		}

		const record = this.distributionDelivered.get(groupId)
		if (!record || !record.members.has(peerIdFromJid(requester))) {
			return
		}

		// The group branch is capped exactly like the 1:1 branch
		// (HB-555): without a cap, a member (or a forged receipt
		// naming one) could make this service re-send the sender-key
		// distribution without limit. Past the cap the answer is the
		// same structured 'retry-limit' event the 1:1 branch emits.
		const messageId = typeof node.attrs?.['id'] === 'string' && node.attrs['id'].length > 0 ? node.attrs['id'] : undefined
		if (messageId !== undefined) {
			const retryKey = `${groupId}:${peerIdFromJid(requester)}:${messageId}`
			const retryCount = (this.retryCounts.get(retryKey) ?? 0) + 1
			this.retryCounts.set(retryKey, retryCount)
			if (retryCount > MAX_MESSAGE_RETRY_RESENDS) {
				this.bus.emit('messages.retry-not-found', { chatId: groupId, messageId, reason: 'retry-limit' })
				return
			}
		}

		try {
			const { distributionMessage, keyId } = await this.port.signal.createGroupSession(groupId)
			await this.sendDistributionToMember(groupId, requester, distributionMessage, undefined)
			if (record.keyId !== keyId) {
				// The sender key rotated since the record was made: the
				// re-send carried the new chain, and the other members
				// are re-supplied on the next group send. The record is
				// written only AFTER the send resolves (HB-541): writing
				// it before a failing send would falsely claim the
				// requester holds the new chain, and the next group send
				// would skip them yet resolve — silent non-delivery.
				this.distributionDelivered.set(groupId, { keyId, members: new Set([peerIdFromJid(requester)]) })
			}
		} catch (err) {
			this.bus.emit('messages.distribution-failed', { chatId: groupId, member: requester, code: errorCodeOf(err) })
		}
	}

	// ---- read receipts -----------------------------------------------------------

	/**
	 * Send read receipts for messages present in the store. Ids with no
	 * committed message are skipped; the return value is the number of
	 * receipts actually sent, so the skip stays observable.
	 */
	readMessages(chatId: string, ids: string[]): number {
		// The receipt type follows the 'readreceipts' privacy setting:
		// anything other than 'all' means the peer must not learn the
		// messages were read, so the self-only form is sent instead.
		// Until the setting is known the default stays 'read'.
		const type = this.readReceiptsPrivacy !== undefined && this.readReceiptsPrivacy !== 'all' ? 'read-self' : 'read'
		let sent = 0
		for (const id of ids) {
			if (this.store.get(chatId, id) === undefined) {
				continue
			}

			try {
				this.port.sendNode({ tag: 'receipt', attrs: { id, to: chatId, type } })
				sent += 1
			} catch (err) {
				this.bus.emit('messages.receipt-failed', { chatId, id, code: errorCodeOf(err) })
			}
		}

		return sent
	}

	// ---- internals -----------------------------------------------------------------

	private recordDeadLetter(chatId: string, content: ContentInput, err: unknown, attempts: number): void {
		const entry: DeadLetterEntry = {
			chatId,
			content,
			errorCode: errorCodeOf(err),
			attempts,
			at: this.now()
		}
		this.deadLetterList.push(entry)
		while (this.deadLetterList.length > DEAD_LETTER_LIMIT) {
			this.deadLetterList.shift()
		}

		this.bus.emit('messages.dead-letter', { entry })
	}

	/**
	 * Per-chat mutex with a bounded wait AND a bounded hold (Bagian 6).
	 * The wait bound is enforced by racing the queue tail against a
	 * timeout: a waiter that outlives it fails with
	 * 'messages/lock-timeout' and the watchdog event fires. The hold
	 * bound (HB-562) is a per-holder timer started at acquisition: when
	 * it fires, the watchdog event fires again and the handle's
	 * `expired` promise rejects, so the holder's operation fails with
	 * the same structured 'messages/lock-timeout' and the caller's
	 * finally releases the lock for the next waiter. The watchdog
	 * never kills the transport and never guesses the stuck
	 * operation's outcome.
	 */
	private async acquireLock(chatId: string): Promise<LockHandle> {
		let entry = this.locks.get(chatId)
		if (entry === undefined) {
			entry = { tail: Promise.resolve(), waiters: 0 }
			this.locks.set(chatId, entry)
		}

		const current = entry
		current.waiters += 1
		const startedAt = this.now()
		let releaseInner: (() => void) | undefined
		const mine = new Promise<void>((resolve) => {
			releaseInner = resolve
		})
		const previous = current.tail
		current.tail = previous.then(() => mine)

		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			await Promise.race([
				previous,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => {
						this.bus.emit('messages.lock-watchdog', { chatId, waitedMs: this.now() - startedAt })
						reject(
							new KernelError('messages/lock-timeout', `per-chat lock for ${chatId} was not acquired within ${this.lockTimeoutMs}ms`, {
								chatId,
								timeoutMs: this.lockTimeoutMs
							})
						)
					}, this.lockTimeoutMs)
				})
			])
		} catch (err) {
			// Timed out while waiting: step out of the queue so the chain
			// behind us is not blocked by a waiter that already gave up.
			releaseInner?.()
			current.waiters -= 1
			throw err
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer)
			}
		}

		if (this.disposed) {
			releaseInner?.()
			current.waiters -= 1
			throw new KernelError('messages/disposed', 'the messages service was disposed while waiting for a chat lock')
		}

		// Hold watchdog (HB-562): armed at acquisition, disarmed by
		// release(). The startedAt of the hold is the acquisition
		// moment, so waitedMs on the event is the bound itself.
		const acquiredAt = this.now()
		let rejectHold: ((err: unknown) => void) | undefined
		const expired = new Promise<never>((_resolve, reject) => {
			rejectHold = reject
		})
		const holdTimer = setTimeout(() => {
			this.bus.emit('messages.lock-watchdog', { chatId, waitedMs: this.now() - acquiredAt })
			rejectHold?.(
				new KernelError('messages/lock-timeout', `per-chat lock for ${chatId} was held longer than ${this.lockTimeoutMs}ms`, {
					chatId,
					timeoutMs: this.lockTimeoutMs
				})
			)
		}, this.lockTimeoutMs)

		let released = false
		const release = (): void => {
			if (released) {
				return
			}

			released = true
			clearTimeout(holdTimer)
			releaseInner?.()
			current.waiters -= 1
			if (current.waiters <= 0 && this.locks.get(chatId) === current) {
				this.locks.delete(chatId)
			}
		}
		return { release, expired }
	}
}
