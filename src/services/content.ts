// Shared outbound content building (spec/send-receive-pipeline.md Bagian 8
// and Bagian 9). Generate and relay pass through the ONE builder in this
// file: there is no relay path that copies a protobuf verbatim, so the
// <biz> requirement and the messageSecret stamp can never diverge between
// a freshly built message and a relayed one (the HB-502 class).

import { randomBytes } from 'node:crypto'

import { resolveOutboundAddress, classifyAddress, foldedUserServer, type IdentityMap, type OutboundAddressDecision } from '../identity/identity.js'
import { ConfigError, KernelError, safeStringify } from '../kernel/errors.js'
import { parseJid } from '../kernel/codec/jid.js'
import type { BinaryNode } from '../kernel/codec/node.js'
import {
	GROUP_STATUS_MENTION_ATTR,
	MEMBER_TAG_APPDATA_ATTR,
	MEMBER_TAG_APPDATA_VALUE,
	MEMBER_TAG_META_TAG,
	MEMBER_TAG_REASON_ATTR,
	MEMBER_TAG_REASON_DELETE,
	MEMBER_TAG_REASON_UPDATE,
	STATUS_MENTIONED_USERS_TAG,
	STATUS_MENTION_ATTR,
	STATUS_MENTION_META_TAG
} from '../kernel/codec/tokens.js'
import { BoundedMap } from '../store/bounded-map.js'
import {
	buildMessageProto,
	contentKindOf,
	parseMessageProto,
	type ContentInput,
	type MessageAssociationInput,
	type ViewOnceVersion
} from './message-proto.js'
import { convertLegacyInteractive } from './native-flow.js'

/**
 * Content kinds whose stanza must carry a <biz> companion node and whose
 * proto must carry a stamped messageSecret. Mirrors the catalog relay
 * requirements (spec/content-catalog.md entries 4.3 and 31).
 */
// HB-988 addendum 3: the set the builder consults is private —
// a Set cannot be frozen against add/delete, so the exported
// name is a defensive copy. Deleting 'buttons' from the export
// used to switch off the <biz>/messageSecret obligation.
const BIZ_REQUIRED_KINDS_INTERNAL: ReadonlySet<string> = new Set(['interactive', 'a2ui', 'buttons', 'list'])
export const BIZ_REQUIRED_KINDS: ReadonlySet<string> = new Set(BIZ_REQUIRED_KINDS_INTERNAL)

// HB-1004 addendum 225: Array.isArray itself throws on a revoked
// proxy; the shape probe is guarded so a revoked host value takes
// the site's structured refusal instead of a raw TypeError.
const isArrayValue = (value: unknown): value is unknown[] => {
	try {
		return Array.isArray(value)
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

/**
 * Deep snapshot of plain caller data (HB-1004 addenda 4/11/13/28):
 * every field and element is read exactly once and byte fields are
 * copied, so a getter-backed or later-mutated caller object cannot
 * make the validated value differ from the value that is encoded,
 * committed or dead-lettered. Cycle-safe; nesting past the encoder's
 * own cap is refused structurally instead of recursing without bound.
 */
// HB-982 addendum 14: depth alone did not bound the snapshot —
// a flat extra array of 100,000 entries was copied (and every
// getter read) in full before any shape validation ran. The
// snapshot now carries a total node budget and a total
// string/byte budget, checked between element reads so the
// refusal happens at the bound, not after the materialisation.
const MAX_SNAPSHOT_NODES = 16_384
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024

// HB-1004 addendum 71: an own 'length' property shadows the
// typed-array accessor, so a 20 MiB array could claim length 1
// and ride under the snapshot byte budget while the copy carried
// the real size (and a 1-byte secret could claim the exact 32 the
// guards below require). The prototype getter reports the view's
// real length; copies taken from it carry no shadow.
const typedArrayLengthGetter = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array.prototype) as object,
	'length'
)?.get
// HB-1004 addenda 234/236: the shape probes themselves throw
// on a revoked proxy — a value that cannot answer its own
// shape is simply not that shape, so the snapshot's structured
// verdict speaks instead of the raw TypeError.
const isBytes = (value: unknown): value is Uint8Array => {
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

const trueByteLength = (value: Uint8Array): number => {
	// HB-1004 addendum 144: the intrinsic getter throws on a
	// Proxy-wrapped view; report -1 so the secret/snapshot
	// gates refuse it structurally.
	try {
		return typedArrayLengthGetter === undefined ? value.length : (typedArrayLengthGetter.call(value) as number)
	} catch {
		return -1
	}
}

interface SnapshotBudget {
	nodes: number
	bytes: number
}

const chargeSnapshot = (budget: SnapshotBudget, nodes: number, bytes: number): void => {
	// HB-676 addendum 111 (item 33 budget site): a
	// non-finite or negative charge poisons the budget —
	// NaN made every later bound comparison false and a
	// negative charge minted credit against the bound.
	if (!Number.isFinite(nodes) || nodes < 0 || !Number.isFinite(bytes) || bytes < 0) {
		throw new KernelError('content/invalid-shape', 'content carries an unreadable snapshot size', {})
	}

	budget.nodes += nodes
	budget.bytes += bytes
	if (budget.nodes > MAX_SNAPSHOT_NODES || budget.bytes > MAX_SNAPSHOT_BYTES) {
		// The context names WHICH bound tripped: the send path maps
		// a byte-bound refusal back to the builder's own oversize
		// code (HB-960 addendum 1), while a node-bound refusal is
		// this snapshot contract's own verdict everywhere.
		throw new KernelError('content/invalid-shape', 'content exceeds the snapshot size bound', {
			snapshotBound: budget.bytes > MAX_SNAPSHOT_BYTES ? 'bytes' : 'nodes'
		})
	}
}

export const snapshotPlainValue = (
	value: unknown,
	seen = new Map<object, unknown>(),
	depth = 0,
	budget: SnapshotBudget = { nodes: 0, bytes: 0 }
): unknown => {
	chargeSnapshot(budget, 1, typeof value === 'string' ? value.length : 0)
	// fix2488 (HB-1004 addendum 405): a snapshot node —
	// record, array or bytes, at any depth — carrying
	// definitive failure fields is material its reader
	// marked failed; copying it stored the refusal as
	// lawful content. It takes the snapshot's own
	// invalid-shape verdict. Callable values keep the
	// pass-through below: they are not plain data nodes.
	if (value !== null && typeof value === 'object' && hasDefinitiveFailureFields(value)) {
		throw new KernelError('content/invalid-shape', 'content carries definitive failure fields', {})
	}

	if (isBytes(value)) {
		const byteLength = trueByteLength(value)
		if (byteLength < 0) {
			throw new KernelError('content/invalid-shape', 'content carries an unmeasurable byte field', {})
		}

		chargeSnapshot(budget, 0, byteLength)
		try {
			return new Uint8Array(value)
		} catch {
			throw new KernelError('content/invalid-shape', 'content byte field could not be copied', {})
		}
	}

	if (value === null || typeof value !== 'object') {
		return value
	}

	if (depth > 64) {
		throw new KernelError('content/invalid-shape', 'content nesting exceeds the snapshot bound', {})
	}

	const existing = seen.get(value)
	if (existing !== undefined) {
		return existing
	}

	if (isArrayValue(value)) {
		const copy: unknown[] = []
		seen.set(value, copy)
		// HB-676 addendum 111 (item 33 budget site): the
		// array length is pinned and judged before the
		// walk — the iterator reads a non-number length
		// as zero, so a lying list snapshot as empty
		// instead of taking this refusal.
		let pinnedLength: number
		try {
			pinnedLength = (value as unknown[]).length
		} catch {
			throw new KernelError('content/invalid-shape', 'content could not be read (an accessor threw)', {})
		}

		if (!Number.isSafeInteger(pinnedLength) || pinnedLength < 0) {
			throw new KernelError('content/invalid-shape', 'content carries an unreadable array length', {})
		}

		// HB-1004 addendum 148: a throwing element/iterator
		// getter takes the snapshot's structured refusal.
		try {
			for (const entry of value as unknown[]) {
				copy.push(snapshotPlainValue(entry, seen, depth + 1, budget))
			}
		} catch (error) {
			if (isKernelError(error)) {
				throw error
			}

			throw new KernelError('content/invalid-shape', 'content could not be read (an accessor threw)', {})
		}

		if (copy.length !== pinnedLength) {
			throw new KernelError('content/invalid-shape', 'content array changed length while it was read', {})
		}

		return copy
	}

	const copy: Record<string, unknown> = {}
	seen.set(value, copy)
	// Keys first, then one value read per key with the budget
	// checked between reads: Object.entries would read every
	// getter before the first charge could refuse.
	// HB-982 addendum 77: Object.keys itself materialises every
	// key and reads every property descriptor before the first
	// charge can refuse — a 300,000-key proxy paid 300,000
	// descriptor reads up front. Reflect.ownKeys lists the keys
	// without descriptor reads, so the key count is judged
	// against the remaining node budget (and refused) before
	// any descriptor or value is touched; enumerability is then
	// judged per key inside the charged walk, exactly the
	// Object.keys set.
	let rawKeys: (string | symbol)[]
	try {
		rawKeys = Reflect.ownKeys(value)
	} catch {
		throw new KernelError('content/invalid-shape', 'content could not be read (an accessor threw)', {})
	}

	const stringKeys = rawKeys.filter((key): key is string => typeof key === 'string')
	if (budget.nodes + stringKeys.length > MAX_SNAPSHOT_NODES) {
		throw new KernelError('content/invalid-shape', 'content exceeds the snapshot size bound', {
			snapshotBound: 'nodes'
		})
	}

	for (const key of stringKeys) {
		chargeSnapshot(budget, 0, key.length)
		let descriptor: PropertyDescriptor | undefined
		try {
			descriptor = Object.getOwnPropertyDescriptor(value, key)
		} catch {
			throw new KernelError('content/invalid-shape', 'content could not be read (an accessor threw)', {})
		}

		if (descriptor === undefined || descriptor.enumerable !== true) {
			continue
		}

		let fieldValue: unknown
		try {
			fieldValue = (value as Record<string, unknown>)[key]
		} catch {
			throw new KernelError('content/invalid-shape', 'content could not be read (an accessor threw)', {})
		}

		// HB-507 addendum 3: defineProperty, not assignment —
		// an own '__proto__' key assigned with copy[key] =
		// set the copy's prototype instead of landing as an
		// own property, silently dropping the key.
		Object.defineProperty(copy, key, {
			value: snapshotPlainValue(fieldValue, seen, depth + 1, budget),
			enumerable: true,
			writable: true,
			configurable: true
		})
	}

	return copy
}

export interface BuildOutgoingOptions {
	/** Fixed 32-byte secret, stamped verbatim. Callers supply it for tests and for poll creation (secret = poll encKey). Generated when a biz-required kind has none. */
	messageSecret?: Uint8Array
	viewOnce?: ViewOnceVersion
	aiLabel?: boolean
	/** Forces the <biz> requirement (and therefore a secret stamp) for any kind. */
	secureMetaServiceLabel?: boolean
	/** Wraps the built message in the ephemeral (disappearing-message) wrapper (HB-697). */
	ephemeral?: boolean
	/**
	 * Legacy interactive handling: `true` keeps a legacy buttons/list shape verbatim.
	 * `false` converts it to the equivalent native-flow interactive card before encoding.
	 * Unset preserves the shape — the shared builder never rewrites what the caller
	 * built unless asked; the send path passes `false` by default (see the catalog
	 * entry for the legacy-to-native conversion).
	 */
	legacyInteractive?: boolean
	/**
	 * Reconciles PN<->LID mentions before encoding (FIX303-EXT F1). Absent means
	 * mentions pass through untouched. Any reconciler fault is fail-open: the
	 * message is sent as-is instead of failing the send.
	 */
	mentionReconciler?: MentionReconciler
	/** Chat the message is addressed to; the reconciler uses it for the group-participant refresh. */
	chatJid?: string
	/** Target form for reconciled mentions: 'pn' (default), 'lid', or 'keep' (leave mentions untouched). */
	mentionFormat?: MentionFormat
	/**
	 * Caller-allowed media hosts beyond the built-in allowlist
	 * (HB-878 addendum 26): the same facet the proto encoder
	 * accepts, forwarded so media uploaded to a custom host
	 * can be sent through this builder instead of being
	 * refused as an invalid locator.
	 */
	allowedMediaHosts?: readonly string[]
	/** Message association stamped into the message context (HB-1049 addendum 3): generate and relay carry the same association, so the pairing survives a rebuild. */
	association?: MessageAssociationInput
	/** Group status mark (HB-795 addenda 87/89): equivalent to the content-level `groupStatus` mark — the wrapper/flag encode and the `is_group_status` stanza meta follow it. */
	groupStatus?: boolean
}

/**
 * The ONE predicate for "building this kind stamps a messageSecret"
 * (HB-634 addendum 1): a biz-required kind, any kind under the
 * secure-meta label, or the rich tag card. Send-side secret pinning
 * must consult exactly this predicate — when the pinning condition
 * in MessagesService.send was a hand-copied subset, the richTagCard
 * kind (added after the pinning fix) diverged and retries re-stamped
 * a fresh secret per attempt under a pinned id.
 */
export const kindStampsMessageSecret = (kind: string, secureMetaServiceLabel?: boolean): boolean =>
	BIZ_REQUIRED_KINDS_INTERNAL.has(kind) ||
	secureMetaServiceLabel === true ||
	kind === 'richTagCard' ||
	// HB-1082: the status-mention notice always carries a
	// stamped messageSecret (the recorded notice shape),
	// like the rich tag card's envelope stamp.
	kind === 'statusMention'

/**
 * The kind a content value encodes as on the wire (HB-743
 * addendum 2): a forward wrapper delegates to its inner
 * shape, so obligations judged by kind — the <biz>
 * companion, the secret stamp, PN-only addressing — must
 * unwrap the forward chain (bounded, guarded reads) and
 * judge the inner kind. An unreadable wrapper answers its
 * raw kind and lets the encoder refuse it structurally.
 */
export const effectiveContentKindOf = (content: ContentInput): string => {
	let current: unknown = content
	for (let depth = 0; depth <= 32; depth += 1) {
		// fix2489 (HB-743 addendum 1): content carrying
		// definitive failure fields — the outer record, a
		// forward wrapper, or the inner content — is a
		// content read marked failed; it answers the
		// unknown kind, never the kind beside the refusal,
		// so no secret stamp or biz obligation is judged
		// from refused material.
		if (hasDefinitiveFailureFields(current)) {
			return 'unknown'
		}

		if (current === null || typeof current !== 'object' || isArrayValue(current)) {
			return contentKindOf(content)
		}

		const kind = contentKindOf(current as ContentInput)
		if (kind !== 'forward') {
			return kind
		}

		let inner: unknown
		try {
			const forward = (current as Record<string, unknown>)['forward']
			if (hasDefinitiveFailureFields(forward)) {
				return 'unknown'
			}

			inner =
				forward !== null && typeof forward === 'object' && !isArrayValue(forward)
					? (forward as Record<string, unknown>)['content']
					: undefined
		} catch {
			return kind
		}

		if (inner === undefined) {
			return kind
		}

		if (hasDefinitiveFailureFields(inner)) {
			return 'unknown'
		}

		current = inner
	}

	return 'forward'
}

/** True when building this content stamps a messageSecret, judged by its effective kind (HB-743 addendum 2) — the content-level form of kindStampsMessageSecret for send-side pinning. */
export const contentStampsMessageSecret = (content: ContentInput, secureMetaServiceLabel?: boolean): boolean => {
	try {
		const kind = effectiveContentKindOf(content)
		// fix2489 (HB-743 addendum 1): the unknown kind is
		// refused material — it stamps nothing, not even
		// under the secure-meta label.
		return kind !== 'unknown' && kindStampsMessageSecret(kind, secureMetaServiceLabel)
	} catch {
		return false
	}
}

export interface BuildOutgoingResult {
	protoBytes: Uint8Array
	requiresBiz: boolean
	/**
	 * The content the proto bytes were actually built from, after the
	 * send-path shims (HB-743 addendum 1): a legacy buttons/list value
	 * converts to the interactive card inside this builder, so any
	 * sibling the caller derives from the content — the <biz>
	 * companion above all — must read this shape, never the
	 * pre-conversion input, or the stanza describes a card its proto
	 * does not carry.
	 */
	effectiveContent: ContentInput
	/** Present exactly when a secret was stamped into the proto. */
	messageSecret?: Uint8Array
	/**
	 * Stanza meta companion the send path attaches beside
	 * the encrypted/plaintext child (HB-1052 addendum 2 /
	 * HB-1082): the member-tag meta for a memberLabel
	 * build, the status-mention meta for a statusMention
	 * notice. Present exactly for those kinds.
	 */
	metaNode?: BinaryNode
}

/**
 * The member-tag stanza meta (HB-1052 addendum 2):
 * <meta tag_reason="user_update|user_delete"
 * appdata="member_tag"/> — the node whose fan-out the
 * receive side parses as the member_tag notification.
 * An empty label is the deletion form.
 */
const unwrapForwardContent = (content: ContentInput): ContentInput | undefined => {
	try {
		let current: unknown = content
		for (let depth = 0; depth <= 32; depth += 1) {
			if (current === null || typeof current !== 'object' || isArrayValue(current)) {
				return undefined
			}

			if (contentKindOf(current as ContentInput) !== 'forward') {
				return current as ContentInput
			}

			current = ((current as Record<string, unknown>)['forward'] as Record<string, unknown> | undefined)?.['content']
		}

		return undefined
	} catch {
		return undefined
	}
}

export const buildMemberLabelMetaNode = (content: ContentInput): BinaryNode | undefined => {
	// fix2439 (HB-1052 addendum 4): content carrying
	// definitive failure fields is a content read marked
	// failed — building its member-tag meta fanned out a
	// label the caller declared unread. It takes the same
	// no-meta answer an error-only content earns, at the
	// outer, unwrapped and memberLabel layers alike.
	if (hasDefinitiveFailureFields(content)) {
		return undefined
	}

	const unwrapped = unwrapForwardContent(content)
	if (unwrapped === undefined || hasDefinitiveFailureFields(unwrapped) || effectiveContentKindOf(unwrapped) !== 'memberLabel') {
		return undefined
	}

	let label: unknown
	try {
		const memberLabel = (unwrapped as Record<string, unknown>)['memberLabel']
		if (hasDefinitiveFailureFields(memberLabel)) {
			return undefined
		}

		label = (memberLabel as Record<string, unknown> | undefined)?.['label']
	} catch {
		return undefined
	}

	return {
		tag: MEMBER_TAG_META_TAG,
		attrs: {
			[MEMBER_TAG_REASON_ATTR]: label === '' ? MEMBER_TAG_REASON_DELETE : MEMBER_TAG_REASON_UPDATE,
			[MEMBER_TAG_APPDATA_ATTR]: MEMBER_TAG_APPDATA_VALUE
		},
		content: []
	}
}

/** The status-mention notice stanza meta (HB-1082): is_status_mention, or is_group_status_mention for a group target. */
export const buildStatusMentionMetaNode = (group: boolean): BinaryNode => ({
	tag: STATUS_MENTION_META_TAG,
	attrs: { [group ? GROUP_STATUS_MENTION_ATTR : STATUS_MENTION_ATTR]: 'true' },
	content: []
})

/** The group-status stanza meta (HB-795 addendum 87): <meta is_group_status="true"/>, carried by wrapped posts and unwrapped add-ons alike. */
export const buildGroupStatusMetaNode = (): BinaryNode => ({
	tag: 'meta',
	attrs: { is_group_status: 'true' },
	content: []
})

/**
 * Merge the group-status mark into a build's meta companion
 * (HB-795 addendum 89): one stanza carries one meta node in
 * this layer, so a member-tag or status-mention meta gains
 * the `is_group_status` attribute instead of a second node
 * shadowing it.
 */
const withGroupStatusMeta = (metaNode: BinaryNode | undefined): BinaryNode =>
	metaNode === undefined
		? buildGroupStatusMetaNode()
		: { ...metaNode, attrs: { ...metaNode.attrs, is_group_status: 'true' } }

/**
 * The mentioned-users meta the status relay carries
 * (HB-1082): <meta><mentioned_users><to jid/>…</…></meta>
 * naming the explicitly mentioned users and groups.
 * Bounded and address-validated like every send gate:
 * a mention names a user or group chat address.
 *
 * HB-858 addendum 28 (fix1682): the send-gate parity is
 * the digit binding, not the address class alone — the
 * class-only check admitted the ghost spellings the send
 * gate refuses (user 0, digit segments past the
 * significant-digit cap, devices past the keyable range,
 * three-segment and device-suffixed groups), and the
 * verbatim dedupe split one account stated hosted and
 * plain into two targets. A mention now binds like a
 * send target (non-zero capped segments, a keyable user
 * device, a group of at most two segments on device 0,
 * the caller-string entry cap), dedupes on the folded
 * canonical identity, and emits the first canonical
 * spelling.
 */
const MAX_STATUS_MENTION_ENTRY_LENGTH = 256

const canonicalMentionSegment = (segment: string): string | undefined => {
	if (!/^\d+$/.test(segment)) {
		return undefined
	}

	const canonical = segment.replace(/^0+(?=\d)/, '')
	return /^(?:0|[1-9][0-9]{0,31})$/.test(canonical) && canonical !== '0' ? canonical : undefined
}

export const buildStatusMentionedUsersNode = (mentions: readonly string[]): BinaryNode => {
	// fix2366 (HB-1082 addendum 10): a mentions array carrying
	// the definitive failure fields is a mentions read marked
	// failed — building the meta from it named targets the
	// caller declared unread. It takes the same
	// invalid-status-mention verdict as a malformed array.
	if (hasDefinitiveFailureFields(mentions)) {
		throw new KernelError('content/invalid-status-mention', 'a status mentions array carrying definitive failure fields cannot be built', {})
	}

	if (!isArrayValue(mentions) || mentions.length === 0 || mentions.length > 256) {
		throw new KernelError('content/invalid-status-mention', 'a status mention needs 1..256 mentioned addresses', {})
	}

	const seen = new Set<string>()
	const targets: BinaryNode[] = []
	for (const mention of mentions) {
		const kind = typeof mention === 'string' ? classifyAddress(mention) : 'other'
		const parsed = typeof mention === 'string' ? parseJid(mention) : undefined
		if (
			typeof mention !== 'string' ||
			mention.length > MAX_STATUS_MENTION_ENTRY_LENGTH ||
			parsed === undefined ||
			(kind !== 'user-pn' && kind !== 'user-lid' && kind !== 'group')
		) {
			throw new KernelError('content/invalid-status-mention', 'every status mention must name a user or group address', {})
		}

		const segments = parsed.user.split('-')
		const canonicalSegments = segments.map(canonicalMentionSegment)
		const device = parsed.device ?? 0
		if (
			canonicalSegments.some((segment) => segment === undefined) ||
			(kind === 'group' ? segments.length > 2 || device !== 0 : segments.length !== 1 || device > 255)
		) {
			throw new KernelError('content/invalid-status-mention', 'every status mention must name a user or group address', {})
		}

		const canonicalUser = canonicalSegments.join('-')
		const dedupeKey = `${canonicalUser}@${foldedUserServer(parsed.server)}`
		if (!seen.has(dedupeKey)) {
			seen.add(dedupeKey)
			const spelling = `${canonicalUser}${device > 0 ? `:${device}` : ''}@${parsed.server}`
			targets.push({ tag: 'to', attrs: { jid: spelling }, content: [] })
		}
	}

	return { tag: STATUS_MENTION_META_TAG, attrs: {}, content: [{ tag: STATUS_MENTIONED_USERS_TAG, attrs: {}, content: targets }] }
}

/**
 * Whether a value carries the definitive failure fields —
 * acknowledged false, or a non-empty error — beside its
 * material (fix2203). Local copy of the messages-service
 * judgement: this builder must not import that service.
 * A throwing accessor is a failure verdict. fix2440
 * (HB-1004 addendum 403): a callable carrier (an identity
 * lookup, a refresh or clock slot) is judged like any
 * other material. fix2488/fix2489 (HB-1004 addendum 405 /
 * HB-743 addendum 1): the judgement takes the canonical
 * form — a non-empty errors field refuses too, and the
 * empty spellings (error 0, an empty error list) stay
 * lawful at every caller in this file.
 */
const hasDefinitiveFailureFields = (value: unknown): boolean => {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
		return false
	}

	try {
		const record = value as { acknowledged?: unknown; error?: unknown; errors?: unknown }
		if (record.acknowledged === false) {
			return true
		}

		const isRefusal = (field: unknown): boolean =>
			field !== undefined && field !== null && field !== false && field !== 0 && field !== '' && !(Array.isArray(field) && field.length === 0)
		return isRefusal(record.error) || isRefusal(record.errors)
	} catch {
		return true
	}
}

const validateSecret = (secret: unknown): Uint8Array => {
	// fix2203 (HB-502 addendum 1): secret bytes carrying the
	// definitive failure fields are a secret read marked
	// failed — stamping them planted refused material in the
	// sent record. They take the same
	// invalid-message-secret verdict as a malformed secret.
	if (hasDefinitiveFailureFields(secret)) {
		throw new KernelError('content/invalid-message-secret', 'a message secret carrying definitive failure fields cannot be stamped', {
			length: isBytes(secret) ? trueByteLength(secret) : -1
		})
	}
	// HB-1004 addendum 244: the shape probe is the guarded
	// isBytes — a bare instanceof throws afresh on a
	// revoked proxy, replacing this structured refusal
	// with a raw TypeError.
	if (!isBytes(secret) || trueByteLength(secret) !== 32) {
		throw new KernelError('content/invalid-message-secret', 'a message secret must be a 32-byte Uint8Array', {
			length: isBytes(secret) ? trueByteLength(secret) : -1
		})
	}

	// A copy, so a shadowed length cannot ride into the proto
	// stamp's length prefix while the bytes carry the real size.
	return new Uint8Array(secret)
}

/**
 * The one shared builder. Biz-required kinds (and any kind under the
 * secure-meta label) always leave with a 32-byte messageSecret stamped;
 * other kinds are stamped only when the caller supplies a secret. The
 * rich tag card (HB-604) is the one exception: its recorded envelope
 * carries no <biz> node, so it is not biz-required, but it must never
 * leave without a stamped secret either — the gap the recorded
 * implementations of this card are known for.
 */
export const buildOutgoing = (content: ContentInput, options: BuildOutgoingOptions = {}): BuildOutgoingResult => {
	// The `= {}` default only covers undefined: a null (or otherwise
	// non-object) options value from a JS host would dereference
	// into a raw TypeError below (sweep fix, rich).
	if (!options || typeof options !== 'object' || isArrayValue(options)) {
		throw new KernelError('content/invalid-options', 'buildOutgoing options must be an object when supplied', {
			received: options === null ? 'null' : isArrayValue(options) ? 'array' : typeof options
		})
	}

	// fix2365 (HB-502 addendum 2): options carrying the
	// definitive failure fields are an options read marked
	// failed — building under them shipped a message whose
	// build options the caller declared unread. They take
	// the same invalid-options verdict as malformed options.
	if (hasDefinitiveFailureFields(options)) {
		throw new KernelError('content/invalid-options', 'buildOutgoing options carrying definitive failure fields cannot be used', {})
	}

	// Snapshot every option exactly once (HB-1004 addendum 28 /
	// HB-960 addendum 3): a getter-backed options object used to
	// answer the requiresBiz read with true and the secret-stamp
	// read with false, and a non-boolean legacyInteractive was
	// silently read as "keep legacy" here while send() converted.
	let legacyInteractive: unknown
	let mentionReconciler: BuildOutgoingOptions['mentionReconciler']
	let chatJid: BuildOutgoingOptions['chatJid']
	let mentionFormat: BuildOutgoingOptions['mentionFormat']
	let secureMetaServiceLabel: unknown
	let suppliedSecret: BuildOutgoingOptions['messageSecret']
	let viewOnce: BuildOutgoingOptions['viewOnce']
	let aiLabel: unknown
	let ephemeral: unknown
	let allowedMediaHosts: BuildOutgoingOptions['allowedMediaHosts']
	let association: BuildOutgoingOptions['association']
	let groupStatusOpt: unknown
	try {
		legacyInteractive = options.legacyInteractive
		mentionReconciler = options.mentionReconciler
		chatJid = options.chatJid
		mentionFormat = options.mentionFormat
		secureMetaServiceLabel = options.secureMetaServiceLabel
		suppliedSecret = options.messageSecret
		viewOnce = options.viewOnce
		aiLabel = options.aiLabel
		ephemeral = options.ephemeral
		allowedMediaHosts = options.allowedMediaHosts
		association = options.association
		groupStatusOpt = options.groupStatus
	} catch {
		throw new KernelError('content/invalid-options', 'buildOutgoing options could not be read (an accessor threw)', {})
	}
	for (const [name, value] of [
		['legacyInteractive', legacyInteractive],
		['secureMetaServiceLabel', secureMetaServiceLabel],
		['aiLabel', aiLabel],
		['ephemeral', ephemeral],
		['groupStatus', groupStatusOpt]
	] as const) {
		if (value !== undefined && typeof value !== 'boolean') {
			throw new KernelError('content/invalid-options', `buildOutgoing option ${name} must be a boolean when supplied`, {
				option: name,
				optionType: typeof value
			})
		}
	}

	// Send-path shims, in order: a legacy shape is converted first so its
	// mentions ride the converted card, then mentions are reconciled.
	// Builders and relay pass legacyInteractive: true and no reconciler, so
	// a constructed or relayed shape is never rewritten behind the caller.
	let effective = content
	if (legacyInteractive === false) {
		try {
			effective = convertLegacyInteractive(content)
		} catch (error) {
			// HB-1004 addendum 300: the conversion reads the
			// caller's content before the encoder's pinned
			// boundary — a throwing accessor there escaped
			// buildOutgoing raw. Structured verdicts pass
			// through; anything else is the unreadable-
			// content refusal.
			if (isKernelErrorValue(error)) {
				throw error
			}

			throw new KernelError('content/invalid-content', 'content could not be read (an accessor threw)', {})
		}
	}

	if (mentionReconciler !== undefined) {
		try {
			const reconciled: unknown = mentionReconciler.reconcile(effective, chatJid, mentionFormat ?? 'pn')
			// HB-1004 addendum 308: a host reconciler answering
			// a thenable (an async reconcile) used to become
			// the effective content — contentKindOf refused
			// it structurally instead of the documented
			// fail-open, and the thenable's rejection was
			// orphaned. Adopt the thenable so its rejection
			// is observed, and treat any non-record answer
			// as the reconciler fault fail-open covers: the
			// message leaves as the caller supplied it.
			let reconciledThenable = false
			try {
				reconciledThenable =
					reconciled !== null &&
					(typeof reconciled === 'object' || typeof reconciled === 'function') &&
					typeof (reconciled as { then?: unknown }).then === 'function'
			} catch {
				reconciledThenable = false
			}

			if (reconciledThenable) {
				settleThenable(reconciled as PromiseLike<unknown>)
			} else if (typeof reconciled === 'object' && reconciled !== null && !isArrayValue(reconciled)) {
				effective = reconciled as ContentInput
			}
		} catch (error) {
			// HB-960 addendum 4: the structured invalid-format
			// verdict is a caller error, not a reconciler fault —
			// swallowing it shipped mentions in a form the caller
			// never asked for. It propagates; host faults below
			// stay fail-open.
			if (isKernelErrorValue(error) && error.code === 'content/invalid-mention-format') {
				throw error
			}

			// Fail-open: a reconciler fault must never fail a send — the
			// message leaves with its mentions as the caller supplied them.
		}
	}

	// HB-743 addendum 2: the biz/secret obligations follow
	// the EFFECTIVE kind — a forward wrapper encodes its
	// inner shape on the wire, so a forwarded interactive
	// card owes the same <biz> companion and secret stamp
	// the direct card owes. Judging the raw 'forward' kind
	// shipped it without either.
	const kind = effectiveContentKindOf(effective)
	if (kind === 'memberLabel') {
		// HB-1052 addendum 3 (fix1586): pin the memberLabel
		// build's content before the encode — the meta
		// companion below used to re-read the caller's
		// label after buildMessageProto read it, so a
		// swapping getter shipped a proto installing one
		// label beside a meta deleting it. The encode, the
		// meta and the reported effectiveContent now all
		// read this one snapshot.
		effective = snapshotPlainValue(effective) as ContentInput
	}

	const requiresBiz = BIZ_REQUIRED_KINDS_INTERNAL.has(kind) || secureMetaServiceLabel === true
	let secret = suppliedSecret
	if (secret !== undefined) {
		secret = validateSecret(secret)
	} else if (kindStampsMessageSecret(kind, secureMetaServiceLabel as boolean | undefined)) {
		secret = new Uint8Array(randomBytes(32))
	}

	const protoBytes = buildMessageProto(effective, {
		...(allowedMediaHosts !== undefined ? { allowedMediaHosts } : {}),
		...(association !== undefined ? { association } : {}),
		...(secret !== undefined ? { messageSecret: secret } : {}),
		...(viewOnce !== undefined ? { viewOnce } : {}),
		...(aiLabel !== undefined ? { aiLabel: aiLabel as boolean } : {}),
		...(ephemeral !== undefined ? { ephemeral: ephemeral as boolean } : {}),
		...(groupStatusOpt !== undefined ? { groupStatus: groupStatusOpt as boolean } : {})
	})
	const result: BuildOutgoingResult = { protoBytes, requiresBiz, effectiveContent: effective }
	if (kind === 'memberLabel') {
		const metaNode = buildMemberLabelMetaNode(effective)
		if (metaNode !== undefined) {
			result.metaNode = metaNode
		}
	} else if (kind === 'statusMention') {
		const unwrapped = unwrapForwardContent(effective)
		let group = false
		try {
			group =
				unwrapped !== undefined &&
				((unwrapped as Record<string, unknown>)['statusMention'] as Record<string, unknown> | undefined)?.['group'] === true
		} catch {
			group = false
		}

		result.metaNode = buildStatusMentionMetaNode(group)
	}

	// HB-795 addenda 87/89: a group-status build carries the
	// is_group_status stanza meta — merged into the kind's
	// own meta companion when one exists, standalone
	// otherwise. The mark is the option's or the content's,
	// judged through forward layers like the encoder's.
	if (groupStatusOpt === true || groupStatusOf(effective)) {
		result.metaNode = withGroupStatusMeta(result.metaNode)
	}

	if (secret !== undefined) {
		// HB-1004 add. 55: a copy, not the caller's live array —
		// mutating the supplied secret after the build used to
		// rewrite the secret this result reports as stamped,
		// while the proto bytes carry the original.
		result.messageSecret = new Uint8Array(secret)
	}

	return result
}

/**
 * Relay path: an existing proto is parsed and rebuilt through the same
 * builder, so a relayed interactive message gains exactly the <biz>
 * requirement and secret stamp a generated one carries. An existing
 * stamp is preserved unless the caller supplies a replacement.
 */
export const relayOutgoing = (existingProtoBytes: Uint8Array, options: BuildOutgoingOptions = {}): BuildOutgoingResult => {
	// Same options guard as buildOutgoing (sweep fix, rich).
	if (!options || typeof options !== 'object' || isArrayValue(options)) {
		throw new KernelError('content/invalid-options', 'relayOutgoing options must be an object when supplied', {
			received: options === null ? 'null' : isArrayValue(options) ? 'array' : typeof options
		})
	}

	// fix2365 (HB-502 addendum 2): the relay judgement mirrors
	// the builder's — definitive options refuse
	// invalid-options, and definitive proto bytes refuse the
	// parser's empty-message verdict an error-only value
	// already earns, instead of relaying material the caller
	// declared unread.
	if (hasDefinitiveFailureFields(options)) {
		throw new KernelError('content/invalid-options', 'relayOutgoing options carrying definitive failure fields cannot be used', {})
	}

	if (hasDefinitiveFailureFields(existingProtoBytes)) {
		throw new KernelError('content/empty-message', 'message proto bytes carrying definitive failure fields cannot be relayed', {})
	}

	const parsed = parseMessageProto(existingProtoBytes)
	const merged: BuildOutgoingOptions = {}
	let secret: BuildOutgoingOptions['messageSecret']
	let viewOnceOpt: BuildOutgoingOptions['viewOnce']
	let aiLabelOpt: BuildOutgoingOptions['aiLabel']
	let ephemeralOpt: BuildOutgoingOptions['ephemeral']
	let secureMetaOpt: BuildOutgoingOptions['secureMetaServiceLabel']
	let mentionReconcilerOpt: BuildOutgoingOptions['mentionReconciler']
	let chatJidOpt: BuildOutgoingOptions['chatJid']
	let mentionFormatOpt: BuildOutgoingOptions['mentionFormat']
	let allowedMediaHostsOpt: BuildOutgoingOptions['allowedMediaHosts']
	let associationOpt: BuildOutgoingOptions['association']
	let groupStatusRelayOpt: BuildOutgoingOptions['groupStatus']
	try {
		secret = options.messageSecret ?? parsed.messageSecret
		viewOnceOpt = options.viewOnce ?? parsed.viewOnce
		aiLabelOpt = options.aiLabel ?? parsed.aiLabel
		ephemeralOpt = options.ephemeral ?? parsed.ephemeral
		secureMetaOpt = options.secureMetaServiceLabel
		// HB-745 addendum 1: the mention facet of
		// BuildOutgoingOptions rides the relay like every
		// other option — it used to be accepted by the type
		// and silently dropped, so a relayed message never
		// reconciled mentions the generate path would have
		// rewritten (invariant D parity break).
		mentionReconcilerOpt = options.mentionReconciler
		chatJidOpt = options.chatJid
		mentionFormatOpt = options.mentionFormat
		allowedMediaHostsOpt = options.allowedMediaHosts
		associationOpt = options.association
		groupStatusRelayOpt = options.groupStatus
	} catch {
		throw new KernelError('content/invalid-options', 'relayOutgoing options could not be read (an accessor threw)', {})
	}

	if (mentionReconcilerOpt !== undefined) {
		merged.mentionReconciler = mentionReconcilerOpt
	}

	if (chatJidOpt !== undefined) {
		merged.chatJid = chatJidOpt
	}

	if (mentionFormatOpt !== undefined) {
		merged.mentionFormat = mentionFormatOpt
	}

	if (allowedMediaHostsOpt !== undefined) {
		merged.allowedMediaHosts = allowedMediaHostsOpt
	}

	// HB-1049 addendum 3: the association rides the relay
	// like the secret stamp — a caller-supplied one wins,
	// else the parsed message's own association rebuilds,
	// so a relayed motion-photo child keeps its parent.
	// HB-795 addenda 87/89: the group status mark rides the
	// relay like the ephemeral wrapper — a caller-supplied
	// verdict wins, else the parsed mark rebuilds the
	// wrapper and the stanza meta.
	if (groupStatusRelayOpt !== undefined) {
		merged.groupStatus = groupStatusRelayOpt
	} else if (parsed.groupStatus === true) {
		merged.groupStatus = true
	}

	if (associationOpt !== undefined) {
		merged.association = associationOpt
	} else if (parsed.association !== undefined) {
		merged.association = {
			type: parsed.association.associationType,
			parent: parsed.association.parentMessageKey,
			...(parsed.association.messageIndex !== undefined ? { messageIndex: parsed.association.messageIndex } : {})
		}
	}
	if (secret !== undefined) {
		merged.messageSecret = secret
	}

	const viewOnce = viewOnceOpt
	if (viewOnce !== undefined) {
		merged.viewOnce = viewOnce
	}

	const aiLabel = aiLabelOpt
	if (aiLabel !== undefined) {
		merged.aiLabel = aiLabel
	}

	// The ephemeral wrapper is envelope, like the view-once wrapper
	// (HB-697 addendum 1): a relayed disappearing-chat message keeps
	// its wrapper instead of throwing in the parser or silently
	// losing the disappearing semantics on the rebuild.
	const ephemeral = ephemeralOpt
	if (ephemeral !== undefined) {
		merged.ephemeral = ephemeral
	}

	const secureMetaServiceLabel = secureMetaOpt
	if (secureMetaServiceLabel !== undefined) {
		merged.secureMetaServiceLabel = secureMetaServiceLabel
	} else if (parsed.secureMetaServiceLabel === true) {
		// The label is not a proto field, but the parser recovers it by
		// inference from the stamp it forced (see message-proto.ts): a
		// relay of a labelled message rebuilds the <biz> requirement
		// and the stamp instead of silently dropping the label.
		merged.secureMetaServiceLabel = true
	}

	// Relay preserves the shape it was given: a relayed legacy buttons/list
	// message stays legacy (conversion is a send-path decision for freshly
	// built content), unless the caller explicitly asks to convert it.
	try {
		merged.legacyInteractive = options.legacyInteractive ?? true
	} catch {
		throw new KernelError('content/invalid-options', 'relayOutgoing options could not be read (an accessor threw)', {})
	}

	// The forwarding context rides the rebuild through the one
	// generate path that stamps it (HB-653 / SCAN-M1): parse now
	// recovers it onto the ParsedMessage for every shape, and relay
	// re-wraps the content in the `forward` form so the rebuilt
	// bytes carry the same context fields the original arrived
	// with. Before, relay rebuilt from the bare content and the
	// context was dropped for every shape.
	const relayContent: ContentInput =
		parsed.forwarded === true
			? {
					forward: {
						content: parsed.content,
						...(parsed.forwardingScore !== undefined ? { score: parsed.forwardingScore } : {})
					}
				}
			: parsed.content

	return buildOutgoing(relayContent, merged)
}

/** Content kinds that carry a media message (the recorded D-1506-A spoiler scope: image/video/audio/document/sticker, ptv rides the video kind). */
const MEDIA_CONTENT_KINDS: ReadonlySet<string> = new Set(['image', 'video', 'audio', 'document', 'sticker'])

/**
 * Mark a media content value as spoiler (D-1506-A): returns a NEW
 * content object whose media input carries `spoiler: true` — the
 * object-level form of the recorded `contextInfo.isSpoiler` flag.
 * Non-media kinds are refused structurally: the recorded flag lives
 * on media messages only. The flag's byte encoding is PARTIAL (its
 * context field number is recorded nowhere), so a marked value that
 * reaches the byte builder is refused there by name rather than
 * silently unmarked (see spec/content-catalog.md D-1506-A).
 */
export const withMediaSpoiler = (content: ContentInput): ContentInput => {
	const kind = contentKindOf(content)
	if (!MEDIA_CONTENT_KINDS.has(kind)) {
		throw new KernelError('content/not-media', `the spoiler flag applies to media content only, not "${kind}"`, { kind })
	}

	// fix2439: media content carrying definitive failure
	// fields is a content read marked failed — marking it
	// spoiler copied the definitive field into the marked
	// value. The invalid-content verdict an error-only
	// content earns, at the content and inner layers.
	if (hasDefinitiveFailureFields(content)) {
		throw new KernelError('content/invalid-content', 'media content carrying definitive failure fields cannot be marked spoiler', { kind })
	}

	// HB-1004 addendum 152: the inner read is guarded — a
	// throwing slot getter escaped raw instead of a structured
	// content verdict.
	let inner: Record<string, unknown>
	try {
		inner = (content as Record<string, unknown>)[kind] as Record<string, unknown>
	} catch {
		throw new KernelError('content/invalid-content', `the spoiler flag needs a readable "${kind}" media value`, { kind })
	}

	if (hasDefinitiveFailureFields(inner)) {
		throw new KernelError('content/invalid-content', `the "${kind}" media value carrying definitive failure fields cannot be marked spoiler`, { kind })
	}

	// HB-1004 addendum 198: the spread itself is guarded —
	// an enumerable getter on the inner record threw raw
	// out of the spread, past the slot guard above.
	try {
		return { [kind]: { ...inner, spoiler: true } } as ContentInput
	} catch {
		throw new KernelError('content/invalid-content', `the spoiler flag needs a readable "${kind}" media value`, { kind })
	}
}

/** True when a media content value carries the spoiler mark (D-1506-A). */
export const mediaSpoilerOf = (content: ContentInput): boolean => {
	const kind = contentKindOf(content)
	if (!MEDIA_CONTENT_KINDS.has(kind)) {
		return false
	}

	// HB-929: a null/undefined/non-record inner media value derefed
	// into a raw TypeError. An unreadable shape carries no spoiler
	// mark, so it answers false — the same tolerance
	// withMediaSpoiler shows the same shape (it spreads it into an
	// empty record instead of throwing).
	// HB-1004 addendum 152: the inner and flag reads are
	// guarded too — a throwing spoiler getter escaped raw
	// from this predicate; an unreadable mark is no mark.
	let inner: unknown
	try {
		inner = (content as Record<string, unknown>)[kind]
	} catch {
		return false
	}

	if (!isRecord(inner)) {
		return false
	}

	try {
		return inner['spoiler'] === true
	} catch {
		return false
	}
}

/**
 * Mark a content value as a group status (D-2387-A, HB-795
 * addenda 87/89): returns a NEW content object carrying
 * `groupStatus: true` — inside the shape input, or at the
 * content root beside the string (text) slot, whose root
 * facets are the shape's contextual fields. The byte
 * builder wraps post shapes in Message field 103 with
 * ContextInfo field 66 on the inner message and leaves
 * add-on shapes unwrapped; the stanza meta rides
 * buildOutgoing (see spec/content-catalog.md D-2387-A).
 */
export const withGroupStatus = (content: ContentInput): ContentInput => {
	const kind = contentKindOf(content)
	// fix2439: content carrying definitive failure fields
	// is a content read marked failed — marking it a group
	// status copied the definitive field into the marked
	// value. The invalid-group-status verdict of this
	// surface, at the content and inner layers.
	if (hasDefinitiveFailureFields(content)) {
		throw new KernelError('content/invalid-group-status', 'content carrying definitive failure fields cannot be marked a group status', { kind })
	}

	if (kind === 'text') {
		let text: unknown
		try {
			text = (content as Record<string, unknown>)['text']
		} catch {
			throw new KernelError('content/invalid-group-status', 'the group status flag needs a readable "text" content value', { kind })
		}

		if (typeof text !== 'string') {
			throw new KernelError('content/invalid-group-status', 'the group status flag needs a text string value', { kind })
		}

		return { text, groupStatus: true } as ContentInput
	}
	// HB-1004 addendum 152: the inner read is guarded, as on
	// the spoiler surface above — a throwing slot getter is
	// this structured verdict, never a raw escape.
	let inner: unknown
	try {
		inner = (content as Record<string, unknown>)[kind]
	} catch {
		throw new KernelError('content/invalid-group-status', `the group status flag needs a readable "${kind}" content value`, { kind })
	}

	if (hasDefinitiveFailureFields(inner)) {
		throw new KernelError('content/invalid-group-status', `the "${kind}" content value carrying definitive failure fields cannot be marked a group status`, { kind })
	}

	if (!isRecord(inner)) {
		throw new KernelError('content/invalid-group-status', `the group status flag needs a content input object, not "${kind}" with a non-object value`, { kind })
	}

	// HB-1004 addendum 198: the spread itself is guarded,
	// as on the spoiler surface above — an enumerable
	// getter on the inner record threw raw out of it.
	try {
		return { [kind]: { ...(inner as Record<string, unknown>), groupStatus: true } } as ContentInput
	} catch {
		throw new KernelError('content/invalid-group-status', `the group status flag needs a readable "${kind}" content value`, { kind })
	}
}

/** True when a content value carries the group status mark (D-2387-A), at any forward layer (HB-795 addendum 89). */
export const groupStatusOf = (content: ContentInput): boolean => {
	let current: unknown = content
	for (let depth = 0; depth <= 32; depth += 1) {
		if (current === null || typeof current !== 'object' || isArrayValue(current)) {
			return false
		}

		let kind: string
		try {
			kind = contentKindOf(current as ContentInput)
		} catch {
			return false
		}

		// HB-1004 addendum 152: guarded reads, as on the spoiler
		// predicate — an unreadable mark is no mark.
		let inner: unknown
		try {
			inner = (current as Record<string, unknown>)[kind]
		} catch {
			return false
		}

		try {
			const marked =
				typeof inner === 'string'
					? (current as Record<string, unknown>)['groupStatus'] === true
					: isRecord(inner) && inner['groupStatus'] === true
			if (marked) {
				return true
			}
		} catch {
			return false
		}

		if (kind !== 'forward' || !isRecord(inner)) {
			return false
		}

		try {
			current = inner['content']
		} catch {
			return false
		}
	}

	return false
}

export interface AddressAssertOptions {
	/** The peer's alternate address form, when the caller knows it. */
	alternateAddress?: string
	/** Explicit recorded exception to the PN-only rule (pipeline spec Bagian 9). */
	allowLidWhenPnUnknown?: boolean
	/** Identity map used to discover the PN form of a LID address when no alternate was supplied. */
	identity?: IdentityMap
}

/**
 * Addressing gate (pipeline spec Bagian 9): resolves the outbound address
 * for a content kind and throws 'content/address-held' when the decision
 * is held — a PN-only kind whose PN form is unknown must not be sent to
 * the LID form hoping it renders, unless the caller explicitly opted in.
 */
export const assertAddressable = (
	contentKind: string,
	address: string,
	options: AddressAssertOptions = {}
): OutboundAddressDecision => {
	// Same options guard as buildOutgoing (sweep fix, rich).
	if (!options || typeof options !== 'object' || isArrayValue(options)) {
		throw new KernelError('content/invalid-options', 'assertAddressable options must be an object when supplied', {
			received: options === null ? 'null' : isArrayValue(options) ? 'array' : typeof options
		})
	}

	let alternate: string | undefined
	let allowLidWhenPnUnknown: boolean | undefined
	try {
		alternate = options.alternateAddress
		const identity = options.identity
		if (identity !== undefined) {
			reqIdentity(identity)
		}

		if (alternate === undefined && identity !== undefined && typeof address === 'string') {
			// HB-1027 addendum 11: the map call is isolated — a
			// throwing pnFor used to take this catch and surface
			// as a misleading invalid-options refusal. A failing
			// map reads as "no known alternate form" (the
			// identityForm discipline below); the address
			// decision then judges on what is known.
			try {
				alternate = identity.pnFor(address)
			} catch {
				alternate = undefined
			}
		}

		allowLidWhenPnUnknown = options.allowLidWhenPnUnknown
	} catch (error) {
		if (isKernelErrorValue(error)) {
			throw error
		}

		throw new KernelError('content/invalid-options', 'assertAddressable options could not be read (an accessor threw)', {})
	}

	const decision = resolveOutboundAddress({
		contentKind,
		address,
		...(alternate !== undefined ? { alternateAddress: alternate } : {}),
		...(allowLidWhenPnUnknown !== undefined ? { allowLidWhenPnUnknown } : {})
	})
	if (decision.held === true) {
		throw new KernelError(
			'content/address-held',
			`content kind "${contentKind}" must be addressed to the phone-number form, which is unknown for ${address}; resolve the peer identity or pass allowLidWhenPnUnknown`,
			{ contentKind, address, rule: decision.rule }
		)
	}

	return decision
}

// ---- PN<->LID mention reconciliation (FIX303-EXT F1) ---------------------------------------
// A mention is only rendered when the digits written in the text agree with
// the JID in the mention list. When the text uses the phone number and the
// list the LID (or the reverse) the recipient sees long bare numbers or
// empty mentions, so before sending both are rewritten to one chosen form
// ('pn' by default, 'lid' on request, 'keep' to leave mentions alone).
// The mapping comes from the IdentityMap the caller already owns; a person
// with no known alternate form keeps the form the caller supplied, and a
// reconciler fault never fails the send (buildOutgoing sends as-is).
// Plain `{ text }` content carries no mention list, so there is nothing to
// reconcile on it. A forward wrapper is reconciled inside, one level at a
// time, with a depth cap.

/** Target form for reconciled mentions. */
export type MentionFormat = 'pn' | 'lid' | 'keep'

/** @digits in text: 6..20 digits, not preceded by a word character or dot, not followed by a digit. */
const MENTION_TEXT_PATTERN = /(?<![\w.])@(\d{6,20})(?!\d)/g

/** A group is re-read from its participants at most once per ten minutes. */
const GROUP_REFRESH_MIN_MS = 600_000

/** Bound on the per-group refresh throttle (invariant A). */
const MAX_MENTION_REFRESH_GROUPS = 1024

/** Bound on forward-wrapper recursion while reconciling. */
const MAX_MENTION_RECONCILE_DEPTH = 4

/** Mention cap the encoder enforces (HB-982 addendum 21): reconciliation snapshots at most cap+1 entries and refuses past it, instead of scanning a caller-sized list whole before the encoder's cap can bite. */
const MAX_RECONCILE_MENTIONS = 256

/** Digits written as @digits with no other information: long digit strings are LIDs, short ones phone numbers. */
const guessJidFromDigits = (digits: string): string => `${digits}@${digits.length >= 14 ? 'lid' : 's.whatsapp.net'}`

const isRecord = (value: unknown): value is Record<string, unknown> => {
	try {
		return typeof value === 'object' && value !== null && !Array.isArray(value)
	} catch {
		return false
	}
}

const stripMentionDevice = (jid: string): string => {
	const parsed = parseJid(jid)
	if (parsed === undefined) {
		return jid
	}

	return `${parsed.user}@${parsed.server}`
}

/** Text fields per kind whose @digits are aligned with the mention list; kinds absent here carry mentions only. */
const MENTION_TEXT_FIELDS: Readonly<Record<string, readonly string[]>> = {
	text: ['text'],
	extendedText: ['text'],
	image: ['caption'],
	video: ['caption'],
	audio: ['caption'],
	document: ['caption'],
	sticker: ['caption'],
	// HB-740 addendum 1: every encoded display-text field
	// of these kinds rides the scan — a field left out
	// kept its old @digits while the list was rewritten,
	// manufacturing the very mismatch reconciliation
	// exists to remove. List sections/rows and carousel
	// cards are reconciled by the nested passes below.
	interactive: ['bodyText', 'headerTitle', 'headerSubtitle', 'footerText'],
	buttons: ['contentText', 'footerText'],
	list: ['description', 'title', 'footerText'],
	a2ui: ['text']
}

interface MentionPerson {
	/** Canonical key: the device-stripped form the caller supplied (or the guessed form for @digits). */
	key: string
	pn?: string
	lid?: string
}

interface ReconcileOutcome {
	content: ContentInput
	/** True when some person still lacks the alternate form the target format needs — a group refresh may learn it. */
	incomplete: boolean
}

const reqIdentity = (identity: IdentityMap): IdentityMap => {
	// fix2440 (HB-1004 addendum 403): an identity map or
	// lookup slot carrying definitive failure fields is a
	// foundation declared failed — reconciling through it
	// rewrote mentions on a mapping the caller declared
	// unread. The invalid-identity verdict an error-only
	// identity already earns.
	if (hasDefinitiveFailureFields(identity)) {
		throw new KernelError('content/invalid-identity', 'mention reconciliation identity map carrying definitive failure fields cannot be used')
	}

	const candidate = identity as unknown as { pnFor?: unknown; lidFor?: unknown }
	let pnFor: unknown
	let lidFor: unknown
	try {
		pnFor = typeof identity === 'object' && identity !== null ? candidate.pnFor : undefined
		lidFor = typeof identity === 'object' && identity !== null ? candidate.lidFor : undefined
	} catch {
		throw new KernelError('content/invalid-identity', 'mention reconciliation needs an identity map exposing pnFor/lidFor')
	}

	if (typeof identity !== 'object' || identity === null || isArrayValue(identity) || typeof pnFor !== 'function' || typeof lidFor !== 'function') {
		throw new KernelError('content/invalid-identity', 'mention reconciliation needs an identity map exposing pnFor/lidFor')
	}

	if (hasDefinitiveFailureFields(pnFor) || hasDefinitiveFailureFields(lidFor)) {
		throw new KernelError('content/invalid-identity', 'mention reconciliation identity lookup carrying definitive failure fields cannot be used')
	}

	return identity
}

const reqMentionFormat = (format: MentionFormat): MentionFormat => {
	if (format !== 'pn' && format !== 'lid' && format !== 'keep') {
		throw new KernelError('content/invalid-mention-format', `mention format must be "pn", "lid" or "keep", got ${safeStringify(format)}`, {
			format: safeStringify(format)
		})
	}

	return format
}

/**
 * HB-1004 addendum 119: an identity map's answer is host data —
 * validate it before it becomes a mention. A pnFor returning 42
 * (or any non-JID, or a JID of the wrong form) used to flow into
 * the reconciled content verbatim ({ text: "hi @42", mentions:
 * [42] }), defeating the fail-open contract. Garbage reads as
 * "no known alternate form": the person keeps the supplied form
 * and the outcome stays incomplete, exactly like an honest
 * undefined. A map call that throws fails open the same way.
 */
const identityForm = (lookup: () => unknown, servers: readonly string[]): string | undefined => {
	let value: unknown
	try {
		value = lookup()
	} catch {
		return undefined
	}

	if (typeof value !== 'string') {
		return undefined
	}

	const parsed = parseJid(value)
	// HB-1027 addendum 3: the server check alone let a
	// bidi/control-bearing user part through verbatim into
	// the reconciled text and mentions — a user address
	// carries a decimal user part in canonical spelling
	// (the IdentityMap link rule), and anything else reads
	// as no known alternate form.
	if (
		parsed === undefined ||
		!servers.includes(parsed.server) ||
		!/^(?:0|[1-9][0-9]{0,31})$/.test(parsed.user)
	) {
		return undefined
	}

	return `${parsed.user}@${parsed.server}`
}

const reconcileOnceInner = (content: ContentInput, identity: IdentityMap, format: MentionFormat, depth = 0): ReconcileOutcome => {
	if (format === 'keep') {
		return { content, incomplete: false }
	}

	const kind = contentKindOf(content)
	if (kind === 'forward') {
		if (depth >= MAX_MENTION_RECONCILE_DEPTH) {
			return { content, incomplete: false }
		}

		const forward = (content as Record<string, unknown>)['forward']
		const forwardContent = isRecord(forward) ? forward['content'] : undefined
		if (!isRecord(forward) || !isRecord(forwardContent)) {
			return { content, incomplete: false }
		}

		const inner = reconcileOnce(forwardContent as ContentInput, identity, format, depth + 1)
		if (inner.content === forwardContent) {
			return { content, incomplete: inner.incomplete }
		}

		const forwardScore = forward['score']
		const rebuilt: ContentInput = {
			forward: {
				content: inner.content,
				...(typeof forwardScore === 'number' ? { score: forwardScore } : {})
			}
		}
		return { content: rebuilt, incomplete: inner.incomplete }
	}

	// The plain-text shape carries its mentions beside the text
	// on the content record itself ({ text, mentions }); every
	// other kind nests them in its inner record. Reconcile the
	// text shape against the record so a host's flat text
	// mentions are validated and rewritten like any other kind
	// (HB-1004 addendum 119).
	const inner = kind === 'text' ? (content as Record<string, unknown>) : (content as Record<string, unknown>)[kind]
	if (!isRecord(inner)) {
		return { content, incomplete: false }
	}

	// HB-740 addendum 1: carousel cards reconcile in their
	// own mention context — each card is an interactive
	// input with its own text fields and mention list, so
	// the pass recurses per card (bounded by the encoder's
	// card cap and the reconcile depth cap) instead of
	// leaving card text in the pre-reconciliation form
	// while the outer list is rewritten.
	let cardsRebuilt: unknown[] | undefined
	let cardsIncomplete = false
	if (kind === 'interactive' && depth < MAX_MENTION_RECONCILE_DEPTH) {
		const cardsRaw = inner['cards']
		if (isArrayValue(cardsRaw)) {
			const rebuiltCards: unknown[] = []
			let anyCardChanged = false
			let cardsExamined = 0
			let cardsAbandoned = false
			for (const card of cardsRaw as unknown[]) {
				cardsExamined += 1
				if (cardsExamined > 256) {
					cardsAbandoned = true
					break
				}

				if (!isRecord(card)) {
					rebuiltCards.push(card)
					continue
				}

				const cardOutcome = reconcileOnce({ interactive: card } as unknown as ContentInput, identity, format, depth + 1)
				cardsIncomplete = cardsIncomplete || cardOutcome.incomplete
				const newCard = (cardOutcome.content as Record<string, unknown>)['interactive']
				if (newCard !== card) {
					anyCardChanged = true
				}

				rebuiltCards.push(newCard)
			}

			if (anyCardChanged && !cardsAbandoned) {
				cardsRebuilt = rebuiltCards
			}
		}
	}

	const withRebuiltCards = (outcome: ReconcileOutcome): ReconcileOutcome => {
		if (cardsRebuilt === undefined) {
			return { content: outcome.content, incomplete: outcome.incomplete || cardsIncomplete }
		}

		return {
			content: { interactive: { ...inner, cards: cardsRebuilt } } as unknown as ContentInput,
			incomplete: outcome.incomplete || cardsIncomplete
		}
	}

	const mentionsRaw = inner['mentions']
	// HB-982 addendum 21: snapshot at most cap+1 entries, one read
	// each, before any whole-list scan — every/filter over a
	// 100,000-entry getter-backed list read every element (three
	// times over, with the persons loop) before the encoder's
	// 256 cap refused it. Past the cap the refusal is the
	// encoder's own structured error; buildOutgoing stays
	// fail-open and the encoder then refuses the same list.
	// HB-982 addendum 60: the cap counts unique string entries —
	// capping the raw snapshot first refused 257 copies of one
	// mention although the reconciled set holds one. A separate
	// examined budget keeps a lying iterator bounded; a
	// non-string entry still marks the list unclean below.
	let mentionsSnapshot: unknown[] | undefined
	if (isArrayValue(mentionsRaw)) {
		if (mentionsRaw.length > MAX_RECONCILE_MENTIONS * 64) {
			throw new KernelError(
				'content/invalid-mentions',
				`mentions carries at most ${MAX_RECONCILE_MENTIONS} entries`,
				{ what: 'mentions', count: mentionsRaw.length }
			)
		}

		mentionsSnapshot = []
		const seenMentions = new Set<string>()
		let examinedMentions = 0
		for (const entry of mentionsRaw as unknown[]) {
			examinedMentions++
			if (examinedMentions > MAX_RECONCILE_MENTIONS * 64) {
				throw new KernelError(
					'content/invalid-mentions',
					`mentions carries at most ${MAX_RECONCILE_MENTIONS} entries`,
					{ what: 'mentions', count: examinedMentions }
				)
			}

			if (typeof entry === 'string') {
				if (seenMentions.has(entry)) {
					continue
				}

				seenMentions.add(entry)
			}

			mentionsSnapshot.push(entry)
			if (mentionsSnapshot.length > MAX_RECONCILE_MENTIONS) {
				throw new KernelError(
					'content/invalid-mentions',
					`mentions carries at most ${MAX_RECONCILE_MENTIONS} entries`,
					{ what: 'mentions', count: mentionsSnapshot.length }
				)
			}
		}
	}

	const mentionsClean =
		mentionsRaw === undefined ||
		(mentionsSnapshot !== undefined && mentionsSnapshot.every((entry) => typeof entry === 'string'))
	const explicit: string[] =
		mentionsSnapshot === undefined
			? []
			: mentionsSnapshot.filter((entry): entry is string => typeof entry === 'string')
	const textFields = MENTION_TEXT_FIELDS[kind] ?? []
	// HB-1004 addendum 100: pin each text field exactly once —
	// the scan, the spread and the rewrite used to read a
	// getter-backed text three times, so mentions were computed
	// from one reading and the shipped text was another (a
	// ghost mention naming nobody in the final text).
	const pinnedTexts = new Map<string, string>()
	// HB-982 addendum 54: @digits found in the text are collected
	// deduplicated under an examined budget — the raw hit list
	// (and the per-digit identity lookups behind it) grew with
	// the text, and the mentions result was never re-capped:
	// 1.000 distinct @digits produced 1.000 mentions. Digits past
	// the budget stay unreconciled, like unknown digits beside
	// an explicit list.
	const foundDigits: string[] = []
	const seenDigits = new Set<string>()
	const collectDigits = (text: string, into: string[], seen: Set<string>): void => {
		for (const hit of text.matchAll(MENTION_TEXT_PATTERN)) {
			const digits = hit[1]
			if (digits !== undefined && !seen.has(digits)) {
				seen.add(digits)
				into.push(digits)
				if (into.length >= MAX_RECONCILE_MENTIONS * 16) {
					break
				}
			}
		}
	}
	for (const field of textFields) {
		const text = inner[field]
		if (typeof text === 'string') {
			pinnedTexts.set(field, text)
			collectDigits(text, foundDigits, seenDigits)
		}
		if (foundDigits.length >= MAX_RECONCILE_MENTIONS * 16) {
			break
		}
	}

	// HB-740 addendum 1: list section and row titles and
	// row descriptions are display text the encoder ships,
	// so they ride the same scan and rewrite as the flat
	// fields — pinned once here (bounded by the encoder's
	// section/row caps) and rewritten with the same digit
	// map below. A snapshot cut short by the caps is
	// dropped whole: rewriting a prefix while the list
	// moves would manufacture the mismatch this pass
	// exists to remove.
	interface PinnedListRow {
		title?: string
		description?: string
	}
	interface PinnedListSection {
		title?: string
		rowsRaw: unknown[]
		rows: (PinnedListRow | undefined)[]
	}
	let pinnedSections: (PinnedListSection | undefined)[] | undefined
	let sectionsSnapshot: unknown[] | undefined
	if (kind === 'list') {
		const sectionsRaw = inner['sections']
		if (isArrayValue(sectionsRaw)) {
			const sectionDigits: string[] = []
			const sectionSeen = new Set<string>(seenDigits)
			const snapshot: unknown[] = []
			const pinned: (PinnedListSection | undefined)[] = []
			let sectionsComplete = true
			let sectionsExamined = 0
			let rowsExamined = 0
			for (const sectionEntry of sectionsRaw as unknown[]) {
				sectionsExamined += 1
				if (sectionsExamined > 256) {
					sectionsComplete = false
					break
				}

				snapshot.push(sectionEntry)
				if (!isRecord(sectionEntry)) {
					pinned.push(undefined)
					continue
				}

				const pinnedSection: PinnedListSection = { rowsRaw: [], rows: [] }
				const sectionTitle = sectionEntry['title']
				if (typeof sectionTitle === 'string') {
					pinnedSection.title = sectionTitle
					collectDigits(sectionTitle, sectionDigits, sectionSeen)
				}

				const rowsRaw = sectionEntry['rows']
				if (isArrayValue(rowsRaw)) {
					for (const rowEntry of rowsRaw as unknown[]) {
						rowsExamined += 1
						if (rowsExamined > 1024) {
							sectionsComplete = false
							break
						}

						pinnedSection.rowsRaw.push(rowEntry)
						if (!isRecord(rowEntry)) {
							pinnedSection.rows.push(undefined)
							continue
						}

						const pinnedRow: PinnedListRow = {}
						const rowTitle = rowEntry['title']
						if (typeof rowTitle === 'string') {
							pinnedRow.title = rowTitle
							collectDigits(rowTitle, sectionDigits, sectionSeen)
						}

						const rowDescription = rowEntry['description']
						if (typeof rowDescription === 'string') {
							pinnedRow.description = rowDescription
							collectDigits(rowDescription, sectionDigits, sectionSeen)
						}

						pinnedSection.rows.push(pinnedRow)
					}
				}

				pinned.push(pinnedSection)
				if (!sectionsComplete) {
					break
				}
			}

			if (sectionsComplete) {
				pinnedSections = pinned
				sectionsSnapshot = snapshot
				for (const digits of sectionDigits) {
					if (!seenDigits.has(digits)) {
						seenDigits.add(digits)
						foundDigits.push(digits)
					}
				}
			}
		}
	}

	// The plain-text shape carries no mention list of its own:
	// @digits in flat text never materialize one (the wire
	// shape stays a bare conversation). Only a host-supplied
	// flat list is reconciled (HB-1004 addendum 119).
	if (explicit.length === 0 && (foundDigits.length === 0 || kind === 'text')) {
		return withRebuiltCards({ content, incomplete: false })
	}

	const persons: MentionPerson[] = []
	const personByKey = new Map<string, MentionPerson>()
	const addPerson = (key: string): MentionPerson => {
		const existing = personByKey.get(key)
		if (existing !== undefined) {
			return existing
		}

		const person: MentionPerson = { key }
		persons.push(person)
		personByKey.set(key, person)
		return person
	}

	let incomplete = false
	const noteIncomplete = (person: MentionPerson): void => {
		if (format === 'pn' && person.pn === undefined && person.lid !== undefined) {
			incomplete = true
		}

		if (format === 'lid' && person.lid === undefined && person.pn !== undefined) {
			incomplete = true
		}
	}

	const formsOf = (jid: string): MentionPerson => {
		const person = addPerson(jid)
		const parsed = parseJid(jid)
		if (parsed === undefined) {
			return person
		}

		if (parsed.server === 'lid' || parsed.server === 'hosted.lid') {
			person.lid = jid
			const pn = identityForm(() => identity.pnFor(jid), ['s.whatsapp.net', 'hosted'])
			if (pn !== undefined) {
				person.pn = pn
			}
		} else if (parsed.server === 's.whatsapp.net' || parsed.server === 'hosted') {
			person.pn = jid
			const lid = identityForm(() => identity.lidFor(jid), ['lid', 'hosted.lid'])
			if (lid !== undefined) {
				person.lid = lid
			}
		}

		return person
	}

	for (const entry of explicit) {
		noteIncomplete(formsOf(stripMentionDevice(entry)))
	}

	const explicitUsers = new Set<string>()
	for (const person of persons) {
		for (const form of [person.pn, person.lid]) {
			if (form !== undefined) {
				const user = parseJid(form)?.user
				if (user !== undefined) {
					explicitUsers.add(user)
				}
			}
		}
	}

	const extras: MentionPerson[] = []
	// HB-982 addendum 54: extras share the explicit list's cap —
	// the total mention persons never pass MAX_RECONCILE_MENTIONS,
	// refused with the explicit list's own verdict at cap+1.
	const addExtraPerson = (key: string): MentionPerson => {
		if (!personByKey.has(key) && persons.length >= MAX_RECONCILE_MENTIONS) {
			throw new KernelError(
				'content/invalid-mentions',
				`mentions carries at most ${MAX_RECONCILE_MENTIONS} entries`,
				{ what: 'mentions', count: persons.length + 1 }
			)
		}

		return addPerson(key)
	}
	for (const digits of foundDigits) {
		if (explicitUsers.has(digits)) {
			continue
		}

		const lidGuess = `${digits}@lid`
		const pnGuess = `${digits}@s.whatsapp.net`
		const knownPn = identityForm(() => identity.pnFor(lidGuess), ['s.whatsapp.net', 'hosted'])
		const knownLid = identityForm(() => identity.lidFor(pnGuess), ['lid', 'hosted.lid'])
		if (knownPn !== undefined) {
			const person = addExtraPerson(lidGuess)
			person.lid = lidGuess
			person.pn = knownPn
			noteIncomplete(person)
			extras.push(person)
		} else if (knownLid !== undefined) {
			const person = addExtraPerson(pnGuess)
			person.pn = pnGuess
			person.lid = knownLid
			noteIncomplete(person)
			extras.push(person)
		} else if (explicit.length === 0) {
			// No explicit list: @digits are automatic mentions, guessed by
			// length. With an explicit list, an unknown @digits person is
			// left alone — the caller did not list them.
			const guess = guessJidFromDigits(digits)
			const person = addExtraPerson(guess)
			if (guess.endsWith('@lid')) {
				person.lid = guess
			} else {
				person.pn = guess
			}

			noteIncomplete(person)
			extras.push(person)
		}
	}

	const chosen = new Map<string, string>()
	const digitMap = new Map<string, string>()
	for (const person of persons) {
		const target = format === 'lid' ? (person.lid ?? person.key) : (person.pn ?? person.key)
		chosen.set(person.key, target)
		const targetUser = parseJid(target)?.user ?? target
		for (const form of [person.pn, person.lid]) {
			if (form !== undefined) {
				const user = parseJid(form)?.user
				if (user !== undefined) {
					digitMap.set(user, targetUser)
				}
			}
		}
	}

	const rewriteMentionText = (text: string): string =>
		text.replace(MENTION_TEXT_PATTERN, (whole, digits: string) => {
			const mapped = digitMap.get(digits)
			return mapped !== undefined && mapped !== digits ? `@${mapped}` : whole
		})
	let changed = false
	const newInner: Record<string, unknown> = { ...inner }
	for (const field of textFields) {
		const text = pinnedTexts.get(field)
		if (text === undefined) {
			continue
		}

		// The pinned reading is the shipped text even when no
		// rewrite applies: the spread above re-read the getter.
		newInner[field] = text

		const rewritten = rewriteMentionText(text)
		if (rewritten !== text) {
			newInner[field] = rewritten
			changed = true
		}
	}

	if (pinnedSections !== undefined && sectionsSnapshot !== undefined) {
		const newSections: unknown[] = []
		let sectionsChanged = false
		for (let sectionIndex = 0; sectionIndex < sectionsSnapshot.length; sectionIndex += 1) {
			const sectionEntry = sectionsSnapshot[sectionIndex]
			const pinnedSection = pinnedSections[sectionIndex]
			if (pinnedSection === undefined || !isRecord(sectionEntry)) {
				newSections.push(sectionEntry)
				continue
			}

			const newSection: Record<string, unknown> = { ...sectionEntry }
			let sectionChanged = false
			if (pinnedSection.title !== undefined) {
				newSection['title'] = pinnedSection.title
				const rewrittenTitle = rewriteMentionText(pinnedSection.title)
				if (rewrittenTitle !== pinnedSection.title) {
					newSection['title'] = rewrittenTitle
					sectionChanged = true
				}
			}

			const newRows: unknown[] = []
			let rowsChanged = false
			for (let rowIndex = 0; rowIndex < pinnedSection.rowsRaw.length; rowIndex += 1) {
				const rowEntry = pinnedSection.rowsRaw[rowIndex]
				const pinnedRow = pinnedSection.rows[rowIndex]
				if (pinnedRow === undefined || !isRecord(rowEntry)) {
					newRows.push(rowEntry)
					continue
				}

				const newRow: Record<string, unknown> = { ...rowEntry }
				let rowChanged = false
				if (pinnedRow.title !== undefined) {
					newRow['title'] = pinnedRow.title
					const rewrittenRowTitle = rewriteMentionText(pinnedRow.title)
					if (rewrittenRowTitle !== pinnedRow.title) {
						newRow['title'] = rewrittenRowTitle
						rowChanged = true
					}
				}

				if (pinnedRow.description !== undefined) {
					newRow['description'] = pinnedRow.description
					const rewrittenRowDescription = rewriteMentionText(pinnedRow.description)
					if (rewrittenRowDescription !== pinnedRow.description) {
						newRow['description'] = rewrittenRowDescription
						rowChanged = true
					}
				}

				newRows.push(rowChanged ? newRow : rowEntry)
				rowsChanged = rowsChanged || rowChanged
			}

			if (rowsChanged) {
				newSection['rows'] = newRows
				sectionChanged = true
			}

			newSections.push(sectionChanged ? newSection : sectionEntry)
			sectionsChanged = sectionsChanged || sectionChanged
		}

		if (sectionsChanged) {
			newInner['sections'] = newSections
			changed = true
		}
	}

	if (cardsRebuilt !== undefined) {
		newInner['cards'] = cardsRebuilt
		changed = true
	}

	// A malformed list (non-string entries) is left untouched here; the
	// encoder rejects it structurally later. A clean or absent list is
	// rewritten to the chosen form with the added @digits persons appended.
	if (mentionsClean) {
		const mapped: string[] = []
		for (const entry of explicit) {
			const stripped = stripMentionDevice(entry)
			mapped.push(chosen.get(stripped) ?? stripped)
		}

		for (const person of extras) {
			mapped.push(chosen.get(person.key) ?? person.key)
		}

		const deduped: string[] = []
		const seen = new Set<string>()
		for (const value of mapped) {
			if (!seen.has(value)) {
				seen.add(value)
				deduped.push(value)
			}
		}

		// HB-982 addendum 60: the snapshot above already
		// dedupes, so comparing against it hides a raw list
		// of 257 copies of one mention — the deduped result
		// must be compared against the RAW list, or the
		// duplicates ship unchanged.
		const originalList = (mentionsSnapshot as string[] | undefined) ?? []
		const rawLength = isArrayValue(mentionsRaw) ? mentionsRaw.length : originalList.length
		if (deduped.length !== rawLength || deduped.some((value, index) => value !== originalList[index])) {
			newInner['mentions'] = deduped
			changed = true
		}
	}

	if (!changed) {
		return { content, incomplete: incomplete || cardsIncomplete }
	}

	// The kind key was validated by contentKindOf above, and the rebuilt
	// inner record is re-validated by the encoder; the computed key needs
	// the double cast because no static union member matches it.
	return {
		content: (kind === 'text' ? newInner : { [kind]: newInner }) as unknown as ContentInput,
		incomplete: incomplete || cardsIncomplete
	}
}

/**
 * HB-1004 addendum 308: the reconciliation walk reads host
 * content directly, so a throwing accessor on that content
 * escaped the public reconcileMentions export as the raw
 * host error, with no code. Every non-structured fault of
 * the walk takes the unreadable-content verdict here;
 * buildOutgoing's fail-open catch still absorbs it (only
 * the invalid-format verdict propagates there).
 */
const reconcileOnce = (content: ContentInput, identity: IdentityMap, format: MentionFormat, depth = 0): ReconcileOutcome => {
	try {
		return reconcileOnceInner(content, identity, format, depth)
	} catch (error) {
		if (isKernelErrorValue(error)) {
			throw error
		}

		throw new KernelError('content/invalid-content', 'content could not be read during mention reconciliation (an accessor threw)', {})
	}
}

/**
 * Single-pass PN<->LID mention reconciliation over one content value:
 * the mention list and the @digits in its text are rewritten to the
 * chosen form using the identity map; anyone unmapped keeps the form
 * supplied. No group refresh — use MentionReconciler when the caller
 * wants a group re-read on an incomplete mapping.
 */
export const reconcileMentions = (content: ContentInput, identity: IdentityMap, format: MentionFormat = 'pn'): ContentInput =>
	reconcileOnce(content, reqIdentity(identity), reqMentionFormat(format)).content

/**
 * Observe a host thenable without orphaning either rejection
 * channel (HB-676 addendum 41): the thenable's own rejection and
 * a rejected promise RETURNED from its then() — the second used
 * to escape unhandled because the then() result was discarded,
 * and Promise.resolve(result) alone still ignores that return
 * value. The MessagesService.settleThenable pattern.
 */
const settleThenable = (result: PromiseLike<unknown>): void => {
	const returned: unknown = result.then(undefined, () => {})
	if (
		returned !== null &&
		(typeof returned === 'object' || typeof returned === 'function') &&
		typeof (returned as { then?: unknown }).then === 'function'
	) {
		void Promise.resolve(returned as PromiseLike<unknown>).then(undefined, () => {})
	}
}

export interface MentionReconcilerOptions {
	/** The identity map that resolves PN<->LID pairs. */
	identity: IdentityMap
	/**
	 * Synchronous group-participant refresh: called with the group JID when
	 * reconciliation is incomplete; the callback is expected to learn
	 * participants into the identity map. Throttled to one call per group
	 * per ten minutes by this class. A throwing callback is fail-open.
	 */
	refreshGroupParticipants?: (chatJid: string) => void
	/** Clock override for tests; defaults to Date.now. */
	now?: () => number
}

/**
 * Stateful mention reconciler: the single-pass rewrite plus the
 * group-participant refresh, throttled to one refresh per group per
 * ten minutes. One instance per send path (no module-level state, per
 * the dual-package hazard rule); dispose() drops the throttle table.
 */
export class MentionReconciler {
	private readonly identity: IdentityMap
	private readonly refreshGroupParticipants?: (chatJid: string) => void
	private readonly now: () => number
	private readonly lastRefresh: BoundedMap<string, number>
	private disposedFlag = false

	constructor(options: MentionReconcilerOptions) {
		if (!options || typeof options !== 'object' || isArrayValue(options)) {
			throw new ConfigError('invalid-mention-reconciler', 'MentionReconciler needs an options object with an identity map')
		}

		// HB-729 addendum 43: an unknown option key was
		// ignored silently, so a typo'd refresh key left
		// group refresh silently absent. The option set is
		// closed, like the tree's other option records.
		let optionKeys: string[]
		try {
			optionKeys = Object.keys(options)
		} catch {
			throw new ConfigError('invalid-mention-reconciler', 'MentionReconciler options could not be read (an accessor threw)')
		}

		for (const key of optionKeys) {
			if (key !== 'identity' && key !== 'refreshGroupParticipants' && key !== 'now') {
				throw new ConfigError('invalid-mention-reconciler', `MentionReconciler does not accept the option "${key}"`)
			}
		}

		// Snapshot each option once: a getter-backed options object
		// must not validate one refresh callback and store another.
		let identity: MentionReconcilerOptions['identity']
		let refreshGroupParticipants: MentionReconcilerOptions['refreshGroupParticipants']
		let now: MentionReconcilerOptions['now']
		try {
			identity = options.identity
			refreshGroupParticipants = options.refreshGroupParticipants
			now = options.now
		} catch {
			throw new ConfigError('invalid-mention-reconciler', 'MentionReconciler options could not be read (an accessor threw)')
		}
		this.identity = reqIdentity(identity)
		// HB-1004 addendum 316: the ports take the live
		// verdict the media ports take — a revoked callable
		// answered typeof 'function', construction accepted
		// a dead port, and the failure only surfaced (or
		// silently degraded) at first use.
		const isLivePort = (value: unknown): boolean => {
			try {
				Object.getPrototypeOf(value as object)
				return true
			} catch {
				return false
			}
		}
		if (
			refreshGroupParticipants !== undefined &&
			(typeof refreshGroupParticipants !== 'function' || !isLivePort(refreshGroupParticipants))
		) {
			throw new ConfigError(
				'invalid-mention-reconciler',
				'refreshGroupParticipants must be a function when present'
			)
		}

		if (now !== undefined && (typeof now !== 'function' || !isLivePort(now))) {
			throw new ConfigError('invalid-mention-reconciler', 'now must be a function when present')
		}

		// fix2440: a refresh or clock slot carrying
		// definitive failure fields is a foundation declared
		// failed — the invalid-mention-reconciler verdict an
		// error-only options record earns, before either
		// slot is bound.
		if (hasDefinitiveFailureFields(refreshGroupParticipants) || hasDefinitiveFailureFields(now)) {
			throw new ConfigError('invalid-mention-reconciler', 'refreshGroupParticipants/now carrying definitive failure fields cannot be used')
		}

		// HB-775 addendum 10 (fix1808): bind the host callbacks
		// to their options object — snapshotted bare, a
		// method-style refresh/clock ran with this reconciler
		// as `this` and its state never moved on options.
		if (refreshGroupParticipants !== undefined) {
			this.refreshGroupParticipants = refreshGroupParticipants.bind(options)
		}

		this.now = now === undefined ? Date.now : now.bind(options)
		this.lastRefresh = new BoundedMap({ maxEntries: MAX_MENTION_REFRESH_GROUPS })
	}

	/**
	 * Reconcile mentions to the target form ('pn' default). When the
	 * mapping is incomplete for a group chat and a refresh callback was
	 * supplied, the group is refreshed once (throttled) and the rewrite
	 * runs again; anything still unmapped keeps its supplied form.
	 */
	reconcile(content: ContentInput, chatJid?: string, format: MentionFormat = 'pn'): ContentInput {
		if (this.disposedFlag) {
			throw new KernelError('content/mention-reconciler-disposed', 'this MentionReconciler was disposed')
		}

		const checked = reqMentionFormat(format)
		if (checked === 'keep') {
			return content
		}

		const first = reconcileOnce(content, this.identity, checked)
		if (!first.incomplete) {
			return first.content
		}

		if (chatJid === undefined || classifyAddress(chatJid) !== 'group' || this.refreshGroupParticipants === undefined) {
			return first.content
		}

		const stamp = this.safeNow()
		const last = this.lastRefresh.get(chatJid)
		if (last !== undefined && stamp - last < GROUP_REFRESH_MIN_MS) {
			return first.content
		}

		this.lastRefresh.set(chatJid, stamp)
		try {
			// HB-676 addendum 24: the callback type is `=> void`, so
			// an async refresh is type-legal — its rejection used to
			// escape as an unhandled rejection (a host crash), which
			// is not the fail-open the option documents. Observe a
			// thenable result and swallow its failure the same way a
			// synchronous throw is swallowed.
			const result: unknown = this.refreshGroupParticipants(chatJid)
			if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
				const then = (result as { then?: unknown }).then
				if (typeof then === 'function') {
					settleThenable(result as PromiseLike<unknown>)
				}
			}
		} catch {
			return first.content
		}

		return reconcileOnce(first.content, this.identity, checked).content
	}

	/**
	 * The injected clock, hardened (HB-676 addendum 14): the
	 * constructor can only typeof-check the clock — one that THROWS
	 * when called used to escape reconcile() as a raw host error.
	 * Degrade to the wall clock, the MessagesService.safeNow
	 * pattern; a non-finite reading degrades the same way.
	 */
	private safeNow(): number {
		let value: number
		try {
			value = this.now()
		} catch {
			return Date.now()
		}

		// HB-974 addendum 65: a finite reading outside the
		// epoch-ms domain is not a time — a far-future
		// stamp stored in the throttle table made every
		// later sane reading look throttled, killing group
		// refresh until the stamp's year arrived. Outside
		// the domain the wall clock answers, as for a
		// non-finite reading.
		return Number.isFinite(value) && value >= 0 && value <= 4_102_444_800_000 ? value : Date.now()
	}

	/** Drops the refresh throttle table; further reconcile() calls are refused. */
	dispose(): void {
		this.lastRefresh.clear()
		this.disposedFlag = true
	}
}
