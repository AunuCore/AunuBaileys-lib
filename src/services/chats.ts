// Chat domain service: per-chat modifications ride the app-state
// patcher, so every method here is keys-gated by construction — without
// app-state keys the patcher throws 'service/requires-app-state-keys'
// and nothing is fabricated.
//
// Direct-chat theme: the wire shape for this feature rides the
// message relay pipeline as a protocol message (a theme setting
// payload, D-1698-B), which the SessionPort contract does not
// expose — this layer has no relay. The three legacy theme methods
// therefore still throw 'service/unsupported'; the recorded shape
// itself is available as a content value via
// buildDirectChatThemeContent below, which a host sends through the
// messages service like any other content.

import type { TypedBus } from '../bus/bus.js'
import type { SessionPort } from '../client/client.js'
import { classifyAddress, foldedUserServer, userIdentityKeyOf } from '../identity/identity.js'
import type { BinaryNode } from '../kernel/codec/node.js'
import { parseJid } from '../kernel/codec/jid.js'
import { TC_TOKEN_PRIVACY_XMLNS, TC_TOKEN_TYPE_TRUSTED_CONTACT, TC_TOKEN_WIRE_TAG } from '../kernel/codec/tokens.js'
import { KernelError, safeErrorMessage } from '../kernel/errors.js'
import { copyIntrinsicBytes, intrinsicByteLength, sliceWellFormed } from '../kernel/safe-render.js'
import { storedJsonHasDuplicateKeys } from '../kernel/stored-json.js'
import { adoptThenable, settleThenable } from '../kernel/thenable.js'
import { ProtoWriter } from '../kernel/session/proto.js'
import { AppStatePatcher, SYNC_ACTION_FIELD, boolAction, type AppStatePatchSpec } from './appstate.js'
import { parseInteropJid } from './interop.js'
import { buildMessageProto, type ChatThemeInput, type ChatThemeWallpaperInput, type ContentInput } from './message-proto.js'
import type { ServiceEventMap } from './events-config.js'
import type { DomainService } from './host.js'
import { SERVER_JID, attrOf, isCleanIdentifier, iterateChildren, unsupportedError } from './iq.js'

// HB-1004 addenda 232/233: function verdicts and
// catch-block classifications must survive a revoked
// Proxy — `instanceof` runs the proxy's getPrototypeOf
// trap, which throws a raw TypeError once the proxy is
// revoked, and typeof answers 'function' for a revoked
// callable whose bind then throws raw. A value that
// cannot answer its own shape is simply not that shape:
// false here lets every site's structured refusal speak
// instead of the raw throw. (The Array.isArray twin is
// isArrayValue below, addendum 216.)
const isByteArray = (value: unknown): value is Uint8Array => {
	try {
		return value instanceof Uint8Array
	} catch {
		return false
	}
}

const isKernelError = (value: unknown): value is KernelError => {
	try {
		return value instanceof KernelError
	} catch {
		return false
	}
}

const isLiveCallable = (value: unknown): boolean => {
	try {
		Object.getPrototypeOf(value as object)
		return true
	} catch {
		return false
	}
}

export interface ChatModification {
	archive?: boolean
	pin?: boolean
	/** Mute end timestamp in seconds, or null to unmute. */
	mute?: number | null
	markRead?: boolean
	delete?: boolean
	clear?: boolean
	star?: { messageId: string; fromMe?: boolean; starred: boolean; participant?: string }
}

const textEncoder = new TextEncoder()

// HB-1004 addendum 216: Array.isArray itself throws on a revoked
// proxy; the shape probes are guarded so a revoked host value
// takes the site's structured refusal instead of a raw TypeError.
const isArrayValue = (value: unknown): value is unknown[] => {
	try {
		return Array.isArray(value)
	} catch {
		return false
	}
}

const isRecordValue = (value: unknown): value is Record<string, unknown> => {
	try {
		return typeof value === 'object' && value !== null && !isArrayValue(value)
	} catch {
		return false
	}
}

// A host ack is lawful only as void or a result object; a
// primitive or array ack is a definitive refusal verdict,
// the same class as the false/null acks judged below.
// fix2114 (HB-676 addendum 247) / fix2115 (HB-676 addendum
// 248) / fix2116 (HB-1015 addendum 110): a record ack
// carrying a definitive refusal field — acknowledged ===
// false, or a non-empty error field — is that same refusal
// at every consumer of this predicate (the purge hook, the
// patcher, both tc-token store writes): each used to read
// it as success over work that never landed. Only the
// definitive fields are judged; a throwing field getter
// proves nothing and is guarded, never a raw throw.
// The definitive refusal fields themselves, judged on any
// object carrying material — a record, an array, a byte
// view, a stanza node: acknowledged === false, a non-empty
// error, or a non-empty errors list states the material
// beside it did not land / was not issued, whatever lawful
// fields ride along (fix2181 / fix2182 / fix2225 extend the
// ack judgement above to stored entries, issuance nodes and
// the favorites list). Only the definitive fields are
// judged; a throwing field getter proves nothing and is
// guarded, never a raw throw. fix2278/fix2280/fix2282/
// fix2284 (batch 3.1.6) extend the same judgement to
// constructor material, wallpaper key bytes and the
// encoded index; a callable slot carrying the field is
// judged like any other material.
const hasDefinitiveRefusalField = (value: unknown): boolean => {
	if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
		return false
	}

	try {
		const record = value as Record<string, unknown>
		if (record['acknowledged'] === false) {
			return true
		}

		const errors = record['errors']
		if (isArrayValue(errors) ? errors.length > 0 : errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '') {
			return true
		}

		const error = record['error']
		return error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(isArrayValue(error) && error.length === 0)
	} catch {
		return false
	}
}

const isRefusedAck = (ack: unknown): boolean => {
	if (ack === undefined) {
		return false
	}

	if (!isRecordValue(ack)) {
		return true
	}

	return hasDefinitiveRefusalField(ack)
}

// fix2525-fix2532 (batch 3.1.8): a lawful answer inside a
// Promise carrying a definitive refusal field on the
// Promise object itself declared that call failed beside
// its lawful settlement — every slot below judged the
// settled value, never the carrier. Only a thenable
// carrier judges here: a plain (non-thenable) answer is
// the resolved value itself and keeps its downstream
// verdict, and a throwing then getter beside a definitive
// field reads as the refusal. The judgement is captured
// before adoption; the adopted settlement is swallowed
// wherever the verdict leaves before it lands, so a late
// rejection never orphans.
const isDefinitiveThenableAnswer = (value: unknown): boolean => {
	if (!hasDefinitiveRefusalField(value)) {
		return false
	}

	try {
		return typeof (value as { then?: unknown }).then === 'function'
	} catch {
		return true
	}
}

const swallowSettlement = (adopted: Promise<unknown>): void => {
	void adopted.then(
		() => undefined,
		() => undefined
	)
}

/**
 * HB-795 addendum 29: one chat identity, several spellings
 * (device suffix, leading zeros) — the favorites dedupe keyed on
 * the verbatim string patched and emitted the same chat twice.
 * The canonical spelling drops the device and the leading zeros
 * (per hyphen segment for group ids).
 *
 * HB-858 addendum 2: the spelling helper forwarded anything the
 * identifier guard let through — 'abc', '123@evil.example' and
 * the bare server address '@g.us' all indexed a ghost patch and
 * emitted as a success. The chat id is now bound at this one
 * choke point to a recorded chat domain (the messages layer's
 * chat-address binding: user, group, channel, broadcast and
 * interop forms) with a canonical decimal userpart: each
 * segment canonicalises (leading zeros dropped) and must then
 * fit the canonical segment shape, at most 32 digits. A bare
 * digit string keys as its phone-number chat, like the
 * presence target binding. Anything else names no chat and
 * refuses before any patch is built.
 */
const CANONICAL_CHAT_SEGMENT = /^(?:0|[1-9][0-9]{0,31})$/

const canonicalChatSegment = (segment: string): string | undefined => {
	if (!/^\d+$/.test(segment)) {
		return undefined
	}

	const canonical = segment.replace(/^0+(?=\d)/, '')
	return CANONICAL_CHAT_SEGMENT.test(canonical) ? canonical : undefined
}

const canonicalChatId = (value: string): string => {
	const refuse = (): never => {
		throw new KernelError('service/invalid-request', 'a chat id must be a recorded chat address with a canonical decimal userpart', {})
	}

	// The recorded interop string form carries its integrator
	// prefix ahead of the user part; classifyAddress folds it
	// into 'other', so it binds through its own parse.
	const interop = parseInteropJid(value)
	if (interop !== undefined) {
		const user = canonicalChatSegment(interop.user)
		return user === undefined ? refuse() : `${interop.integrator}-${user}@${interop.server}`
	}

	const parsed = parseJid(value)
	if (parsed === undefined) {
		// A bare digit string is the phone-number chat.
		const bare = canonicalChatSegment(value)
		return bare === undefined ? refuse() : `${bare}@s.whatsapp.net`
	}

	const segments = parsed.user.split('-')
	switch (classifyAddress(value)) {
		case 'user-pn':
		case 'user-lid':
		case 'newsletter': {
			// HB-795 addendum 102 (fix1479): the hosted
			// spellings are one class with their plain
			// twins, but keeping the server verbatim
			// indexed one chat twice in app-state (a
			// hosted mute survived a plain unmute), split
			// the star index, and named favorites members
			// a plain REMOVE could not delete. The
			// canonical chat id folds hosted into its
			// plain class before any index, emit, purge
			// or member bytes are built from it.
			const user = segments.length === 1 ? canonicalChatSegment(segments[0] as string) : undefined
			return user === undefined ? refuse() : `${user}@${foldedUserServer(parsed.server)}`
		}
		case 'group': {
			if (segments.length > 2) {
				return refuse()
			}

			// HB-849 addendum 34: a group segment of "0"
			// (after leading zeros drop) names no group —
			// the ghost 0@g.us indexed patches like a real
			// chat. The group choke points refuse it; the
			// chat binding mirrors them.
			const canonical = segments.map(canonicalChatSegment)
			return canonical.some((segment) => segment === undefined || segment === '0') ? refuse() : `${canonical.join('-')}@g.us`
		}
		case 'broadcast': {
			// The one named broadcast is `status`; a broadcast
			// list id is decimal.
			if (parsed.user === 'status') {
				return 'status@broadcast'
			}

			const user = segments.length === 1 ? canonicalChatSegment(segments[0] as string) : undefined
			return user === undefined ? refuse() : `${user}@broadcast`
		}
		default:
			return refuse()
	}
}

/**
 * HB-1047: the star index names a message key (chat, id,
 * fromMe, participant) — for a group message the
 * participant is its sender, and the slot used to be
 * hard-coded '0', so a group star patched a key that does
 * not exist and never landed on other devices. The
 * participant binds like every outbound user slot: a bare
 * digit string keys as its phone-number address, a device
 * suffix and leading zeros drop, and a non-user or
 * non-digit address names no sender.
 */
const canonicalStarParticipant = (value: string): string => {
	const parsed = parseJid(value)
	if (parsed === undefined) {
		const bare = canonicalChatSegment(value)
		if (bare !== undefined) {
			return `${bare}@s.whatsapp.net`
		}

		throw new KernelError('service/invalid-request', 'chatModify star.participant must be a user jid', {})
	}

	const kind = classifyAddress(value)
	const user = canonicalChatSegment(parsed.user)
	if ((kind !== 'user-pn' && kind !== 'user-lid') || user === undefined) {
		throw new KernelError('service/invalid-request', 'chatModify star.participant must be a user jid', {})
	}

	// HB-795 addendum 102 (fix1479): the star index's
	// participant slot folds hosted like the chat id —
	// a hosted and a plain spelling of one sender built
	// two star indexes for one message.
	return `${user}@${foldedUserServer(parsed.server)}`
}

/**
 * HB-729 add. 1 / HB-754: a present modification key must carry a real
 * boolean. A wrong-typed truthy value ('false') used to coerce into
 * the opposite wire action, and an explicit undefined used to count
 * as present and apply the falsy action; both are refused here.
 */
/**
 * HB-1018 addendum 9: an identifier carrying whitespace names
 * nothing — the length-only star guard indexed an app-state patch
 * by message id ' ' and reported success.
 */
const reqNonBlankId = (value: unknown, message: string): string => {
	// HB-1018 addendum 24 / HB-982 addendum 17: control bytes and
	// overlong ids name nothing either (shared predicate).
	if (!isCleanIdentifier(value)) {
		throw new KernelError('service/invalid-request', message, {})
	}

	return value
}

const requireBoolean = (value: unknown, field: string): boolean => {
	if (typeof value !== 'boolean') {
		throw new KernelError('service/invalid-request', `chatModify ${field} must be a boolean when present`, {})
	}

	return value
}

/** HB-795 addendum 114 (fix1557): bound for one purge-hook await (ms) — the attach paths' bound, so a hanging host hook refuses structured instead of wedging clearChat. */
export const CHAT_PURGE_HOOK_TIMEOUT_MS = 5_000

/** One favorites patch carries at most this many chat entries. */
const MAX_FAVORITES_PER_PATCH = 256

/** Total favorites bound per call (HB-982 addendum 66): sixteen patches at most, so one call's wire work stays bounded however the per-patch batching slices it. */
const MAX_FAVORITES_TOTAL = MAX_FAVORITES_PER_PATCH * 16

/** Longest relative mute muteChatFor accepts (366 days, a local bound on caller arithmetic). */
const MAX_MUTE_DURATION_SECONDS = 31_622_400

/**
 * HB-897 addendum 7: a mute end is an epoch-seconds stamp,
 * and the emit carries it as muteEnd — a safe integer past
 * the representable Date range (8,640,000,000,000 seconds)
 * departed on the wire and surfaced as a mute end no host
 * Date can hold. The stamp takes the tree's epoch ceiling.
 */
const MAX_MUTE_END_SECONDS = 8_640_000_000_000

/**
 * HB-1004 add. 49: snapshot the theme input field by field, each
 * read exactly once, before validation — the validated content
 * used to alias the caller's object, so mutating the input after
 * the build rewrote the content (a valid theme could turn invalid,
 * or silently change, between build and send). Byte fields are
 * copied. A malformed shape passes through untouched so the shared
 * builder still raises its own structured error for it.
 */
/**
 * HB-729 addendum 15: an unrecognised theme key (a
 * typo'd 'colourSchemeId') was dropped by the snapshot
 * below while the recognised fields built and the call
 * resolved as a success — the addendum 11/13 typo class
 * on the theme surface. Refuse keys outside the recorded
 * theme/wallpaper sets up front, before any build.
 */
const CHAT_THEME_KEYS: ReadonlySet<string> = new Set(['settingTimestampMs', 'clearTheme', 'colorSchemeId', 'wallpaper'])
const CHAT_THEME_WALLPAPER_KEYS: ReadonlySet<string> = new Set([
	'kind',
	'isDoodleEnabled',
	'backgroundLightArgb',
	'backgroundDarkArgb',
	'doodleLightArgb',
	'doodleDarkArgb',
	'stockImageId',
	'animatedWallpaperId',
	'dimLevel',
	'directPath',
	'mediaKey',
	'fileEncSha256',
	'fileSha256'
])

const CHATS_HOOK_KEYS: ReadonlySet<string> = new Set(['purgeChatSecrets'])

const rejectUnknownThemeKeys = (record: Record<string, unknown>, known: ReadonlySet<string>, what: string): void => {
	let keys: string[]
	try {
		keys = Object.keys(record)
	} catch {
		throw new KernelError('service/invalid-request', `${what} could not be read`, {})
	}

	for (const key of keys) {
		if (!known.has(key)) {
			throw new KernelError('service/invalid-request', `${what} received an unrecognised key: ${sliceWellFormed(key, 512)}`, { key: sliceWellFormed(key, 512) })
		}
	}
}

const copyChatThemeInput = (input: ChatThemeInput): ChatThemeInput => {
	if (typeof input !== 'object' || input === null) {
		return input
	}

	const record = input as Record<string, unknown>
	rejectUnknownThemeKeys(record, CHAT_THEME_KEYS, 'chat theme input')
	// HB-1004 addendum 123: a throwing theme getter is the
	// structured invalid-request verdict, never a raw escape.
	let settingTimestampMs: unknown
	let clearTheme: unknown
	let colorSchemeId: unknown
	let wallpaperRaw: unknown
	try {
		settingTimestampMs = record['settingTimestampMs']
		clearTheme = record['clearTheme']
		colorSchemeId = record['colorSchemeId']
		wallpaperRaw = record['wallpaper']
	} catch {
		throw new KernelError('service/invalid-request', 'chat theme input could not be read', {})
	}
	const snapshot: Record<string, unknown> = {}
	if (settingTimestampMs !== undefined) {
		snapshot['settingTimestampMs'] = settingTimestampMs
	}

	if (clearTheme !== undefined) {
		snapshot['clearTheme'] = clearTheme
	}

	if (colorSchemeId !== undefined) {
		snapshot['colorSchemeId'] = colorSchemeId
	}

	if (wallpaperRaw !== undefined) {
		snapshot['wallpaper'] = isRecordValue(wallpaperRaw) ? copyChatThemeWallpaper(wallpaperRaw) : wallpaperRaw
	}

	return snapshot as ChatThemeInput
}

const copyChatThemeWallpaper = (record: Record<string, unknown>): ChatThemeWallpaperInput => {
	rejectUnknownThemeKeys(record, CHAT_THEME_WALLPAPER_KEYS, 'chat theme wallpaper')
	const snapshot: Record<string, unknown> = {}
	for (const field of [
		'kind',
		'isDoodleEnabled',
		'backgroundLightArgb',
		'backgroundDarkArgb',
		'doodleLightArgb',
		'doodleDarkArgb',
		'stockImageId',
		'animatedWallpaperId',
		'dimLevel',
		'directPath'
	]) {
		// HB-1004 addendum 123: same guarded read per wallpaper field.
		let value: unknown
		try {
			value = record[field]
		} catch {
			throw new KernelError('service/invalid-request', 'chat theme wallpaper could not be read', {})
		}

		if (value !== undefined) {
			snapshot[field] = value
		}
	}

	for (const field of ['mediaKey', 'fileEncSha256', 'fileSha256']) {
		let value: unknown
		try {
			value = record[field]
		} catch {
			throw new KernelError('service/invalid-request', 'chat theme wallpaper could not be read', {})
		}
		if (value !== undefined) {
			// fix2282 (HB-982 addendum 260): key/hash bytes
			// carrying a definitive refusal field beside
			// their lawful bytes were not issued — they take
			// the builder's invalid-bytes verdict here,
			// before the snapshot copies them.
			if (hasDefinitiveRefusalField(value)) {
				throw new KernelError('content/invalid-bytes', `chat theme wallpaper ${field} carried a definitive refusal field`, {})
			}

			// HB-1004 addendum 151: new Uint8Array(value) on
			// a Proxy-wrapped view threw a raw TypeError out
			// of the snapshot, outside the per-field guard.
			// The intrinsic copy measures the view itself
			// (an unmeasurable view copies as empty, which
			// the shared builder then refuses structurally).
			// fix2148 (HB-982 addendum 253): the builder
			// judges each of these fields exact-32, but the
			// snapshot copied a field of any size whole
			// first — three host-sized fields were retained
			// before the refusal. A field past the cap
			// passes through uncopied, so the builder's
			// exact-32 verdict speaks exactly as before
			// without the pre-snapshot materialisation.
			snapshot[field] = isByteArray(value) && intrinsicByteLength(value) <= 32 ? copyIntrinsicBytes(value) : value
		}
	}

	return snapshot as unknown as ChatThemeWallpaperInput
}

export class ChatsService implements DomainService {
	readonly name = 'chats'
	private readonly patcher: AppStatePatcher
	/**
	 * HB-1004 addendum 384 (fix1634): the patcher applyPatch
	 * slot, snapshotted and bound at construction — the slot
	 * was judged once and then read live per patch, so a
	 * flipping getter handed every app-state spec to a
	 * function that was never judged.
	 */
	private readonly applyPatchBound: AppStatePatcher['applyPatch']
	/**
	 * HB-1004 addendum 200: the bus emit slot, snapshotted
	 * and bound at construction (the addendum 187 shape) —
	 * every emit site read `this.bus?.emit` live, so an
	 * emit getter turning hostile after construction threw
	 * raw after the patch had already landed.
	 */
	private readonly busEmit: TypedBus<ServiceEventMap>['emit'] | undefined
	/** HB-795 addendum 93: the pinned chat-secret purge hook, snapshotted like the emit slot. */
	private readonly purgeChatSecretsHook: ((chatId: string) => Promise<void>) | undefined
	/**
	 * HB-631 addendum 4: the disposed latch. dispose() was a
	 * no-op — patches still departed and emits still published
	 * from a disposed service, and the patcher this service
	 * owns was never disposed, so its queued patches sent
	 * after teardown. Only an owned patcher is disposed here;
	 * a host-injected patcher stays the host's lifecycle.
	 */
	private disposedFlag = false
	/**
	 * HB-631 addendum 14: the lifecycle epoch. The latch
	 * alone cannot tell a call that began before a
	 * dispose -> start cycle from one that began after
	 * it — the latch is clear again in the new lifecycle,
	 * so a pre-dispose call still in flight published its
	 * emit (and its remaining keys' patches) into the
	 * new lifecycle, regressing the host store to
	 * pre-dispose values. Mutators pin the epoch at
	 * their head; dispose and a revive start move it.
	 */
	private lifecycleEpoch = 0
	private readonly ownsPatcher: boolean
	// HB-631 addendum 35 (fix1689): dispose waiters for
	// in-flight applies — each apply registers one and
	// removes it as its race settles; dispose() fires
	// and clears the set so a parked apply settles with
	// the disposed verdict instead of outliving the
	// service until the patcher query answers (the
	// presence sendDisposeWaiters shape).
	private readonly applyDisposeWaiters = new Set<() => void>()

	private assertLive(): void {
		if (this.disposedFlag) {
			throw new KernelError('service/disposed', 'the chats service was disposed', {})
		}
	}

	private epochCurrent(epochAtSend: number): boolean {
		return this.lifecycleEpoch === epochAtSend
	}

	/** Refuse a patch that would depart from a dead lifecycle epoch. */
	private assertEpoch(epochAtSend: number): void {
		if (!this.epochCurrent(epochAtSend)) {
			throw new KernelError('service/disposed', 'the chats service was disposed', {})
		}
	}

	constructor(
		port: SessionPort,
		private readonly bus?: TypedBus<ServiceEventMap>,
		patcher?: AppStatePatcher,
		// HB-795 addendum 93: the chat-clear secret purge
		// hook — clearing or deleting a chat must purge its
		// retained message secrets, or the records outlive
		// the chat on disk. Optional: a host without secret
		// retention wires nothing.
		hooks?: { purgeChatSecrets?: (chatId: string) => Promise<void> }
	) {
		// HB-975 addendum 25: the constructor validated nothing —
		// an array port/bus/patcher constructed cleanly and the
		// first patch applied, then the emit died raw.
		// HB-1004 addendum 216: the record probe is guarded — a
		// revoked proxy takes this same refusal.
		if (!isRecordValue(port)) {
			throw new KernelError('service/invalid-request', 'ChatsService requires a session port', {})
		}

		// fix2278 (HB-975 addendum 99): constructor material
		// carrying a definitive refusal field beside its
		// lawful slots was never issued — the port, bus,
		// patcher and each bound slot take the same refusal
		// as an error-only record, before any binding.
		if (hasDefinitiveRefusalField(port)) {
			throw new KernelError('service/invalid-request', 'ChatsService port carried a definitive refusal field', {})
		}

		// HB-1004 addendum 158: the slot reads are pinned
		// under a guard — a throwing emit/applyPatch
		// getter used to escape construction raw.
		if (bus !== undefined) {
			if (!isRecordValue(bus)) {
				throw new KernelError('service/invalid-request', 'ChatsService bus must be an event bus with an emit() method', {})
			}

			let emitSlot: unknown
			try {
				emitSlot = (bus as { emit?: unknown }).emit
			} catch {
				throw new KernelError('service/invalid-request', 'ChatsService bus.emit could not be read', {})
			}

			if (typeof emitSlot !== 'function' || !isLiveCallable(emitSlot)) {
				throw new KernelError('service/invalid-request', 'ChatsService bus must be an event bus with an emit() method', {})
			}

			// fix2278: the bus and its emit slot, as the port.
			if (hasDefinitiveRefusalField(bus) || hasDefinitiveRefusalField(emitSlot)) {
				throw new KernelError('service/invalid-request', 'ChatsService bus carried a definitive refusal field', {})
			}

			// HB-775 addendum 33 (fix1971): a bind that throws
			// escaped construction raw; it takes the structured
			// refusal the sibling services already give.
			try {
				this.busEmit = (emitSlot as TypedBus<ServiceEventMap>['emit']).bind(bus)
			} catch {
				throw new KernelError('service/invalid-request', 'ChatsService bus.emit could not be bound', {})
			}
		}

		let judgedApplyPatch: AppStatePatcher['applyPatch'] | undefined
		if (patcher !== undefined) {
			if (!isRecordValue(patcher)) {
				throw new KernelError('service/invalid-request', 'ChatsService patcher must be an app-state patcher with an applyPatch() method', {})
			}

			let applyPatchSlot: unknown
			try {
				applyPatchSlot = (patcher as { applyPatch?: unknown }).applyPatch
			} catch {
				throw new KernelError('service/invalid-request', 'ChatsService patcher.applyPatch could not be read', {})
			}

			if (typeof applyPatchSlot !== 'function' || !isLiveCallable(applyPatchSlot)) {
				throw new KernelError('service/invalid-request', 'ChatsService patcher must be an app-state patcher with an applyPatch() method', {})
			}

			// fix2278: the patcher and its applyPatch slot.
			if (hasDefinitiveRefusalField(patcher) || hasDefinitiveRefusalField(applyPatchSlot)) {
				throw new KernelError('service/invalid-request', 'ChatsService patcher carried a definitive refusal field', {})
			}

			try {
				judgedApplyPatch = (applyPatchSlot as AppStatePatcher['applyPatch']).bind(patcher)
			} catch {
				throw new KernelError('service/invalid-request', 'ChatsService patcher.applyPatch could not be bound', {})
			}
		}

		if (hooks !== undefined) {
			if (!isRecordValue(hooks)) {
				throw new KernelError('service/invalid-request', 'ChatsService hooks must be an object', {})
			}

			// HB-729 addendum 56 (fix1761): a typo'd hook key
			// ('purgeChatSecret') constructed cleanly and the
			// purge silently never ran, leaving a cleared
			// chat's secrets on disk. Unknown hook keys refuse,
			// like the sibling closed-key surfaces.
			rejectUnknownThemeKeys(hooks as Record<string, unknown>, CHATS_HOOK_KEYS, 'ChatsService hooks')

			let purgeSlot: unknown
			try {
				purgeSlot = (hooks as { purgeChatSecrets?: unknown }).purgeChatSecrets
			} catch {
				throw new KernelError('service/invalid-request', 'ChatsService hooks.purgeChatSecrets could not be read', {})
			}

			if (purgeSlot !== undefined) {
				if (typeof purgeSlot !== 'function' || !isLiveCallable(purgeSlot)) {
					throw new KernelError('service/invalid-request', 'ChatsService hooks.purgeChatSecrets must be a function', {})
				}

				// fix2278: the purge hook slot itself.
				if (hasDefinitiveRefusalField(purgeSlot)) {
					throw new KernelError('service/invalid-request', 'ChatsService hooks.purgeChatSecrets carried a definitive refusal field', {})
				}
				// HB-775 addendum 34 (fix1972): a bind that throws
				// escaped construction raw, like the applyPatch
				// bind above it takes the structured refusal.
				try {
					this.purgeChatSecretsHook = (purgeSlot as (chatId: string) => Promise<void>).bind(hooks)
				} catch {
					throw new KernelError('service/invalid-request', 'ChatsService hooks.purgeChatSecrets could not be bound', {})
				}
			}
		}

		this.ownsPatcher = patcher === undefined
		this.patcher = patcher ?? new AppStatePatcher(port)
		this.applyPatchBound = judgedApplyPatch ?? this.patcher.applyPatch.bind(this.patcher)
	}

	// HB-795 addendum 93: purge the chat's retained message
	// secrets after its clear/delete patch landed. The patch
	// already departed, so a purge failure surfaces as its
	// own structured error — the caller can retry the purge
	// (it is idempotent) instead of believing the secrets
	// are gone.
	// HB-795 addendum 114 (fix1557): the hook await carried
	// no bound — a host hook that never settles hung
	// clearChat forever after its patch had landed, and
	// the caller never learned the clear finished. The
	// await races the same bound the attach paths take;
	// expiry takes the purge-failure verdict below, so
	// the caller can retry the idempotent purge.
	private async purgeChatSecrets(chatId: string): Promise<void> {
		if (this.purgeChatSecretsHook === undefined) {
			return
		}
		const hook = this.purgeChatSecretsHook
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			// fix2526: the answer carrier judges before the
			// race — a definitive Promise is the hook's
			// "not purged" verdict on the same store-failed
			// path a definitive ack record takes below.
			const answer = hook(chatId)
			const adopted = adoptThenable(answer)
			if (isDefinitiveThenableAnswer(answer)) {
				swallowSettlement(adopted)
				throw new KernelError('service/store-failed', 'the chat secrets purge hook answered a definitive refusal record', { chatId })
			}

			const ack: unknown = await Promise.race([
				adopted,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => {
						reject(new KernelError('service/store-failed', 'the chat secrets purge did not settle within its bound', { chatId }))
					}, CHAT_PURGE_HOOK_TIMEOUT_MS)
				})
			])
			// HB-676 addendum 184 (fix1902): a false/null ack
			// is the hook's definitive "not purged" verdict —
			// discarding it resolved the clear over secrets
			// still on disk. It takes the throw path below,
			// so the caller can retry the idempotent purge;
			// a void ack stays lawful. Addendum 207 (fix1993):
			// every other primitive/array ack is that same
			// verdict, not a purge that happened.
			if (isRefusedAck(ack)) {
				throw new KernelError('service/store-failed', 'the chat secrets purge hook refused the purge', { chatId })
			}
		} catch (err) {
			throw new KernelError(
				'service/store-failed',
				`chatModify: purging the retained message secrets of the cleared chat failed: ${safeErrorMessage(err)}`,
				{ chatId }
			)
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer)
			}
		}
	}

	start(): void {
		// HB-631 addendum 14: only a revive moves the epoch —
		// a redundant start on a live service must not kill
		// in-flight calls with a disposed verdict.
		if (!this.disposedFlag) {
			return
		}

		this.disposedFlag = false
		this.lifecycleEpoch += 1
	}

	dispose(): void {
		this.disposedFlag = true
		this.lifecycleEpoch += 1
		// HB-631 addendum 35 (fix1689): an apply parked on
		// the patcher settles now with the disposed
		// verdict — the epoch checks alone only spoke
		// after the query settled, so a query that never
		// settles parked the caller past dispose.
		for (const settle of this.applyDisposeWaiters) {
			settle()
		}

		this.applyDisposeWaiters.clear()
		if (this.ownsPatcher) {
			try {
				this.patcher.dispose()
			} catch {
				// Teardown never surfaces a patcher failure;
				// the latch above already refuses new work.
			}
		}
	}

	private async apply(spec: AppStatePatchSpec, epochAtSend: number): Promise<void> {
		this.assertLive()
		// HB-631 addendum 14: a patch departs only under the
		// epoch its call pinned — the remaining keys of a
		// pre-dispose multi-key call must not depart into
		// the lifecycle that replaced theirs.
		this.assertEpoch(epochAtSend)
		// HB-1004 addendum 200: the patcher is a host
		// injection — a synchronous throw (or a hostile
		// applyPatch slot) escaped raw before adoptThenable
		// ever saw a result. The call itself is wrapped:
		// a structured failure passes through, anything
		// else is the app-state provider verdict.
		let result: Promise<void>
		try {
			result = this.applyPatchBound(spec)
		} catch (error) {
			if (isKernelError(error)) {
				throw error
			}

			throw new KernelError('service/app-state-provider-failed', 'the app-state patcher threw when a patch was applied', {})
		}

		// HB-631 addendum 35 (fix1689): the apply await
		// races dispose — a patcher query that never
		// settles used to park this caller (and every
		// multi-key call behind it) past dispose with no
		// verdict. The patcher's own generation check
		// still refuses the commit when the query lands
		// late; the race only settles the caller, and
		// its handlers consume the late settlement.
		let onDisposed: (() => void) | undefined
		try {
			// fix2525: the answer carrier judges before the
			// race — a definitive Promise is the patcher's
			// "patch not landed" verdict on the same
			// provider-failed path a definitive ack record
			// takes below, before any emit.
			const adopted = adoptThenable(result)
			if (isDefinitiveThenableAnswer(result)) {
				swallowSettlement(adopted)
				throw new KernelError('service/app-state-provider-failed', 'the app-state patcher answered a definitive refusal record', {})
			}

			const ack: unknown = await Promise.race([
				adopted,
				new Promise<never>((_resolve, reject) => {
					onDisposed = () => {
						reject(new KernelError('service/disposed', 'the chats service was disposed', {}))
					}
					this.applyDisposeWaiters.add(onDisposed)
				})
			])
			// HB-676 addendum 185 (fix1903): a false/null ack
			// is the patcher's definitive "patch not landed"
			// verdict — discarding it emitted chats.update
			// and resolved the modification over a patch the
			// server never took. It takes the provider
			// throw path before any emit; a void ack stays
			// lawful. Addendum 208 (fix1994): every other
			// primitive/array ack is that same verdict.
			if (isRefusedAck(ack)) {
				throw new KernelError('service/app-state-provider-failed', 'the app-state patcher refused the patch', {})
			}
		} finally {
			if (onDisposed !== undefined) {
				this.applyDisposeWaiters.delete(onDisposed)
			}
		}
	}

	/**
	 * HB-1004 addendum 209: forward one event through
	 * the bound snapshot, isolated — a host emit that
	 * throws synchronously (or returns a rejecting
	 * thenable) loses this event only; it must never
	 * fail a call whose patch already landed, nor skip
	 * the modifications behind it in the same call (the
	 * group-service shape).
	 */
	private emitEvent<K extends keyof ServiceEventMap>(event: K, payload: ServiceEventMap[K], epochAtSend: number): void {
		// HB-631 addendum 14: an emit publishes only while
		// its call's epoch stands — a patch that landed
		// before a dispose -> start cycle keeps its result
		// for its caller but announces nothing into the
		// new lifecycle.
		if (this.disposedFlag || !this.epochCurrent(epochAtSend) || this.busEmit === undefined) {
			return
		}

		try {
			settleThenable(this.busEmit(event, payload))
		} catch {
			// A throwing host bus loses this event only.
		}
	}

	/** Apply one chat modification: every key present is applied, in the order below. */
	async chatModify(jid: string, mod: ChatModification): Promise<void> {
		this.assertLive()
		// HB-631 addendum 14: pin the lifecycle epoch — every
		// patch and emit below departs only while it stands.
		const epochAtSend = this.lifecycleEpoch
		// HB-858: the chat JID is validated at the head — an empty
		// (or non-string) JID used to flow raw into every patch
		// index, so an empty-id patch was sent and reported as a
		// success. Every derived method (archive/pin/mute/
		// markRead/delete/clear/star) shares this one guard.
		// HB-858 add. 1: whitespace-only is empty too — ' ' used to
		// ride into every patch index and resolve as a success.
		// HB-1018 add. 14: whitespace anywhere in the identifier
		// names no chat either — it departed verbatim.
		if (!isCleanIdentifier(jid)) {
			throw new KernelError('service/invalid-request', 'chatModify requires a non-empty chat JID', {})
		}

		// HB-795 addendum 32: every patch index and emit
		// below carries the canonical spelling — a
		// device-suffixed or leading-zero jid used to
		// index a ghost patch no canonical lookup could
		// match (the favorites path canonicalised already).
		// HB-858 addendum 2: the canonicalisation is also
		// the domain binding — a ghost id refuses here,
		// before any patch is built.
		const chatId = canonicalChatId(jid)

		// The record verdict spelled out (not isRecordValue):
		// the Record<string, unknown> guard widened every
		// field read below to unknown, losing the typed
		// snapshot this method validates against.
		if (!mod || typeof mod !== 'object' || isArrayValue(mod)) {
			throw new KernelError('service/invalid-request', 'chatModify requires a modification object', {})
		}

		// HB-729 addendum 11: an unrecognised key (a typo'd
		// 'archve') used to be ignored while the recognised
		// keys applied and the call resolved as a full
		// success. Refuse unknown keys up front, before any
		// patch is applied.
		let modKeys: string[]
		try {
			modKeys = Object.keys(mod)
		} catch {
			throw new KernelError('service/invalid-request', 'chatModify modification could not be read', {})
		}
		for (const key of modKeys) {
			if (key !== 'archive' && key !== 'pin' && key !== 'mute' && key !== 'markRead' && key !== 'delete' && key !== 'clear' && key !== 'star') {
				throw new KernelError('service/invalid-request', `chatModify received an unrecognised modification key: ${sliceWellFormed(key, 512)}`, { key: sliceWellFormed(key, 512) })
			}
		}

		// A modification object may carry several keys at once; each one
		// is its own app-state patch and its own event, applied in a
		// fixed order. Returning after the first key would silently drop
		// the rest while the call resolves as a full success.

		// HB-880: the VALUE of every present key is validated here, up
		// front, before the first patch is applied or the first event
		// emitted. Each validation used to sit inside its own apply
		// branch, so a multi-key modification applied and announced
		// its early keys and only then refused a later bad key — the
		// caller saw a rejection for a call that had already taken
		// effect in part.
		// HB-1004 add. 16: snapshot every field exactly once.
		// mute and star used to be re-read in their apply branches
		// after validation, so a getter flipping between the reads
		// sent the opposite action (mute validated, unmute sent)
		// or a patch indexed by an empty message id.
		// HB-1004 addendum 123: a throwing mod getter is the
		// structured invalid-request verdict, never a raw escape.
		let archiveRaw: boolean | undefined
		let pinRaw: boolean | undefined
		let muteRaw: number | null | undefined
		let markReadRaw: boolean | undefined
		let deleteRaw: boolean | undefined
		let clearRaw: boolean | undefined
		let starRaw: ChatModification['star']
		try {
			archiveRaw = mod.archive
			pinRaw = mod.pin
			muteRaw = mod.mute
			markReadRaw = mod.markRead
			deleteRaw = mod.delete
			clearRaw = mod.clear
			starRaw = mod.star
		} catch {
			throw new KernelError('service/invalid-request', 'chatModify modification could not be read', {})
		}
		const archive = archiveRaw !== undefined ? requireBoolean(archiveRaw, 'archive') : undefined
		const pin = pinRaw !== undefined ? requireBoolean(pinRaw, 'pin') : undefined
		if (muteRaw !== undefined) {
			// HB-707 (+ add. 1, add. 2) / HB-673: mute is null (unmute)
			// or a positive safe-integer end timestamp. Anything else —
			// 0, NaN, non-finite, fractional, or a wrong-typed truthy
			// value the proto writer would silently coerce — used to
			// encode as mute-ON with no end while the event reported
			// the raw value; refuse it at the boundary instead. An
			// explicit undefined never reaches here (the gate above),
			// so it can no longer masquerade as an unmute.
			const mute = muteRaw
			if (
				mute !== null &&
				(typeof mute !== 'number' || !Number.isSafeInteger(mute) || mute <= 0 || mute > MAX_MUTE_END_SECONDS)
			) {
				throw new KernelError(
					'service/invalid-request',
					'chatModify mute must be null (unmute) or a positive safe-integer end timestamp in seconds within the epoch ceiling',
					{}
				)
			}
		}

		const markRead = markReadRaw !== undefined ? requireBoolean(markReadRaw, 'markRead') : undefined
		const deleteValue = deleteRaw !== undefined ? requireBoolean(deleteRaw, 'delete') : undefined
		const clearValue = clearRaw !== undefined ? requireBoolean(clearRaw, 'clear') : undefined
		// HB-729 addendum 48: delete and clear in one
		// modification contradict each other — the
		// fixed apply order sent the clear patch and
		// its chats.update {cleared:true} after the
		// chats.delete for the same chat, announcing
		// a change on a chat the same call deleted.
		// The combination refuses up front, like the
		// other boundary judgements; delete:false or
		// clear:false beside the other stays legal.
		if (deleteValue === true && clearValue === true) {
			throw new KernelError('service/invalid-request', 'chatModify delete and clear cannot be combined in one modification', {})
		}
		// fix1308: delete+star is the addendum-48 combination
		// one branch later — the star patch ran after the
		// delete and announced an update on a chat the same
		// call deleted. Refuse the combination up front.
		if (deleteValue === true && starRaw !== undefined) {
			throw new KernelError('service/invalid-request', 'chatModify delete and star cannot be combined in one modification', {})
		}
		let star: { messageId: string; starred: boolean; fromMe: boolean; participant?: string } | undefined
		if (starRaw !== undefined) {
			// HB-758 / HB-729 add. 2 / add. 3: the whole star payload is
			// validated at the boundary — a malformed payload used to
			// send a patch whose index carried a null / non-string /
			// empty message id, a missing `starred` silently encoded
			// as an unstar, and a wrong-typed truthy `fromMe` claimed
			// the message was sent by the account owner.
			const rawStar = starRaw
			if (!isRecordValue(rawStar)) {
				throw new KernelError('service/invalid-request', 'chatModify star must be an object with messageId, starred and optional fromMe', {})
			}

			// HB-729 addendum 13: an unrecognised key inside
			// the star payload (a typo'd 'fromme') used to be
			// ignored while the recognised fields patched
			// the fromMe '0' key and the call resolved as a
			// success — the addendum 11/12 typo class one
			// level deeper. Refuse unknown star keys up
			// front, before any patch is applied.
			let starKeys: string[]
			try {
				starKeys = Object.keys(rawStar)
			} catch {
				throw new KernelError('service/invalid-request', 'chatModify star could not be read', {})
			}
			for (const key of starKeys) {
				if (key !== 'messageId' && key !== 'starred' && key !== 'fromMe' && key !== 'participant') {
					throw new KernelError('service/invalid-request', `chatModify star received an unrecognised key: ${sliceWellFormed(key, 512)}`, { key: sliceWellFormed(key, 512) })
				}
			}

			// HB-1004 addendum 123: same guarded read for the star
			// payload fields.
			let messageId: string
			let starredRaw: boolean
			let fromMeRaw: boolean | undefined
			let participantRaw: string | undefined
			try {
				messageId = rawStar.messageId
				starredRaw = rawStar.starred
				fromMeRaw = rawStar.fromMe
				participantRaw = rawStar.participant
			} catch {
				throw new KernelError('service/invalid-request', 'chatModify star could not be read', {})
			}
			reqNonBlankId(messageId, 'chatModify star.messageId must be a non-empty string')

			// HB-1047: the participant slot names the message
			// key's sender. A group star without it would
			// patch the '0' key that does not exist, so it
			// refuses here; a direct, channel or interop chat
			// has no participant in its key, so naming one
			// there refuses instead of patching a ghost key.
			// A broadcast message key does carry its poster,
			// so the participant stays optional there.
			const chatKind = classifyAddress(chatId)
			let participant: string | undefined
			if (participantRaw !== undefined) {
				if (chatKind !== 'group' && chatKind !== 'broadcast') {
					throw new KernelError(
						'service/invalid-request',
						'chatModify star.participant names no sender outside a group or broadcast chat',
						{}
					)
				}

				participant = canonicalStarParticipant(reqNonBlankId(participantRaw, 'chatModify star.participant must be a non-empty string'))
			} else if (chatKind === 'group') {
				throw new KernelError(
					'service/invalid-request',
					'chatModify star on a group chat requires the message participant',
					{}
				)
			}

			star = {
				messageId,
				starred: requireBoolean(starredRaw, 'star.starred'),
				fromMe: fromMeRaw !== undefined ? requireBoolean(fromMeRaw, 'star.fromMe') : false,
				...(participant !== undefined ? { participant } : {})
			}
		}

		let applied = false
		if (archive !== undefined) {
			await this.apply({
				collection: 'regular_low',
				index: ['archive', chatId],
				apiVersion: 3,
				operation: 'SET',
				actionField: SYNC_ACTION_FIELD.archive,
				actionInner: boolAction(archive)
			}, epochAtSend)
			this.emitEvent('chats.update', { chats: [{ id: chatId, archived: archive }] }, epochAtSend)
			applied = true
		}

		if (pin !== undefined) {
			await this.apply({
				collection: 'regular_low',
				index: ['pin_v1', chatId],
				apiVersion: 5,
				operation: 'SET',
				actionField: SYNC_ACTION_FIELD.pin,
				actionInner: boolAction(pin)
			}, epochAtSend)
			this.emitEvent('chats.update', { chats: [{ id: chatId, pinned: pin }] }, epochAtSend)
			applied = true
		}

		if (muteRaw !== undefined) {
			const mute = muteRaw
			const writer = new ProtoWriter().boolField(1, mute !== null)
			if (mute) {
				writer.varintField(2, mute)
			}

			await this.apply({
				collection: 'regular_high',
				index: ['mute', chatId],
				apiVersion: 2,
				operation: 'SET',
				actionField: SYNC_ACTION_FIELD.mute,
				actionInner: writer.finish()
			}, epochAtSend)
			this.emitEvent('chats.update', { chats: [{ id: chatId, muteEnd: mute ?? null }] }, epochAtSend)
			applied = true
		}

		if (markRead !== undefined) {
			await this.apply({
				collection: 'regular_low',
				index: ['markChatAsRead', chatId],
				apiVersion: 3,
				operation: 'SET',
				actionField: SYNC_ACTION_FIELD.markRead,
				actionInner: boolAction(markRead)
			}, epochAtSend)
			this.emitEvent('chats.update', { chats: [{ id: chatId, markRead }] }, epochAtSend)
			applied = true
		}

		// HB-729 addendum 11: delete:false / clear:false are
		// recognised modifications that apply nothing — they
		// used to fall into the 'no recognised modification'
		// refusal below, unlike archive:false.
		if (deleteValue !== undefined) {
			if (deleteValue) {
				await this.apply({
					collection: 'regular_high',
					index: ['deleteChat', chatId, '1'],
					apiVersion: 6,
					operation: 'SET',
					actionField: SYNC_ACTION_FIELD.deleteChat,
					actionInner: new Uint8Array(0)
				}, epochAtSend)
				// The deleteChat patch is the recorded wire path for a chat
				// leaving the list: announce it as a deletion, not an update.
				this.emitEvent('chats.delete', { ids: [chatId] }, epochAtSend)
				// HB-795 addendum 93: a deleted chat's retained
				// message secrets purge with it.
				await this.purgeChatSecrets(chatId)
			}
			applied = true
		}

		if (clearValue !== undefined && !clearValue) {
			applied = true
		}

		if (clearValue) {
			await this.apply({
				collection: 'regular_high',
				index: ['clearChat', chatId, '1', '0'],
				apiVersion: 6,
				operation: 'SET',
				actionField: SYNC_ACTION_FIELD.clearChat,
				actionInner: new Uint8Array(0)
			}, epochAtSend)
			this.emitEvent('chats.update', { chats: [{ id: chatId, cleared: true }] }, epochAtSend)
			// HB-795 addendum 93: a cleared chat's retained
			// message secrets purge with the clear.
			await this.purgeChatSecrets(chatId)
			applied = true
		}

		if (star !== undefined) {
			await this.apply({
				collection: 'regular_low',
				index: ['star', chatId, star.messageId, star.fromMe ? '1' : '0', star.participant ?? '0'],
				apiVersion: 2,
				operation: 'SET',
				actionField: SYNC_ACTION_FIELD.star,
				actionInner: boolAction(star.starred)
			}, epochAtSend)
			// HB-672 addendum 10 (fix1239): the emit carries
			// the star fact that landed — message, direction,
			// authorship — like every sibling branch above,
			// so a bus follower can apply it without refetch.
			this.emitEvent('chats.update', {
				chats: [{
					id: chatId,
					star: {
						messageId: star.messageId,
						starred: star.starred,
						fromMe: star.fromMe,
						...(star.participant !== undefined ? { participant: star.participant } : {})
					}
				}]
			}, epochAtSend)
			applied = true
		}

		if (!applied) {
			throw new KernelError('service/invalid-request', 'chatModify received no recognised modification', {})
		}
	}

	async archiveChat(jid: string, archived: boolean): Promise<void> {
		return this.chatModify(jid, { archive: archived })
	}

	async pinChat(jid: string, pinned: boolean): Promise<void> {
		return this.chatModify(jid, { pin: pinned })
	}

	async muteChat(jid: string, muteEndTimestampSeconds: number | null): Promise<void> {
		return this.chatModify(jid, { mute: muteEndTimestampSeconds })
	}

	/**
	 * Mute for a relative duration instead of an absolute end
	 * timestamp: the host no longer does its own clock arithmetic
	 * (the classic seconds-vs-milliseconds slip produced mutes
	 * ending in 1970 or in the year 56000). The duration is a
	 * positive safe integer of seconds bounded by
	 * MAX_MUTE_DURATION_SECONDS; `nowSeconds` is injectable for
	 * tests and defaults to the current time.
	 */
	async muteChatFor(jid: string, durationSeconds: number, nowSeconds?: number): Promise<void> {
		if (
			typeof durationSeconds !== 'number' ||
			!Number.isSafeInteger(durationSeconds) ||
			durationSeconds <= 0 ||
			durationSeconds > MAX_MUTE_DURATION_SECONDS
		) {
			throw new KernelError(
				'service/invalid-request',
				`muteChatFor durationSeconds must be a positive safe-integer number of seconds of at most ${MAX_MUTE_DURATION_SECONDS}`,
				{}
			)
		}

		const now = nowSeconds === undefined ? Math.floor(Date.now() / 1000) : nowSeconds
		// HB-897 addendum 11: now=0 passed the old
		// non-negative domain and composed a mute ending
		// in 1970 — the very clock slip this method
		// exists to prevent — which chatModify then
		// emitted as a success. The clock domain is
		// [1, MAX_MUTE_END_SECONDS], like every other
		// epoch-second boundary here.
		if (typeof now !== 'number' || !Number.isSafeInteger(now) || now < 1 || now > MAX_MUTE_END_SECONDS) {
			throw new KernelError('service/invalid-request', 'muteChatFor nowSeconds must be a safe integer within the epoch domain when present', {})
		}

		return this.chatModify(jid, { mute: now + durationSeconds })
	}

	async markChatRead(jid: string, read = true): Promise<void> {
		return this.chatModify(jid, { markRead: read })
	}

	async deleteChat(jid: string): Promise<void> {
		return this.chatModify(jid, { delete: true })
	}

	async clearChat(jid: string): Promise<void> {
		return this.chatModify(jid, { clear: true })
	}

	async starMessage(jid: string, messageId: string, starred: boolean, fromMe = false, participant?: string): Promise<void> {
		return this.chatModify(jid, { star: { messageId, starred, fromMe, ...(participant !== undefined ? { participant } : {}) } })
	}

	/**
	 * Favorites: one patch against the 'favorites' index of the
	 * 'regular_low' collection (apiVersion 5). The action is
	 * SyncActionValue field 56, a repeated list of favorite entries
	 * whose field 1 is the chat id; adding uses a SET mutation and
	 * removing a REMOVE mutation.
	 */
	async addToFavorites(jids: string[]): Promise<void> {
		return this.favoritesPatch(jids, 'SET')
	}

	async removeFromFavorites(jids: string[]): Promise<void> {
		return this.favoritesPatch(jids, 'REMOVE')
	}

	private async favoritesPatch(jids: string[], operation: 'SET' | 'REMOVE'): Promise<void> {
		this.assertLive()
		// HB-631 addendum 14: pin the lifecycle epoch — a
		// batch still in flight across a dispose -> start
		// cycle sends no further batches and emits nothing.
		const epochAtSend = this.lifecycleEpoch
		// HB-982 addendum 66: a total cap binds the whole call —
		// the per-patch batching below had no total bound, so a
		// 25.600-entry list departed as 100 patches in one call.
		// An absurd claimed length is refused before any
		// snapshot read, and the snapshot walk enforces the
		// total on unique validated ids under a separate
		// examined budget (a lying iterator cannot outrun the
		// length claim either way).
		// HB-1004 addendum 200: the caller's list is host
		// data — a Proxy length/iterator (or element) getter
		// throwing mid-walk escaped raw. The whole snapshot
		// walk is guarded: a structured refusal passes
		// through, anything else is the invalid-request
		// verdict for an unreadable list.
		const jidList: string[] = []
		try {
			// fix2225 (HB-857 addendum 1): a jids array
			// carrying a definitive refusal field stated
			// the list did not land, yet the patch still
			// departed and the update emitted as success.
			// It takes the same invalid-request verdict an
			// unreadable list takes, before any patch.
			if (hasDefinitiveRefusalField(jids)) {
				throw new KernelError('service/invalid-request', 'favorites chat ids carried a definitive refusal field', {})
			}

			if (isArrayValue(jids) && jids.length > MAX_FAVORITES_TOTAL * 16) {
				throw new KernelError('service/invalid-request', `favorites accepts at most ${MAX_FAVORITES_TOTAL} chat ids per call, got ${jids.length}`, {
					count: jids.length,
					max: MAX_FAVORITES_TOTAL
				})
			}

			// HB-1004 (+ add. 30): snapshot the caller's array once, at
			// the head — batches used to be sliced from the live array
			// after each await, so a mid-flight mutation sent
			// unvalidated ids or dropped validated ones, and an element
			// getter could flip between validation and the patch.
			if (!isArrayValue(jids)) {
				throw new KernelError('service/invalid-request', 'favorites requires at least one chat id', {})
			}

			const seenFavorites = new Set<string>()
			let examinedFavorites = 0
			for (const jid of jids as unknown[]) {
				examinedFavorites++
				if (examinedFavorites > MAX_FAVORITES_TOTAL * 16) {
					throw new KernelError('service/invalid-request', `favorites accepts at most ${MAX_FAVORITES_TOTAL} chat ids per call, got ${examinedFavorites}`, {
						count: examinedFavorites,
						max: MAX_FAVORITES_TOTAL
					})
				}

				// HB-857: every element is validated before any patch is
				// built — an empty-string id used to pass the proto
				// writer's string gate, so an empty-id favorite patch was
				// sent, resolved, and emitted as a chats.update.
				// HB-858 add. 1: same whitespace facet as chatModify.
				// HB-1018 add. 14: whitespace anywhere neither.
				if (!isCleanIdentifier(jid)) {
					throw new KernelError('service/invalid-request', 'favorites chat ids must be non-empty strings', {})
				}

				// HB-795 addendum 29: dedupe, the patch and the
				// emit all carry the canonical spelling.
				// HB-858 addendum 2: the same choke point binds
				// the domain — a ghost favorite id refuses
				// before any patch is built.
				const chatId = canonicalChatId(jid)
				// HB-795 addendum 79: the dedupe key folds
				// the hosted class — one chat listed plain
				// and hosted patched and emitted twice and
				// spent the total cap on the twin. The
				// first stated form patches.
				if (seenFavorites.has(userIdentityKeyOf(chatId))) {
					continue
				}

				if (jidList.length >= MAX_FAVORITES_TOTAL) {
					throw new KernelError('service/invalid-request', `favorites accepts at most ${MAX_FAVORITES_TOTAL} chat ids per call, got ${jidList.length + 1}`, {
						count: jidList.length + 1,
						max: MAX_FAVORITES_TOTAL
					})
				}

				seenFavorites.add(userIdentityKeyOf(chatId))
				jidList.push(chatId)
			}
		} catch (error) {
			if (isKernelError(error)) {
				throw error
			}

			throw new KernelError('service/invalid-request', 'favorites chat ids could not be read', {})
		}

		if (jidList.length === 0) {
			throw new KernelError('service/invalid-request', 'favorites requires at least one chat id', {})
		}

		// HB-795 add. 12: a chat id listed twice was patched
		// and emitted twice. Dedupe first-wins after
		// validation, before batching.
		const uniqueJidList = [...new Set(jidList)]

		// One patch carries at most 256 entries: send a larger set as
		// successive patches and emit one update per batch that actually
		// reached the server, so the event never claims chats the wire
		// never saw. A later batch that fails rejects with the earlier
		// batches already emitted — partial success stays observable.
		for (let offset = 0; offset < uniqueJidList.length; offset += MAX_FAVORITES_PER_PATCH) {
			const batch = uniqueJidList.slice(offset, offset + MAX_FAVORITES_PER_PATCH)
			const writer = new ProtoWriter()
			for (const jid of batch) {
				const favorite = new ProtoWriter().stringField(1, jid).finish()
				writer.bytesField(1, favorite)
			}

			await this.apply({
				collection: 'regular_low',
				index: ['favorites'],
				apiVersion: 5,
				operation,
				actionField: SYNC_ACTION_FIELD.favorites,
				actionInner: writer.finish()
			}, epochAtSend)
			// HB-672 addendum 10 (fix1239): SET and REMOVE
			// emit the direction that landed per chat —
			// favorites has no read API to refetch from.
			this.emitEvent('chats.update', { chats: batch.map((id) => ({ id, favorite: operation === 'SET' })) }, epochAtSend)
		}
	}

	/**
	 * D-1698-B / D-1704-J: build the recorded direct-chat theme
	 * content (a protocol message of type CHAT_THEME_SETTING carrying
	 * the theme setting) for a host to send through the messages
	 * service. The input is validated by running it through the one
	 * shared content builder, so a malformed theme fails here with
	 * the builder's structured error, not at send time.
	 */
	buildDirectChatThemeContent(input: ChatThemeInput): ContentInput {
		// HB-975 addendum 30: an array is not a theme record —
		// the snapshot copy used to launder it into an object the
		// builder accepted.
		if (isArrayValue(input)) {
			throw new KernelError('service/invalid-request', 'buildDirectChatThemeContent requires a theme object', {})
		}

		// HB-1004 add. 49: validate and return the snapshot, never
		// the caller's live object (see copyChatThemeInput).
		const content: ContentInput = { chatTheme: copyChatThemeInput(input) }
		buildMessageProto(content)
		return content
	}

	// ---- direct-chat theme (unsupported: see the file header) ---------------

	async setDirectChatWallpaper(jid: string, imageBytes?: Uint8Array): Promise<never> {
		void jid
		void imageBytes
		throw unsupportedError('chats', 'setDirectChatWallpaper', 'direct-chat theme wire shape unverified')
	}

	async resetDirectChatWallpaper(jid: string): Promise<never> {
		void jid
		throw unsupportedError('chats', 'resetDirectChatWallpaper', 'direct-chat theme wire shape unverified')
	}

	async setDirectChatColorScheme(jid: string, scheme: string): Promise<never> {
		void jid
		void scheme
		throw unsupportedError('chats', 'setDirectChatColorScheme', 'direct-chat theme wire shape unverified')
	}

	/** Exposed for tests and hosts that need the encoded index bytes. */
	static encodeIndex(index: string[]): Uint8Array {
		// HB-1004 addendum 257: the index was stringified
		// verbatim — a non-array (42, null) encoded as a
		// fabricated index, a non-string element rode into
		// the bytes, and a circular/toJSON-throwing/revoked
		// value escaped raw. The index is an array of strings
		// or it is refused; the snapshot walk and the
		// stringify both run guarded.
		if (!isArrayValue(index)) {
			throw new KernelError('service/invalid-request', 'encodeIndex requires an array of strings', {})
		}

		// fix2284 (HB-1004 addendum 399): an index array
		// carrying a definitive refusal field beside lawful
		// entries states the index was not issued — it
		// encodes nothing.
		if (hasDefinitiveRefusalField(index)) {
			throw new KernelError('service/invalid-request', 'encodeIndex index carried a definitive refusal field', {})
		}

		const snapshot: string[] = []
		try {
			let examined = 0
			let totalChars = 0
			for (const entry of index as unknown[]) {
				examined += 1
				if (examined > 8192) {
					throw new KernelError('service/invalid-request', 'encodeIndex accepts at most 8192 index entries', { count: examined })
				}

				if (typeof entry !== 'string') {
					throw new KernelError('service/invalid-request', 'encodeIndex entries must be strings', { index: examined - 1 })
				}

				// fix2079 (HB-982 addendum 242): the count cap
				// alone bounded nothing — one 1.000.000-char
				// entry encoded whole and 8192 entries of
				// 10.000 chars produced an 82 MB index in one
				// call. Each entry caps at the identifier
				// ceiling the app-state index segments take
				// elsewhere (1024) and the summed entry
				// length caps before the stringify.
				if (entry.length > 1024) {
					throw new KernelError('service/invalid-request', 'encodeIndex entries must be at most 1024 characters', { index: examined - 1 })
				}

				totalChars += entry.length
				if (totalChars > 1024 * 1024) {
					throw new KernelError('service/invalid-request', 'encodeIndex index exceeds the total entry length bound', {})
				}

				snapshot.push(entry)
			}
		} catch (error) {
			if (isKernelError(error)) {
				throw error
			}

			throw new KernelError('service/invalid-request', 'encodeIndex index could not be read (an accessor threw)', {})
		}

		let encoded: string
		try {
			encoded = JSON.stringify(snapshot)
		} catch {
			throw new KernelError('service/invalid-request', 'encodeIndex index is not JSON-serialisable', {})
		}

		return textEncoder.encode(encoded)
	}
}

// ---- trusted-contact token manager (HB-1069, tc-token slice) --------------------------------
//
// The recorded privacy-token behaviour: a <tctoken t="...">
// node carrying the token bytes attaches to 1:1 sends; tokens
// are issued through the privacy iq (<tokens><token jid t
// type="trusted_contact"/></tokens> in a set iq to the server
// in the 'privacy' namespace) and stored per storage JID in
// the 'tctoken' namespace with a '__index' sentinel listing
// the storage JIDs. The rolling window is four 604800-second
// buckets; a token older than the window is expired, and a
// new token is issued when the sender timestamp is absent or
// from an older bucket. Reads never throw (the host contract):
// an unreadable or expired entry answers undefined and clears
// the token while preserving the sender timestamp.

/** HB-1069: the tc-token storage namespace (the donor keys namespace). */
export const TC_TOKEN_NAMESPACE = 'tctoken'
/** HB-1069: the index sentinel key inside the tc-token namespace. */
export const TC_TOKEN_INDEX_KEY = '__index'
/** HB-1069: one rolling bucket, in seconds (604800 = 7 days; the window keeps four). */
export const TC_TOKEN_BUCKET_SECONDS = 604_800
/** HB-1069 addendum 1: clock-skew allowance on a token timestamp — one bucket of drift is tolerated; further into the future a timestamp can never age out. */
export const TC_TOKEN_MAX_FUTURE_SKEW_SECONDS = TC_TOKEN_BUCKET_SECONDS
/** HB-1069 addendum 2: distinct peers with tc-token work in flight (locks and issuances). */
export const MAX_TC_TOKEN_IN_FLIGHT_PEERS = 256
/** HB-1069 addendum 9 (fix1347): operations queued behind one peer's tc-token lock, the running head included. */
export const MAX_TC_TOKEN_PEER_QUEUE_DEPTH = 32
/** HB-1069: longest token bytes stored or attached. */
export const MAX_TC_TOKEN_BYTES = 8192
/** HB-1069: token nodes one issuance result examines. */
export const MAX_TC_TOKEN_NODES_EXAMINED = 256
/** HB-1069: storage JIDs the index sentinel remembers (oldest dropped). */
export const MAX_TC_TOKEN_INDEX_ENTRIES = 4096

/** The string key/value store the tc-token entries ride (the auth-state store shape). */
export interface TcTokenStorePort {
	get(key: string): Promise<string | undefined>
	set(key: string, value: string): Promise<void>
}

/** One stored trusted-contact token. */
export interface TcTokenEntry {
	token: Uint8Array
	/** Token timestamp (epoch seconds) the issuance stamped. */
	timestamp: number
	/** Sender timestamp (epoch seconds) of the last issuance, when known. */
	senderTimestamp?: number
}

export interface TcTokenManagerDeps {
	store: TcTokenStorePort
	/** Session query for the issuance iq; without it issuance is a structured refusal. */
	query?: (node: BinaryNode) => Promise<BinaryNode>
	/** Clock override (ms); a throwing, non-finite or out-of-domain reading falls back to the wall clock. */
	now?: () => number
	/**
	 * Storage-JID resolver (the LID resolution the donor keys
	 * storage by). A failure or an unusable answer falls back
	 * to the canonical JID itself.
	 */
	resolveStorageJid?: (jid: string) => Promise<string | undefined> | string | undefined
	/**
	 * Issuance-JID resolver: with issueToLid false the LID
	 * resolves to its PN, with true the PN resolves to its
	 * LID. A failure falls back to the canonical JID.
	 */
	resolveIssuanceJid?: (jid: string, issueToLid: boolean) => Promise<string | undefined> | string | undefined
	/** Issue tokens to the LID form instead of the PN form (default false). */
	issueToLid?: boolean
	/** Bound for one store call (ms); a store that never settles refuses structured instead of wedging the lock chains (fix1309). */
	storeTimeoutMs?: number
	/** Bound for one resolver call (ms); a resolver that never settles falls back to the JID itself instead of hanging the read/issuance path (HB-1069 addendum 17, fix1548). */
	resolverTimeoutMs?: number
	/** Bound for one issuance query call (ms); a query that never settles refuses structured instead of parking the single-flight entry forever (HB-1069 addendum 20, fix1688). */
	queryTimeoutMs?: number
}

const TC_TOKEN_BOT_PHONE = /^1313555\d{4}$|^131655500\d{2}$/
const TC_TOKEN_CANONICAL_USERPART = /^(?:0|[1-9][0-9]{0,31})$/

/** The canonical user address a value names (device-stripped), or undefined. */
const canonicalTcUserAddressOf = (value: unknown): string | undefined => {
	if (!isCleanIdentifier(value)) {
		return undefined
	}

	const kind = classifyAddress(value)
	if (kind !== 'user-pn' && kind !== 'user-lid') {
		return undefined
	}

	const parsed = parseJid(value)
	if (parsed === undefined || !TC_TOKEN_CANONICAL_USERPART.test(parsed.user)) {
		return undefined
	}

	// HB-1069 addendum 10 (fix1371): the hosted and plain
	// spellings are one address class, but keeping the
	// server verbatim split them into two storage and
	// binding identities — an issuance answer naming the
	// peer in hosted form was discarded as another peer,
	// and a token stored under the hosted form was
	// unreadable from the plain form. The canonical
	// address folds hosted into its plain class, so
	// storage, binding and reads all name one peer.
	const server = parsed.server === 'hosted' ? 's.whatsapp.net' : parsed.server === 'hosted.lid' ? 'lid' : parsed.server
	return `${parsed.user}@${server}`
}

/**
 * HB-1069: the regular-user gate — PN/LID/hosted user domains
 * only, never the PSA ('0'), the recorded bot phone ranges, or
 * a bot-domain address.
 */
export const isTcTokenRegularUser = (value: unknown): boolean => {
	const address = canonicalTcUserAddressOf(value)
	if (address === undefined) {
		return false
	}

	const parsed = parseJid(address)
	if (parsed === undefined || parsed.user === '0') {
		return false
	}

	return !TC_TOKEN_BOT_PHONE.test(parsed.user)
}

const tcTokenBucketOf = (epochSeconds: number): number => Math.floor(epochSeconds / TC_TOKEN_BUCKET_SECONDS)

const strictTcTimestamp = (value: unknown, nowSeconds: number): number | undefined => {
	let candidate: number | undefined
	if (typeof value === 'number') {
		candidate = Number.isSafeInteger(value) && value > 0 && value <= 4_102_444_800 ? value : undefined
	} else if (typeof value === 'string' && /^[0-9]{1,12}$/.test(value)) {
		const parsed = Number(value)
		candidate = Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 4_102_444_800 ? parsed : undefined
	}

	// HB-1069 addendum 1: a timestamp beyond the skew
	// allowance is refused like a malformed one — the
	// bucket-age comparison alone can never expire it, so
	// a far-future token attached forever and suppressed
	// issuance forever.
	if (candidate === undefined || candidate > nowSeconds + TC_TOKEN_MAX_FUTURE_SKEW_SECONDS) {
		return undefined
	}

	return candidate
}

/**
 * HB-1069 addendum 5: the attach-side domain for a token
 * timestamp — the same judgement the load guard makes.
 * The attach validators (presence, contacts, messages)
 * accepted any timestamp under the 2100 ceiling, so a
 * far-future or long-expired token a custom port answered
 * attached forever, although the load guard would never
 * read it back. A timestamp attaches only while the
 * strict domain holds and the rolling bucket window has
 * not expired it.
 */
export const isTcTokenTimestampLive = (timestamp: number, nowSeconds: number): boolean => {
	if (!Number.isSafeInteger(nowSeconds) || nowSeconds <= 0) {
		return false
	}

	if (strictTcTimestamp(timestamp, nowSeconds) === undefined) {
		return false
	}

	return timestamp >= (tcTokenBucketOf(nowSeconds) - 3) * TC_TOKEN_BUCKET_SECONDS
}

interface StoredTcTokenEntry {
	token?: string
	timestamp?: number
	senderTimestamp?: number
	// HB-1069 addendum 12 (fix1465): when the last
	// completed issuance query ran, kept separate from
	// senderTimestamp so a tokenless answer can suppress
	// re-querying for its bucket without pretending a
	// token was issued then.
	issuanceAttemptTimestamp?: number
}

const encodeTcTokenEntry = (entry: StoredTcTokenEntry): string => JSON.stringify(entry)

const decodeTcTokenEntry = (raw: string | undefined, nowSeconds: number): StoredTcTokenEntry | undefined => {
	if (raw === undefined || raw.length === 0 || raw.length > 65_536) {
		return undefined
	}

	// HB-1015 addendum 42: duplicate-key text is foreign
	// or corrupt by construction (the writer stringifies
	// each key once) — a last-wins parse read the second
	// token and let an expired-then-live timestamp pair
	// resurrect an expired token. Unreadable, like every
	// other malformed entry here; never throws.
	if (storedJsonHasDuplicateKeys(raw)) {
		return undefined
	}

	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch {
		return undefined
	}

	if (!isRecordValue(parsed)) {
		return undefined
	}

	// fix2181 (HB-1069 addendum 27): a stored entry
	// carrying a definitive refusal field stated its
	// token was never issued, yet the token beside it
	// read live and attached. The entry is unreadable,
	// like every other malformed entry here.
	if (hasDefinitiveRefusalField(parsed)) {
		return undefined
	}

	const entry: StoredTcTokenEntry = {}
	const token = parsed['token']
	// HB-1069 addendum 24 (fix1789): a token that is not
	// decodable base64 within the byte cap reads as absent,
	// like every other malformed field here — kept verbatim,
	// a corrupt youngest entry won the cross-form merge,
	// failed to decode at read, and the clear path blanked
	// the valid older entry on the other form.
	if (typeof token === 'string' && token.length > 0 && base64ToBytes(token) !== undefined) {
		entry.token = token
	}

	const timestamp = strictTcTimestamp(parsed['timestamp'], nowSeconds)
	if (timestamp !== undefined) {
		entry.timestamp = timestamp
	}

	const senderTimestamp = strictTcTimestamp(parsed['senderTimestamp'], nowSeconds)
	if (senderTimestamp !== undefined) {
		entry.senderTimestamp = senderTimestamp
	}

	const issuanceAttemptTimestamp = strictTcTimestamp(parsed['issuanceAttemptTimestamp'], nowSeconds)
	if (issuanceAttemptTimestamp !== undefined) {
		entry.issuanceAttemptTimestamp = issuanceAttemptTimestamp
	}

	return entry
}

const base64ToBytes = (value: string): Uint8Array | undefined => {
	// fix2149 (HB-982 addendum 254): the byte branch caps
	// before copying, but the string branch decoded a
	// base64 string of any size whole (~3/4 of it
	// allocated) before the byte cap judged it. The
	// encoded length caps first — the longest encoding
	// of a cap-sized token — with the same undefined
	// verdict an over-cap decode took.
	if (value.length > Math.ceil(MAX_TC_TOKEN_BYTES / 3) * 4) {
		return undefined
	}

	try {
		const binary = atob(value)
		if (binary.length === 0 || binary.length > MAX_TC_TOKEN_BYTES) {
			return undefined
		}

		const bytes = new Uint8Array(binary.length)
		for (let index = 0; index < binary.length; index += 1) {
			bytes[index] = binary.charCodeAt(index)
		}

		return bytes
	} catch {
		return undefined
	}
}

const bytesToBase64 = (bytes: Uint8Array): string => {
	let binary = ''
	for (const byte of bytes) {
		binary += String.fromCharCode(byte)
	}

	return btoa(binary)
}

/**
 * HB-1069 addendum 21 (fix1735): one lock chain per peer
 * equivalence class — every linked form of the peer maps
 * to the same chain object, whose tail, form union and
 * queue depth are the class's single serialisation point.
 * mergedInto forwards a superseded chain's depth
 * accounting to the chain that absorbed it.
 */
interface TcTokenPeerLockChain {
	tail: Promise<void>
	forms: Set<string>
	depth: number
	mergedInto: TcTokenPeerLockChain | undefined
}

/**
 * HB-1069: the trusted-contact token manager — issuance and
 * read over the 'tctoken' namespace. The send-path attachment
 * itself lives with the message/presence senders, which call
 * buildTcTokenNode; this manager owns the token lifecycle.
 */
export class TcTokenManager {
	private readonly storeGet: TcTokenStorePort['get']
	private readonly storeSet: TcTokenStorePort['set']
	private readonly query: TcTokenManagerDeps['query']
	private readonly nowFn: () => number
	private readonly resolveStorageJid: TcTokenManagerDeps['resolveStorageJid']
	private readonly resolveIssuanceJid: TcTokenManagerDeps['resolveIssuanceJid']
	private readonly issueToLid: boolean
	private readonly storeTimeoutMs: number
	private readonly resolverTimeoutMs: number
	private readonly queryTimeoutMs: number
	private readonly inFlight = new Map<string, Promise<boolean>>()
	// HB-1069 addendum 19 (fix1686): store writes land in
	// enqueue order per storage key. The fix1309 bound
	// freed the peer/index chains at the caller's verdict
	// while the abandoned set was still in flight, and
	// that set carried a read-modify-write snapshot — it
	// landed after a newer write and overwrote it (a
	// regressed token, an index missing the peer a later
	// update had added). Each key's chain carries its
	// writes to settlement in order; the caller's verdict
	// still races storeTimeoutMs, and a write-path read
	// waits (bounded) for the key's chain before judging
	// the stored value, so no snapshot is computed from
	// a value a pending write is about to replace.
	private readonly storeWriteChains = new Map<string, Promise<void>>()
	// HB-1069 addendum 19 (fix1686): the index key takes
	// the repair shape instead of the chain — the
	// fix1309 doctrine frees other peers from a hung
	// index write, so a later update proceeds from the
	// landed index and the hung write, if it ever
	// lands, is stale by generation: its settlement
	// replays the intents newer than it (re-read,
	// re-apply) until the index names every peer whose
	// update landed.
	private indexWriteGeneration = 0
	// HB-1069 addendum 22 (fix1746): an intent carries
	// whether a repair already replayed it (repair-born
	// intents are born replayed) — an unmarked repair
	// intent replayed itself on every late settlement,
	// chaining index writes without any new external write.
	private readonly indexWriteIntents: { generation: number; storageJid: string; removeForms: readonly string[]; replayed: boolean }[] = []
	// HB-1069 addendum 2: the read-modify-write cycles
	// (entry store, expiry clear, index update) serialize
	// per peer and on one index chain — concurrent stores
	// used to lose index entries and let an older token
	// overwrite a newer one.
	private readonly peerLocks = new Map<string, TcTokenPeerLockChain>()
	// fix1347 (HB-1069 addendum 9): depth of each peer's
	// lock chain, the running head included. The peer-count
	// cap alone left one peer's chain unbounded — a store
	// operation that never settles parked every later
	// same-peer call as a retained promise node with no
	// structured refusal. HB-1069 addendum 21 (fix1735):
	// the depth rides the chain object itself — keyed by
	// form, it split one peer's queue across form keys.
	private indexLock: Promise<void> = Promise.resolve()

	// HB-1069 addendum 14 (fix1481): the peer lock keys on
	// the peer's whole linked form set, not one resolver
	// answer. A link learned mid-concurrency flipped the
	// storage JID PN->LID, so a second call for the same
	// peer missed the first call's lock (and its in-flight
	// issuance) and ran beside it. The chain registers
	// under every form, so a later call naming any one
	// form serialises behind it.
	// HB-1069 addendum 21 (fix1735): registration kept
	// only the caller's forms, so with asymmetric link
	// knowledge a second caller overwrote one form's
	// chain and a third caller queued as a sibling of
	// the first chain — concurrent inside the same
	// read-modify-write section — and the depth cap
	// split across form keys. One chain per equivalence
	// class now: a call merges every chain its forms
	// touch (the merged chain waits on all their tails,
	// inherits their union of forms and their summed
	// depth) and repoints every form of the class at
	// itself, so no later caller can find a stale tail.
	private async withPeerLock<T>(forms: readonly string[], run: () => Promise<T>): Promise<T> {
		const touched = new Set<TcTokenPeerLockChain>()
		for (const form of forms) {
			const chain = this.peerLocks.get(form)
			if (chain !== undefined) {
				touched.add(chain)
			}
		}

		if (touched.size === 0 && new Set(this.peerLocks.values()).size >= MAX_TC_TOKEN_IN_FLIGHT_PEERS) {
			throw new KernelError('service/send-failed', 'too many tc-token peers already have work in flight', {
				limit: MAX_TC_TOKEN_IN_FLIGHT_PEERS
			})
		}

		// HB-1069 addendum 25 (fix1826): the depth cap is
		// judged on the summed depth BEFORE any chain is
		// mutated — marking mergedInto first and then
		// refusing leaked both old chains in peerLocks with
		// frozen depth, corrupting the cap accounting for
		// the peer permanently.
		let summedDepth = 0
		for (const old of touched) {
			summedDepth += old.depth
		}

		if (summedDepth >= MAX_TC_TOKEN_PEER_QUEUE_DEPTH) {
			throw new KernelError('service/send-failed', 'too many tc-token operations already queued for this peer', {
				limit: MAX_TC_TOKEN_PEER_QUEUE_DEPTH
			})
		}

		let chain: TcTokenPeerLockChain
		if (touched.size === 1) {
			chain = [...touched][0] as TcTokenPeerLockChain
		} else {
			chain = {
				tail: Promise.resolve(),
				forms: new Set(forms),
				depth: 0,
				mergedInto: undefined
			}
			if (touched.size > 1) {
				const tails: Promise<void>[] = []
				for (const old of touched) {
					for (const form of old.forms) {
						chain.forms.add(form)
					}

					chain.depth += old.depth
					tails.push(old.tail)
					old.mergedInto = chain
				}

				chain.tail = Promise.all(tails).then(
					() => undefined,
					() => undefined
				)
			}
		}

		if (chain.depth >= MAX_TC_TOKEN_PEER_QUEUE_DEPTH) {
			throw new KernelError('service/send-failed', 'too many tc-token operations already queued for this peer', {
				limit: MAX_TC_TOKEN_PEER_QUEUE_DEPTH
			})
		}

		chain.depth += 1
		for (const form of forms) {
			chain.forms.add(form)
		}

		const settled = chain.tail.then(
			() => run(),
			() => run()
		)
		chain.tail = settled.then(
			() => undefined,
			() => undefined
		)
		for (const form of chain.forms) {
			this.peerLocks.set(form, chain)
		}

		try {
			return await settled
		} finally {
			let live = chain
			while (live.mergedInto !== undefined) {
				live = live.mergedInto
			}

			live.depth -= 1
			if (live.depth <= 0) {
				for (const form of live.forms) {
					if (this.peerLocks.get(form) === live) {
						this.peerLocks.delete(form)
					}
				}
			}
		}
	}

	private async withIndexLock<T>(run: () => Promise<T>): Promise<T> {
		const settled = this.indexLock.then(
			() => run(),
			() => run()
		)
		this.indexLock = settled.then(
			() => undefined,
			() => undefined
		)
		return settled
	}

	constructor(deps: TcTokenManagerDeps) {
		if (!isRecordValue(deps)) {
			throw new KernelError('service/invalid-request', 'TcTokenManager requires a deps object with a store', {})
		}

		// HB-1004 addendum 311 + HB-729 addendum 36: every
		// dep slot is read exactly once into a snapshot
		// under one guard, and unknown keys refuse up
		// front. The per-field reads let a throwing store
		// getter escape raw, a flipping query getter split
		// validation from assignment, and a typo'd key
		// ('issueToLID') vanish silently.
		let depKeys: string[]
		let store: unknown
		let query: unknown
		let now: unknown
		let resolveStorageJid: unknown
		let resolveIssuanceJid: unknown
		let issueToLid: unknown
		let storeTimeoutMs: unknown
		let resolverTimeoutMs: unknown
		let queryTimeoutMs: unknown
		try {
			depKeys = Object.keys(deps)
			const record = deps as Record<string, unknown>
			store = record['store']
			query = record['query']
			now = record['now']
			resolveStorageJid = record['resolveStorageJid']
			resolveIssuanceJid = record['resolveIssuanceJid']
			issueToLid = record['issueToLid']
			storeTimeoutMs = record['storeTimeoutMs']
			resolverTimeoutMs = record['resolverTimeoutMs']
			queryTimeoutMs = record['queryTimeoutMs']
		} catch {
			throw new KernelError('service/invalid-request', 'TcTokenManager deps could not be read', {})
		}

		for (const key of depKeys) {
			if (
				key !== 'store' &&
				key !== 'query' &&
				key !== 'now' &&
				key !== 'resolveStorageJid' &&
				key !== 'resolveIssuanceJid' &&
				key !== 'issueToLid' &&
				key !== 'storeTimeoutMs' &&
				key !== 'resolverTimeoutMs' &&
				key !== 'queryTimeoutMs'
			) {
				throw new KernelError('service/invalid-request', `TcTokenManager received an unrecognised deps key: ${sliceWellFormed(key, 512)}`, { key: sliceWellFormed(key, 512) })
			}
		}
		const readStoreSlot = (name: string): unknown => {
			try {
				return isRecordValue(store) ? (store as unknown as Record<string, unknown>)[name] : undefined
			} catch {
				return undefined
			}
		}
		const getSlot = readStoreSlot('get')
		const setSlot = readStoreSlot('set')
		if (!isLiveCallable(getSlot) || typeof getSlot !== 'function' || !isLiveCallable(setSlot) || typeof setSlot !== 'function') {
			throw new KernelError('service/invalid-request', 'TcTokenManager requires a store with get and set functions', {})
		}

		// fix2280 (HB-1069 addendum 30): deps material
		// carrying a definitive refusal field beside its
		// lawful slots was never issued — the store, its
		// get/set slots, and the query/now/resolver slots
		// below take the same refusal as an error-only
		// store, before any binding.
		if (hasDefinitiveRefusalField(store) || hasDefinitiveRefusalField(getSlot) || hasDefinitiveRefusalField(setSlot)) {
			throw new KernelError('service/invalid-request', 'TcTokenManager store carried a definitive refusal field', {})
		}

		try {
			this.storeGet = (getSlot as TcTokenStorePort['get']).bind(store)
			this.storeSet = (setSlot as TcTokenStorePort['set']).bind(store)
		} catch {
			throw new KernelError('service/invalid-request', 'TcTokenManager store slots could not be bound', {})
		}

		if (query !== undefined && (typeof query !== 'function' || !isLiveCallable(query))) {
			throw new KernelError('service/invalid-request', 'TcTokenManager query must be a function when supplied', {})
		}

		if (now !== undefined && (typeof now !== 'function' || !isLiveCallable(now))) {
			throw new KernelError('service/invalid-request', 'TcTokenManager now must be a function when supplied', {})
		}

		if (resolveStorageJid !== undefined && (typeof resolveStorageJid !== 'function' || !isLiveCallable(resolveStorageJid))) {
			throw new KernelError('service/invalid-request', 'TcTokenManager resolveStorageJid must be a function when supplied', {})
		}

		if (resolveIssuanceJid !== undefined && (typeof resolveIssuanceJid !== 'function' || !isLiveCallable(resolveIssuanceJid))) {
			throw new KernelError('service/invalid-request', 'TcTokenManager resolveIssuanceJid must be a function when supplied', {})
		}

		// fix2280: the query, now and resolver slots, as the
		// store above.
		if (
			hasDefinitiveRefusalField(query) ||
			hasDefinitiveRefusalField(now) ||
			hasDefinitiveRefusalField(resolveStorageJid) ||
			hasDefinitiveRefusalField(resolveIssuanceJid)
		) {
			throw new KernelError('service/invalid-request', 'TcTokenManager deps carried a definitive refusal field', {})
		}

		if (issueToLid !== undefined && typeof issueToLid !== 'boolean') {
			throw new KernelError('service/invalid-request', 'TcTokenManager issueToLid must be a boolean when supplied', {})
		}

		if (
			storeTimeoutMs !== undefined &&
			(typeof storeTimeoutMs !== 'number' || !Number.isFinite(storeTimeoutMs) || storeTimeoutMs <= 0)
		) {
			throw new KernelError('service/invalid-request', 'TcTokenManager storeTimeoutMs must be a positive finite number when supplied', {})
		}

		// HB-1004 addendum 311: the validated snapshot is
		// what the manager keeps — the slots are bound to
		// the deps record so a later flip cannot retarget
		// a call the validation never judged.
		try {
			this.query = query === undefined ? undefined : (query as TcTokenManagerDeps['query'])?.bind(deps)
			this.nowFn = now === undefined ? Date.now : (now as () => number).bind(deps)
			this.resolveStorageJid =
				resolveStorageJid === undefined ? undefined : (resolveStorageJid as NonNullable<TcTokenManagerDeps['resolveStorageJid']>).bind(deps)
			this.resolveIssuanceJid =
				resolveIssuanceJid === undefined ? undefined : (resolveIssuanceJid as NonNullable<TcTokenManagerDeps['resolveIssuanceJid']>).bind(deps)
		} catch {
			throw new KernelError('service/invalid-request', 'TcTokenManager dep slots could not be bound', {})
		}

		if (
			resolverTimeoutMs !== undefined &&
			(typeof resolverTimeoutMs !== 'number' || !Number.isFinite(resolverTimeoutMs) || resolverTimeoutMs <= 0)
		) {
			throw new KernelError('service/invalid-request', 'TcTokenManager resolverTimeoutMs must be a positive finite number when supplied', {})
		}

		if (
			queryTimeoutMs !== undefined &&
			(typeof queryTimeoutMs !== 'number' || !Number.isFinite(queryTimeoutMs) || queryTimeoutMs <= 0)
		) {
			throw new KernelError('service/invalid-request', 'TcTokenManager queryTimeoutMs must be a positive finite number when supplied', {})
		}

		this.issueToLid = (issueToLid as boolean | undefined) ?? false
		this.storeTimeoutMs = Math.min(Math.trunc((storeTimeoutMs as number | undefined) ?? 30_000), 2_147_483_647)
		this.resolverTimeoutMs = Math.min(Math.trunc((resolverTimeoutMs as number | undefined) ?? 5_000), 2_147_483_647)
		// HB-1069 addendum 20 (fix1688): the default aligns
		// with the client query timeout the in-tree path
		// already rides, so the manager boundary refuses a
		// never-settling host query on the same schedule.
		this.queryTimeoutMs = Math.min(Math.trunc((queryTimeoutMs as number | undefined) ?? 10_000), 2_147_483_647)
	}

	// fix1309: every store call races a bound — one store
	// write that never settles used to hold the single index
	// chain (and its peer lock) forever, wedging every peer
	// behind it. The timeout refuses structured and frees
	// both chains. HB-1069 addendum 19 (fix1686): the late
	// write is NOT idempotent across generations — it
	// carries a read-modify-write snapshot — so writes
	// ride the per-key chains below and land in enqueue
	// order even when the caller's verdict already left.
	private async boundedStore<T>(call: () => Promise<T>): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			// fix2527: the answer carrier judges before the
			// race — a definitive store-get Promise is a
			// failed read on the same send-failed path a
			// non-string answer takes at the read sites
			// (the lenient read answers absent, the
			// write-path reads refuse). The internal
			// write-chain promises riding this funnel are
			// clean carriers; their store-set answers judge
			// at their own sites (fix2528/fix2529).
			const answer = call()
			const adopted = adoptThenable(answer)
			if (isDefinitiveThenableAnswer(answer)) {
				swallowSettlement(adopted)
				throw new KernelError('service/send-failed', 'the tc-token store answered a definitive refusal record', {})
			}

			return await Promise.race([
				adopted,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => {
						reject(new KernelError('service/send-failed', 'the tc-token store did not settle within its bound', {}))
					}, this.storeTimeoutMs)
				})
			])
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer)
			}
		}
	}

	// HB-1069 addendum 19 (fix1686): queue one store write
	// behind the key's earlier writes, so the store sees
	// them settle in enqueue order. The returned promise
	// settles with this write; the chain link never
	// rejects, and the map entry drops once the tail
	// settles.
	private enqueueStoreWrite(key: string, call: () => Promise<void>): Promise<void> {
		const previous = this.storeWriteChains.get(key) ?? Promise.resolve()
		const run = previous.then(
			() => adoptThenable(call()),
			() => adoptThenable(call())
		)
		const tracked = run.then(
			() => undefined,
			() => undefined
		)
		this.storeWriteChains.set(key, tracked)
		void tracked.then(() => {
			if (this.storeWriteChains.get(key) === tracked) {
				this.storeWriteChains.delete(key)
			}
		})

		return run
	}

	// HB-1069 addendum 19 (fix1686): a write-path read
	// waits for the keys' pending writes before judging
	// the stored value — reading beside a write the bound
	// abandoned computed the next snapshot from the value
	// that write was about to replace. The wait races the
	// same store bound; expiry refuses structured like a
	// failed store read, never a stale snapshot.
	private async awaitStoreWritesSettled(keys: readonly string[]): Promise<void> {
		const pending: Promise<void>[] = []
		for (const key of keys) {
			const chain = this.storeWriteChains.get(key)
			if (chain !== undefined) {
				pending.push(chain)
			}
		}

		if (pending.length === 0) {
			return
		}

		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			await Promise.race([
				Promise.all(pending),
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => {
						reject(new KernelError('service/send-failed', 'the tc-token store write did not settle within its bound', {}))
					}, this.storeTimeoutMs)
				})
			])
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer)
			}
		}
	}

	// HB-1069 addendum 20 (fix1688): the issuance query
	// await carried no bound at the manager boundary —
	// the store and the resolver each race theirs, but a
	// host query that never settles parked the peer's
	// single-flight entry forever, and enough such peers
	// refused every issuance permanently. Expiry is a
	// query failure: it throws before the attempt marker
	// is recorded, so the addendum 12 cadence never
	// memoises a query that did not complete.
	private async boundedQuery<T>(call: () => Promise<T>): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			// fix2530: the answer carrier judges before the
			// race — a definitive query Promise is the
			// invalid-response verdict a definitive result
			// node takes (fix2398), thrown before the
			// attempt marker is recorded.
			const answer = call()
			const adopted = adoptThenable(answer)
			if (isDefinitiveThenableAnswer(answer)) {
				swallowSettlement(adopted)
				throw new KernelError('service/invalid-response', 'the tc-token issuance query answered a definitive refusal record', {})
			}

			return await Promise.race([
				adopted,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => {
						reject(new KernelError('service/send-failed', 'the tc-token issuance query did not settle within its bound', {}))
					}, this.queryTimeoutMs)
				})
			])
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer)
			}
		}
	}

	private nowSeconds(): number {
		// HB-1004 addendum 320: the clock port was read
		// without a guard — a throwing clock escaped raw
		// without a code, and a negative or out-of-domain
		// reading departed as the wire t, after which the
		// unstoreable answer made every call re-issue. A
		// reading that does not land in the strict
		// timestamp domain (a safe integer past the epoch
		// under the 2100 ceiling) falls back to the wall
		// clock, like the documented non-finite case; a
		// wall clock outside the domain is the structured
		// refusal, never a fabricated t.
		const domainSeconds = (ms: number): number | undefined => {
			if (!Number.isFinite(ms)) {
				return undefined
			}

			const seconds = Math.floor(ms / 1000)
			return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 4_102_444_800 ? seconds : undefined
		}

		let reading: number | undefined
		try {
			reading = domainSeconds(this.nowFn())
		} catch {
			reading = undefined
		}

		if (reading !== undefined) {
			return reading
		}

		const fallback = domainSeconds(Date.now())
		if (fallback === undefined) {
			throw new KernelError('service/send-failed', 'the tc-token clock could not be read', {})
		}

		return fallback
	}

	private storageKey(storageJid: string): string {
		return `${TC_TOKEN_NAMESPACE}:${storageJid}`
	}

	// HB-1069 addendum 17 (fix1548): a resolver await
	// carried no bound — a host resolver that never
	// settles hung readTcToken, the send-path attach
	// behind it, and issuance forever. The await races
	// resolverTimeoutMs; expiry is a resolver failure,
	// so every caller takes its existing JID fallback.
	private async boundedResolver<T>(call: () => Promise<T> | T): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			// fix2531/fix2532: the answer carrier judges
			// before the race — a definitive resolver
			// Promise is a resolver failure, so both
			// callers take their existing JID fallback
			// instead of keying or issuing by the refused
			// answer.
			const answer = call()
			const adopted = adoptThenable(answer)
			if (isDefinitiveThenableAnswer(answer)) {
				swallowSettlement(adopted)
				throw new KernelError('service/send-failed', 'the tc-token resolver answered a definitive refusal record', {})
			}

			return await Promise.race([
				adopted,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => {
						reject(new KernelError('service/send-failed', 'the tc-token resolver did not settle within its bound', {}))
					}, this.resolverTimeoutMs)
				})
			])
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer)
			}
		}
	}

	private async storageJidOf(jid: string): Promise<string> {
		if (this.resolveStorageJid !== undefined) {
			try {
				const resolved = canonicalTcUserAddressOf(await this.boundedResolver(() => this.resolveStorageJid?.(jid)))
				if (resolved !== undefined) {
					return resolved
				}
			} catch {
				// A resolver failure falls back to the JID itself.
			}
		}

		return jid
	}

	private async issuanceFormOf(jid: string, issueToLid: boolean): Promise<string | undefined> {
		if (this.resolveIssuanceJid === undefined) {
			return undefined
		}

		try {
			return canonicalTcUserAddressOf(await this.boundedResolver(() => this.resolveIssuanceJid?.(jid, issueToLid)))
		} catch {
			return undefined
		}
	}

	/**
	 * HB-1069 addendum 13 (fix1475): every storage form
	 * one peer can sit under — the resolver's current
	 * answer first (the canonical write target), the
	 * canonical JID itself, and the linked alternates
	 * both resolvers name. A token stored before the
	 * PN<->LID link was learned sits under the PN form;
	 * the single resolver answer flipped to the LID
	 * form afterwards, so reads missed the live token,
	 * the due check re-issued inside the same bucket
	 * (the addendum 11/12 markers sat unread in the old
	 * entry), and the orphaned entry kept a second
	 * store/index slot for one peer. Reads merge every
	 * form (the youngest token wins, timestamps take
	 * their maxima); writes land on the primary form
	 * and blank the migrated ones.
	 */
	private async storageFormsOf(canonical: string): Promise<string[]> {
		const forms: string[] = []
		const addForm = (form: string | undefined): void => {
			if (form !== undefined && !forms.includes(form) && forms.length < 4) {
				forms.push(form)
			}
		}

		addForm(await this.storageJidOf(canonical))
		addForm(canonical)
		for (const seed of [...forms]) {
			addForm(await this.issuanceFormOf(seed, true))
			addForm(await this.issuanceFormOf(seed, false))
			addForm(await this.storageJidOf(seed))
		}

		return forms
	}

	/** The merged view of one peer's per-form entries: the youngest token wins; sender/attempt stamps take their maxima. */
	private mergeTcEntries(entries: readonly (StoredTcTokenEntry | undefined)[]): StoredTcTokenEntry | undefined {
		let merged: StoredTcTokenEntry | undefined
		for (const entry of entries) {
			if (entry === undefined) {
				continue
			}

			if (merged === undefined) {
				merged = {}
			}

			if (
				entry.token !== undefined &&
				(merged.token === undefined || (entry.timestamp ?? -1) > (merged.timestamp ?? -1))
			) {
				merged.token = entry.token
				if (entry.timestamp !== undefined) {
					merged.timestamp = entry.timestamp
				} else {
					delete merged.timestamp
				}
			}

			if (entry.senderTimestamp !== undefined) {
				merged.senderTimestamp =
					merged.senderTimestamp !== undefined ? Math.max(merged.senderTimestamp, entry.senderTimestamp) : entry.senderTimestamp
			}

			if (entry.issuanceAttemptTimestamp !== undefined) {
				merged.issuanceAttemptTimestamp =
					merged.issuanceAttemptTimestamp !== undefined
						? Math.max(merged.issuanceAttemptTimestamp, entry.issuanceAttemptTimestamp)
						: entry.issuanceAttemptTimestamp
			}
		}

		return merged
	}

	private async readMergedEntry(forms: readonly string[], forWrite: boolean): Promise<{ merged: StoredTcTokenEntry | undefined; storedForms: string[] }> {
		if (forWrite) {
			// HB-1069 addendum 19 (fix1686): judge the stored
			// entries only after their pending writes land.
			await this.awaitStoreWritesSettled(forms.map((form) => this.storageKey(form)))
		}

		const entries: (StoredTcTokenEntry | undefined)[] = []
		const storedForms: string[] = []
		for (const form of forms) {
			const entry = forWrite ? await this.readStoredEntryForWrite(form) : await this.readStoredEntry(form)
			entries.push(entry)
			if (entry !== undefined && (entry.token !== undefined || entry.senderTimestamp !== undefined || entry.issuanceAttemptTimestamp !== undefined)) {
				storedForms.push(form)
			}
		}

		return { merged: this.mergeTcEntries(entries), storedForms }
	}

	/** Write the merged entry on the primary form, blank the migrated forms (the store port has no delete; an empty entry states nothing), and move the index to the primary. */
	private async writeMergedEntry(forms: readonly string[], entry: StoredTcTokenEntry, storedForms: readonly string[]): Promise<void> {
		const primary = forms[0] as string
		await this.writeStoredEntry(primary, entry)
		const blanked: string[] = []
		for (const form of storedForms) {
			if (form !== primary) {
				await this.writeStoredEntry(form, {})
				blanked.push(form)
			}
		}

		await this.updateIndex(primary, blanked)
	}

	private async readStoredEntry(storageJid: string): Promise<StoredTcTokenEntry | undefined> {
		try {
			return decodeTcTokenEntry(await this.boundedStore(() => this.storeGet(this.storageKey(storageJid))), this.nowSeconds())
		} catch {
			return undefined
		}
	}

	/**
	 * HB-1069 addendum 4: the write-path read. A store
	 * read that fails is a verdict, not an absent entry —
	 * the lenient read above flattened both into
	 * undefined, so one transient failure inside a write
	 * critical section became a destructive write from an
	 * empty snapshot (index rewritten peer-only, an older
	 * token overwriting a newer one, a preserved sender
	 * timestamp erased). A corrupt stored value still
	 * decodes as absent; only the store's own failure
	 * refuses the write.
	 */
	private async readStoredEntryForWrite(storageJid: string): Promise<StoredTcTokenEntry | undefined> {
		let raw: string | undefined
		try {
			raw = await this.boundedStore(() => this.storeGet(this.storageKey(storageJid)))
		} catch (error) {
			if (isKernelError(error)) {
				throw error
			}

			throw new KernelError('service/send-failed', 'the tc-token store could not be read', {})
		}

		// HB-1015 addendum 68 (fix1905): a false/null answer
		// is not an absent entry — decoding it as absent let
		// an older token overwrite a newer stored one. It
		// takes the failed-read verdict above; only
		// undefined is absent. Addendum 96 (fix2014): every
		// other non-string answer is that same failed read,
		// never an absent entry. A corrupt string still
		// decodes as absent below.
		if (raw !== undefined && typeof raw !== 'string') {
			throw new KernelError('service/send-failed', 'the tc-token store could not be read', {})
		}

		try {
			return decodeTcTokenEntry(raw, this.nowSeconds())
		} catch {
			return undefined
		}
	}

	private async writeStoredEntry(storageJid: string, entry: StoredTcTokenEntry): Promise<void> {
		const key = this.storageKey(storageJid)
		const encoded = encodeTcTokenEntry(entry)
		try {
			// HB-1069 addendum 19 (fix1686): the write rides
			// the key's chain so it lands in enqueue order
			// even when this call's verdict times out first.
			await this.boundedStore(() => this.enqueueStoreWrite(key, async () => {
				// fix2528: the answer carrier judges before
				// adoption — a definitive store-set Promise
				// is the same "not written" verdict. The
				// verdict itself lands after settlement, so
				// the key's write chain keeps its enqueue
				// order (fix1686) even for a refused write
				// that lands late.
				const answer = this.storeSet(key, encoded)
				const definitive = isDefinitiveThenableAnswer(answer)
				const ack: unknown = await adoptThenable(answer)
				// HB-1015 addendum 67 (fix1904): a false/null
				// ack is the store's definitive "not written"
				// verdict — discarding it reported the token
				// stored while a restart lost it. It takes
				// the throw path below; a void ack stays
				// lawful. Addendum 95 (fix2013): every other
				// primitive/array ack is that same verdict.
				if (definitive || isRefusedAck(ack)) {
					throw new KernelError('service/send-failed', 'the tc-token store refused the write', {})
				}
			}))
		} catch (error) {
			if (isKernelError(error)) {
				throw error
			}

			throw new KernelError('service/send-failed', 'the tc-token store could not be written', {})
		}
	}

	private async updateIndex(storageJid: string, removeForms: readonly string[] = []): Promise<void> {
		// HB-1069 addendum 2: the index read-modify-write
		// runs on the index chain, so two peers storing at
		// once cannot each write back an index missing the
		// other.
		return this.withIndexLock(() => this.updateIndexLocked(storageJid, removeForms))
	}

	private async updateIndexLocked(storageJid: string, removeForms: readonly string[] = [], isRepair = false): Promise<void> {
		let index: string[] = []
		// HB-1069 addendum 4: a failed index read refuses
		// the index write — flattening it into an empty
		// index rewrote the index peer-only and orphaned
		// every other peer's token from the sweep. A
		// corrupt stored index still reads as absent.
		let raw: unknown
		try {
			raw = await this.boundedStore(() => this.storeGet(this.storageKey(TC_TOKEN_INDEX_KEY)))
		} catch (error) {
			if (isKernelError(error)) {
				throw error
			}

			throw new KernelError('service/send-failed', 'the tc-token index could not be read', {})
		}

		// HB-1015 addendum 68 (fix1905): the index read is a
		// write-path read too — a false/null answer decoded
		// as an empty index and rewrote it peer-only,
		// orphaning every other peer from the sweep.
		// Addendum 97 (fix2015): every other non-string
		// answer is that same failed read.
		if (raw !== undefined && typeof raw !== 'string') {
			throw new KernelError('service/send-failed', 'the tc-token index could not be read', {})
		}

		try {
			if (typeof raw === 'string' && raw.length > 0 && raw.length <= 1_048_576) {
				const parsed: unknown = JSON.parse(raw)
				if (isArrayValue(parsed)) {
					// HB-1069 addendum 18 (fix1549): the
					// parse examined every stored entry
					// with an includes() probe per entry
					// and a shift() per excess entry —
					// quadratic work under the index lock
					// for a 12,000-entry index that writes
					// 4,096, the cap applied only after
					// the loop. The newest entries are
					// the ones the cap keeps, so the scan
					// walks from the tail with a bounded
					// examined count and a Set dedupe,
					// then reverses once.
					const removed = new Set(removeForms)
					const seen = new Set<string>()
					const collected: string[] = []
					let examined = 0
					const list = parsed as unknown[]
					for (let cursor = list.length - 1; cursor >= 0 && collected.length < MAX_TC_TOKEN_INDEX_ENTRIES; cursor -= 1) {
						examined += 1
						if (examined > MAX_TC_TOKEN_INDEX_ENTRIES * 4) {
							break
						}

						// HB-1069 addendum 7 (fix1240): the
						// index stores the canonical form —
						// pushing the raw entry kept a
						// non-canonical spelling beside its
						// canonical twin, two slots for one
						// peer, and canonical-matching sweeps
						// skipped the raw entry.
						const entry: unknown = list[cursor]
						const canonical = typeof entry === 'string' ? canonicalTcUserAddressOf(entry) : undefined
						if (canonical !== undefined && canonical !== storageJid && !removed.has(canonical) && !seen.has(canonical)) {
							seen.add(canonical)
							collected.push(canonical)
						}
					}

					index = collected.reverse()
				}
			}
		} catch {
			index = []
		}

		// HB-1069 addendum 15 (fix1507): an index hit
		// refreshes recency — the peer being written
		// moves to the tail. The FIFO kept an active
		// peer at its first-stored slot, so 4,096 later
		// peers evicted it from the index while its
		// token kept refreshing; the sentinel sweep
		// then never saw the orphaned entry.
		index.push(storageJid)
		if (index.length > MAX_TC_TOKEN_INDEX_ENTRIES) {
			index = index.slice(-MAX_TC_TOKEN_INDEX_ENTRIES)
		}

		const indexKey = this.storageKey(TC_TOKEN_INDEX_KEY)
		const serialized = JSON.stringify(index)
		// HB-1069 addendum 19 (fix1686): the write takes
		// the next index generation and records its
		// intent; a settlement older than the newest
		// generation landed over a newer index and
		// replays the newer intents (see
		// repairStaleIndexWrite). The caller's verdict
		// still races the bound, so a hung index write
		// frees the chains for other peers (fix1309).
		this.indexWriteGeneration += 1
		const generation = this.indexWriteGeneration
		this.indexWriteIntents.push({ generation, storageJid, removeForms: [...removeForms], replayed: isRepair })
		if (this.indexWriteIntents.length > 64) {
			this.indexWriteIntents.splice(0, this.indexWriteIntents.length - 64)
		}

		let write: Promise<unknown>
		// fix2529: the answer carrier judges before
		// adoption — a definitive index store-set Promise
		// is the same "not written" verdict. The verdict
		// lands after settlement below, so the stale-write
		// repair keeps keying on the write's real landing
		// (fix1686).
		let definitive = false
		try {
			const answer = this.storeSet(indexKey, serialized)
			definitive = isDefinitiveThenableAnswer(answer)
			write = adoptThenable(answer)
		} catch (error) {
			write = Promise.reject(error)
		}
		void write.then(
			() => this.repairStaleIndexWrite(generation),
			() => this.repairStaleIndexWrite(generation)
		)
		try {
			const ack: unknown = await this.boundedStore(() => write)
			// HB-1015 addendum 67 (fix1904): a false/null ack
			// on the index write is the same definitive
			// "not written" verdict as the entry write —
			// discarding it left the peer unindexed for the
			// sweep while the store reported success.
			// Addendum 95 (fix2013): every other
			// primitive/array ack is that same verdict.
			if (definitive || isRefusedAck(ack)) {
				throw new KernelError('service/send-failed', 'the tc-token index write was refused', {})
			}
		} catch (error) {
			if (isKernelError(error)) {
				throw error
			}

			throw new KernelError('service/send-failed', 'the tc-token index could not be written', {})
		}
	}

	// HB-1069 addendum 19 (fix1686): an index write that
	// settles after a newer generation started landed
	// its stale snapshot over the newer index — replay
	// every newer intent in order (each re-reads the
	// landed index and re-applies its peer/removals),
	// so the index converges on every landed update.
	// A repair write is itself a generation; a still
	// older pending write landing behind it triggers
	// the next replay. Repair failures surface nowhere:
	// the next update re-reads the landed index, and a
	// store that cannot write refuses its own callers.
	private repairStaleIndexWrite(generation: number): void {
		if (generation >= this.indexWriteGeneration) {
			return
		}

		// HB-1069 addendum 22 (fix1746): only intents no
		// repair has replayed yet are replay targets, and
		// they are marked synchronously here so a second
		// stale settlement cannot replay them again — the
		// repair's own writes settling late used to replay
		// the repair intent itself, chaining forever while
		// store latency exceeded the bound.
		const intents = this.indexWriteIntents.filter((intent) => intent.generation > generation && !intent.replayed)
		if (intents.length === 0) {
			return
		}

		for (const intent of intents) {
			intent.replayed = true
		}

		void this.withIndexLock(async () => {
			for (const intent of intents) {
				await this.updateIndexLocked(intent.storageJid, intent.removeForms, true)
			}
		}).catch(() => undefined)
	}

	/**
	 * Read one peer's stored token. Never throws: a
	 * non-regular peer, an unreadable entry and an expired
	 * token all answer undefined; an expired token is
	 * cleared while its sender timestamp is preserved.
	 */
	async readTcToken(jid: string): Promise<TcTokenEntry | undefined> {
		try {
			if (!isTcTokenRegularUser(jid)) {
				return undefined
			}

			const canonical = canonicalTcUserAddressOf(jid) as string
			// HB-1069 addendum 13 (fix1475): the read
			// merges every storage form of the peer — a
			// token stored under the pre-link PN form
			// stays readable after the resolver flips to
			// the LID form.
			const forms = await this.storageFormsOf(canonical)
			const { merged: stored } = await this.readMergedEntry(forms, false)
			if (stored === undefined || stored.token === undefined) {
				return undefined
			}

			const token = base64ToBytes(stored.token)
			const timestamp = stored.timestamp
			const expired =
				timestamp === undefined || timestamp < (tcTokenBucketOf(this.nowSeconds()) - 3) * TC_TOKEN_BUCKET_SECONDS
			if (token === undefined || expired) {
				// HB-1069 addendum 2: the expiry clear is a
				// write like any other — it runs under the
				// peer lock and re-reads, so a token stored
				// concurrently is neither clobbered by the
				// clear nor hidden behind it.
				try {
					return await this.withPeerLock(forms, async () => {
						// HB-1069 addendum 4: the clear's re-read is a
						// write-path read — a failed read flattened
						// into absent wrote {} and erased the sender
						// timestamp this clear preserves. The throw
						// lands in the read contract's catch below:
						// no write, answer undefined.
						const { merged: reread, storedForms } = await this.readMergedEntry(forms, true)
						if (reread !== undefined && reread.token !== undefined) {
							const rereadToken = base64ToBytes(reread.token)
							const rereadTimestamp = reread.timestamp
							const rereadExpired =
								rereadTimestamp === undefined ||
								rereadTimestamp < (tcTokenBucketOf(this.nowSeconds()) - 3) * TC_TOKEN_BUCKET_SECONDS
							if (rereadToken !== undefined && !rereadExpired) {
								return {
									token: rereadToken,
									timestamp: rereadTimestamp as number,
									...(reread.senderTimestamp !== undefined ? { senderTimestamp: reread.senderTimestamp } : {})
								}
							}
						}

						// Clear the token, preserve the sender timestamp
						// and the issuance attempt marker (HB-1069
						// addendum 12): dropping the marker here would
						// revive the tokenless re-query loop the
						// marker exists to bound. The cleared entry
						// lands on the primary form and the migrated
						// forms blank (addendum 13).
						await this.writeMergedEntry(
							forms,
							{
								...(reread?.senderTimestamp !== undefined ? { senderTimestamp: reread.senderTimestamp } : {}),
								...(reread?.issuanceAttemptTimestamp !== undefined
									? { issuanceAttemptTimestamp: reread.issuanceAttemptTimestamp }
									: {})
							},
							storedForms
						)
						return undefined
					})
				} catch {
					// The read contract never throws.
					return undefined
				}
			}

			return {
				token,
				timestamp: timestamp as number,
				...(stored.senderTimestamp !== undefined ? { senderTimestamp: stored.senderTimestamp } : {})
			}
		} catch {
			return undefined
		}
	}

	/**
	 * Build the <tctoken> attach node for one peer's stored
	 * token, or undefined when no live token is stored.
	 * Never throws (the read contract).
	 */
	async buildTcTokenNode(jid: string): Promise<BinaryNode | undefined> {
		const entry = await this.readTcToken(jid)
		if (entry === undefined) {
			return undefined
		}

		return { tag: TC_TOKEN_WIRE_TAG, attrs: { t: String(entry.timestamp) }, content: new Uint8Array(entry.token) }
	}

	/**
	 * Store the token an issuance result carried. The
	 * fallback JID (the storage JID the issuance was for)
	 * wins over the token node's own jid attribute when
	 * both name the same peer (LID-vs-PN form); a token
	 * node naming a DIFFERENT peer is never stored under
	 * the fallback (HB-1069 addendum 6, fix1238). The
	 * incoming timestamp is required and a newer timestamp
	 * wins over the stored one. Answers whether a token
	 * was stored.
	 */
	async storeTcTokenFromResult(result: BinaryNode, fallbackJid: string): Promise<boolean> {
		if (!isTcTokenRegularUser(fallbackJid)) {
			return false
		}

		const canonical = canonicalTcUserAddressOf(fallbackJid) as string
		return this.storeFromResultForms(result, await this.storageFormsOf(canonical))
	}

	private async storeFromResultForms(result: BinaryNode, forms: readonly string[]): Promise<boolean> {
		// fix2398 (HB-1069 addendum 31): the result node
		// itself, or the content array it carries, bearing
		// a definitive refusal field stated no token was
		// issued, however lawful the containers under it
		// read (fix2182 judged those inner levels) —
		// nothing stores, like an unreadable result. An
		// unreadable content states nothing either way;
		// the scan below already reads it as no children.
		let resultContent: unknown
		try {
			resultContent = result?.content
		} catch {
			resultContent = undefined
		}

		if (hasDefinitiveRefusalField(result) || hasDefinitiveRefusalField(resultContent)) {
			return false
		}

		// HB-609 addendum 152 (fix1759): only the FIRST
		// <tokens> container was scanned — an empty or junk
		// first container shadowed the live token in the
		// second, and the attempt marker then suppressed
		// re-query. Every container is scanned in order
		// under the one shared examined budget below (the
		// result scan itself keeps childOf's examined cap).
		const tokenEntries: { tag: string; node: BinaryNode }[] = []
		let resultExamined = 0
		let tokensExamined = 0
		for (const { tag, node: container } of iterateChildren(result)) {
			resultExamined += 1
			if (resultExamined > 8192 || tokensExamined > MAX_TC_TOKEN_NODES_EXAMINED) {
				break
			}

			if (tag !== 'tokens') {
				continue
			}

			// fix2182 (HB-1069 addendum 28): a container
			// carrying a definitive refusal field stated
			// its tokens were never issued — its entries
			// are skipped, like an unreadable container's,
			// and a later container may still state a
			// lawful token.
			if (hasDefinitiveRefusalField(container)) {
				continue
			}

			for (const entry of iterateChildren(container)) {
				tokensExamined += 1
				if (tokensExamined > MAX_TC_TOKEN_NODES_EXAMINED) {
					break
				}

				tokenEntries.push(entry)
			}
		}

		if (tokenEntries.length === 0) {
			return false
		}

		let stored = false
		let examined = 0
		// HB-1069 addendum 23 (fix1747): repeated nodes in
		// one result paid full form resolution and a full
		// entry+index write cycle each — resolution is
		// memoised per node jid for this call and an
		// identical (timestamp, bytes) token stores once.
		const formsByNodeJid = new Map<string, Promise<string[]>>()
		const seenTokens = new Set<string>()
		for (const { tag, node: tokenNode } of tokenEntries) {
			examined += 1
			if (examined > MAX_TC_TOKEN_NODES_EXAMINED) {
				break
			}

			if (tag !== 'token' || attrOf(tokenNode, 'type') !== TC_TOKEN_TYPE_TRUSTED_CONTACT) {
				continue
			}

			// fix2182 (HB-1069 addendum 28): the token node
			// itself carrying a definitive refusal field
			// is skipped the same way — the token beside
			// the refusal was stated never issued.
			if (hasDefinitiveRefusalField(tokenNode)) {
				continue
			}

			const nowSeconds = this.nowSeconds()
			const timestamp = strictTcTimestamp(attrOf(tokenNode, 't'), nowSeconds)
			// HB-1069 addendum 11 (fix1439): the strict
			// domain alone accepted a token already outside
			// the four-bucket live window — the store
			// reported success for a token that could never
			// attach, and its old timestamp then regressed
			// senderTimestamp below. The store refuses a
			// non-live timestamp, the same judgement the
			// attach side makes (addendum 5).
			if (timestamp === undefined || !isTcTokenTimestampLive(timestamp, nowSeconds)) {
				continue
			}

			// HB-1069 addendum 6 (fix1238): bind the token
			// to the peer its node names. A present jid is
			// canonicalised and resolved through the same
			// storage resolution as the fallback; only a
			// resolution landing on the destination
			// storage JID may store. An absent jid keeps
			// the fallback; a present-but-unbindable jid
			// (non-canonical, or another peer) stores
			// nothing.
			const nodeJid = attrOf(tokenNode, 'jid')
			if (nodeJid !== undefined) {
				const canonicalNodeJid = canonicalTcUserAddressOf(nodeJid)
				// HB-1069 addendum 13 (fix1475): the
				// binding compares form sets — a node
				// naming the peer in either linked form
				// binds, not only the form the resolver
				// answers today.
				let nodeForms = canonicalNodeJid === undefined ? undefined : formsByNodeJid.get(canonicalNodeJid)
				if (canonicalNodeJid !== undefined && nodeForms === undefined) {
					nodeForms = this.storageFormsOf(canonicalNodeJid)
					formsByNodeJid.set(canonicalNodeJid, nodeForms)
				}

				if (
					canonicalNodeJid === undefined ||
					!(await (nodeForms as Promise<string[]>)).some((form) => forms.includes(form))
				) {
					continue
				}
			}

			let bytes: Uint8Array | undefined
			try {
				const content: unknown = tokenNode.content
				// fix2182 (HB-1069 addendum 28): bytes
				// carrying a definitive refusal field are
				// no token either, however lawful their
				// length — the entry is skipped like an
				// unreadable one.
				if (hasDefinitiveRefusalField(content)) {
					bytes = undefined
				} else if (isByteArray(content) && content.length > 0 && content.length <= MAX_TC_TOKEN_BYTES) {
					bytes = new Uint8Array(content)
				} else if (typeof content === 'string' && content.length > 0) {
					bytes = base64ToBytes(content)
				}
			} catch {
				bytes = undefined
			}

			if (bytes === undefined) {
				continue
			}

			const encodedToken = bytesToBase64(bytes)
			const tokenKey = `${timestamp}:${encodedToken}`
			if (seenTokens.has(tokenKey)) {
				continue
			}

			seenTokens.add(tokenKey)
			// HB-1069 addendum 2: the newer-wins check and
			// the write are one critical section per peer —
			// a concurrent older store used to pass the
			// check against the same stale read and land
			// last.
			const landed = await this.withPeerLock(forms, async () => {
				// HB-1069 addendum 4: the newer-wins re-read is a
				// write-path read — a failed read flattened into
				// absent let an older token overwrite a newer
				// one with no concurrency at all.
				// HB-1069 addendum 13 (fix1475): the re-read
				// merges every form, so a newer token under
				// the pre-link form still wins over an older
				// incoming one.
				const { merged: existing, storedForms } = await this.readMergedEntry(forms, true)
				if (existing?.timestamp !== undefined && existing.timestamp > timestamp) {
					return false
				}

				// HB-1069 addendum 23 (fix1747): the identical
				// token at the identical timestamp is already
				// stored — the newer-wins gate let equal
				// timestamps through, rewriting entry+index
				// for no state change.
				if (
					existing?.token === encodedToken &&
					existing.timestamp === timestamp &&
					(existing.senderTimestamp ?? 0) >= timestamp
				) {
					// The entry standing does not prove the index
					// names this peer: an earlier store of this
					// same token can have written the entry and
					// then refused on the index read (addendum 4),
					// and answering true here orphaned the peer
					// from the sweep forever. Heal a missing index
					// entry; a present one costs no write.
					const primary = forms[0] as string
					let rawIndex: unknown
					try {
						rawIndex = await this.boundedStore(() => this.storeGet(this.storageKey(TC_TOKEN_INDEX_KEY)))
					} catch (error) {
						if (isKernelError(error)) {
							throw error
						}

						throw new KernelError('service/send-failed', 'the tc-token index could not be read', {})
					}

					// HB-1015 addendum 68 (fix1905): a false/null
					// index answer is a failed read, not a
					// missing index entry to heal over.
					// Addendum 97 (fix2015): every other
					// non-string answer is that same failed read.
					if (rawIndex !== undefined && typeof rawIndex !== 'string') {
						throw new KernelError('service/send-failed', 'the tc-token index could not be read', {})
					}

					let indexed = false
					try {
						if (typeof rawIndex === 'string' && rawIndex.length > 0 && rawIndex.length <= 1_048_576) {
							const parsed: unknown = JSON.parse(rawIndex)
							indexed = isArrayValue(parsed) && (parsed as unknown[]).some((entry) => entry === primary)
						}
					} catch {
						indexed = false
					}

					if (!indexed) {
						await this.updateIndex(primary)
					}

					return true
				}

				// HB-1069 addendum 11 (fix1439):
				// senderTimestamp never regresses. The
				// newer-wins gate above compares token
				// timestamps only, so a stored entry whose
				// timestamp was cleared while a newer
				// senderTimestamp survived let an older
				// token write senderTimestamp backwards —
				// and a regressed senderTimestamp makes
				// issuance fall due again at once.
				await this.writeMergedEntry(
					forms,
					{
						token: bytesToBase64(bytes),
						timestamp,
						senderTimestamp:
							existing?.senderTimestamp !== undefined ? Math.max(existing.senderTimestamp, timestamp) : timestamp,
						...(existing?.issuanceAttemptTimestamp !== undefined
							? { issuanceAttemptTimestamp: existing.issuanceAttemptTimestamp }
							: {})
					},
					storedForms
				)
				return true
			})
			if (landed) {
				stored = true
			}
		}

		return stored
	}

	/**
	 * Issue a fresh token for one peer when the rolling
	 * bucket says one is due (no sender timestamp, or the
	 * sender bucket is older than the current bucket).
	 * Concurrent calls for one peer share one issuance.
	 * Answers whether a token was issued and stored.
	 */
	async issueTcTokenIfNeeded(jid: string): Promise<boolean> {
		if (!isTcTokenRegularUser(jid)) {
			return false
		}

		const canonical = canonicalTcUserAddressOf(jid) as string
		// HB-1069 addendum 14 (fix1481): the single-flight
		// keys on the peer's linked form set — a link
		// learned while the first issuance query hangs
		// flipped the storage JID, and the second call
		// missed the in-flight entry and issued a second
		// concurrent query for the same peer.
		const forms = await this.storageFormsOf(canonical)
		for (const form of forms) {
			const existing = this.inFlight.get(form)
			if (existing !== undefined) {
				return existing
			}
		}

		// HB-1069 addendum 2: distinct peers with an
		// issuance in flight are bounded like the locks.
		if (new Set(this.inFlight.values()).size >= MAX_TC_TOKEN_IN_FLIGHT_PEERS) {
			throw new KernelError('service/send-failed', 'too many tc-token issuances are already in flight', {
				limit: MAX_TC_TOKEN_IN_FLIGHT_PEERS
			})
		}

		const run = this.issueTcToken(canonical, forms)
		for (const form of forms) {
			this.inFlight.set(form, run)
		}

		try {
			return await run
		} finally {
			for (const form of forms) {
				if (this.inFlight.get(form) === run) {
					this.inFlight.delete(form)
				}
			}
		}
	}

	// HB-1069 addendum 12 (fix1465): record that a
	// completed issuance query ran at nowSeconds. The
	// marker is separate from senderTimestamp and never
	// regresses, so one bucket's issuance — above all a
	// tokenless answer, which advances nothing else —
	// cannot be re-queried until the next bucket. The
	// write preserves whatever token state is stored;
	// a failed write-path read refuses the write like
	// every other write here (addendum 4).
	private async recordIssuanceAttempt(forms: readonly string[], nowSeconds: number): Promise<void> {
		await this.withPeerLock(forms, async () => {
			const { merged: existing, storedForms } = await this.readMergedEntry(forms, true)
			await this.writeMergedEntry(
				forms,
				{
					...(existing?.token !== undefined ? { token: existing.token } : {}),
					...(existing?.timestamp !== undefined ? { timestamp: existing.timestamp } : {}),
					...(existing?.senderTimestamp !== undefined ? { senderTimestamp: existing.senderTimestamp } : {}),
					issuanceAttemptTimestamp:
						existing?.issuanceAttemptTimestamp !== undefined
							? Math.max(existing.issuanceAttemptTimestamp, nowSeconds)
							: nowSeconds
				},
				storedForms
			)
		})
	}

	private async issueTcToken(canonical: string, forms: readonly string[]): Promise<boolean> {
		// HB-1069 addendum 13 (fix1475): the due check and
		// the attempt marker read the merged form set —
		// a marker recorded under the pre-link form
		// suppresses re-issuance after the flip, instead
		// of the empty post-link entry re-querying inside
		// the same bucket.
		const { merged: stored } = await this.readMergedEntry(forms, false)
		const nowSeconds = this.nowSeconds()
		const senderTimestamp = stored?.senderTimestamp
		const senderDue = senderTimestamp === undefined || tcTokenBucketOf(nowSeconds) > tcTokenBucketOf(senderTimestamp)
		// HB-1069 addendum 12 (fix1465): a completed
		// issuance in the current bucket already asked
		// the server — a tokenless answer left
		// senderTimestamp untouched, so due alone stayed
		// true and every call re-queried without bound.
		// The attempt marker bounds re-querying to the
		// issuance cadence: once per bucket.
		const attemptTimestamp = stored?.issuanceAttemptTimestamp
		const attemptedThisBucket =
			attemptTimestamp !== undefined && tcTokenBucketOf(nowSeconds) <= tcTokenBucketOf(attemptTimestamp)
		if (!senderDue || attemptedThisBucket) {
			return false
		}

		if (this.query === undefined) {
			throw new KernelError('service/invalid-request', 'tc-token issuance requires a query port', {})
		}

		let issuanceJid = canonical
		// HB-1069 addendum 17 (fix1548): the issuance
		// resolver await takes the same bound as the
		// storage resolver — a hanging issuance resolver
		// wedged issuance before the query ever departed.
		const resolvedIssuance = await this.issuanceFormOf(canonical, this.issueToLid)
		if (resolvedIssuance !== undefined) {
			issuanceJid = resolvedIssuance
		}

		const node: BinaryNode = {
			tag: 'iq',
			attrs: { to: SERVER_JID, type: 'set', xmlns: TC_TOKEN_PRIVACY_XMLNS },
			content: [
				{
					tag: 'tokens',
					attrs: {},
					content: [{ tag: 'token', attrs: { jid: issuanceJid, t: String(nowSeconds), type: TC_TOKEN_TYPE_TRUSTED_CONTACT } }]
				}
			]
		}
		const query = this.query
		let result: BinaryNode
		try {
			result = await this.boundedQuery(() => query(node))
		} catch (error) {
			if (isKernelError(error)) {
				throw error
			}

			throw new KernelError('service/send-failed', 'the tc-token issuance query failed', {})
		}

		// HB-1069 addendum 16 (fix1547): the result tag
		// was read raw — a host answer whose tag getter
		// throws escaped as a raw Error instead of this
		// verdict (requireIqResult guards the same read
		// on the iq path). The guarded read keeps the
		// existing verdict and its code.
		let resultTag: unknown
		try {
			resultTag = result && typeof result === 'object' ? result.tag : undefined
		} catch {
			resultTag = undefined
		}

		if (resultTag !== 'iq') {
			throw new KernelError('service/invalid-response', 'the tc-token issuance received no usable iq response', {})
		}

		// HB-1069 addendum 12 (fix1465): the query
		// completed, so its outcome is memoised for this
		// bucket whether or not a usable token landed —
		// a tokenless answer (no tokens node, another
		// peer's token, only an expired token) and a live
		// token stamped in an older bucket both leave
		// senderTimestamp in an older bucket, and without
		// the marker each would re-query on the next
		// call. A query that failed above throws before
		// this point and is never memoised.
		const storedToken = await this.storeFromResultForms(result, forms)
		await this.recordIssuanceAttempt(forms, nowSeconds)
		return storedToken
	}
}
