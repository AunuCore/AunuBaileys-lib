// Username surface (D-1488-C) — USync username query + local
// format validation.
//
// Recorded facts this module builds on (spec fragment
// spec/catalog-fragments/p2-voip.md, written before this code): the
// USync pattern already implemented in src/services/contacts.ts —
// an iq 'get' to the server in the 'usync' namespace whose <usync>
// child carries context="interactive" mode="query" sid last="true"
// index="0", a <query> holding one element named for the protocol,
// and a <list> of <user jid> elements; the reply carries
// <usync><list> of <user> entries; one query holds at most 256
// users.
//
// HB-795 addendum 94 (recorded donor facts): the username
// lookup rides the CONTACT protocol — the query element is
// <contact type="lid"/> and each <user> entry carries a
// <contact username=… pin=…> whose attrs state the name
// and its optional 4-digit pin. The Mex username operations
// have recorded query ids (USERNAME_MEX_QUERY_IDS below;
// ids rotate between captures, so the current set is the
// latest recorded one) under the xwa2_username_* data-path
// family. NOT recorded: the per-operation Mex variable and
// response field shapes, so typed Mex semantics stay
// deferred — queryUsernameMex is the recorded-id transport
// with a fail-closed family scan, and setUsername still
// throws 'username/deferred-wire-shape' rather than
// fabricating variables. The format guard applies the
// recorded donor rules (4–30 chars, leading letter,
// letters/digits/'.'/'_', 4-digit pin) as a LOCAL guard:
// the server's availability/case verdicts stay its own.
//
// All state lives in class instances (no module singleton). Every
// malformed input is rejected at the boundary with a structured
// KernelError whose code starts with 'username/' (or the shared
// iq/service codes of the tree pattern it rides on).

import { randomBytes } from 'node:crypto'

import type { SessionPort } from '../client/client.js'
import type { BinaryNode } from '../kernel/codec/index.js'
import { KernelError } from '../kernel/errors.js'
import { adoptThenable } from '../kernel/thenable.js'
import type { DomainService } from './host.js'
import { SERVER_JID, attrOf, childOf, childrenNamed, requireIqResult, textOf } from './iq.js'

/** Recorded per-query user cap of the tree USync pattern. */
export const MAX_USERNAME_QUERY_USERS = 256
/** Recorded username length bounds (HB-795 addendum 94). */
export const USERNAME_MIN_LENGTH = 4
export const USERNAME_MAX_LENGTH = 30

/** Recorded username alphabet: a leading letter, then letters, digits, '.' and '_' (HB-795 addendum 94). */
const USERNAME_LOCAL_CHARS = /^[A-Za-z][A-Za-z0-9._]*$/
/** Recorded pin shape: exactly 4 digits (HB-795 addendum 94). */
const USERNAME_PIN_SHAPE = /^[0-9]{4}$/

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`username/${code}`, message, context)
}

// fix2494 (HB-795 addendum 167): the definitive failure
// fields — acknowledged false, or a non-empty
// error/errors — beside lawful material mark that
// material's read as failed. A throwing accessor is a
// failure verdict.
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

// ---- local format validation ---------------------------------------------------------

export interface UsernameFormatResult {
	username: string
	/** Always 'local': the exact server format rules are not recorded (deferred). */
	ruleset: 'local'
}

/**
 * Validate a username against the recorded donor rules
 * (HB-795 addendum 94), applied as a LOCAL guard: once
 * trimmed, 4–30 characters, a leading letter, then only
 * letters, digits, '.' and '_' (no hyphen — the earlier
 * local alphabet admitted one the recorded rules do not).
 * Availability and case handling remain the server's
 * verdict, fetched over the recorded Mex operations.
 */
export const validateUsernameFormat = (username: unknown): UsernameFormatResult => {
	if (typeof username !== 'string') {
		fail('invalid-format', 'a username must be a string', { reason: 'not-a-string' })
	}

	const trimmed = (username as string).trim()
	if (trimmed.length === 0) {
		fail('invalid-format', 'a username must not be empty', { reason: 'empty' })
	}

	if (trimmed.length < USERNAME_MIN_LENGTH) {
		fail('invalid-format', `a username is at least ${USERNAME_MIN_LENGTH} characters under the recorded rules`, {
			reason: 'too-short',
			length: trimmed.length
		})
	}

	if (trimmed.length > USERNAME_MAX_LENGTH) {
		fail('invalid-format', `a username is at most ${USERNAME_MAX_LENGTH} characters under the recorded rules`, {
			reason: 'too-long',
			length: trimmed.length
		})
	}

	if (!USERNAME_LOCAL_CHARS.test(trimmed)) {
		fail('invalid-format', 'a username starts with a letter and then carries only letters, digits, "." and "_" under the recorded rules', {
			reason: 'bad-characters'
		})
	}

	return { username: trimmed, ruleset: 'local' }
}

/** True when a value passes the local structural guard; never throws. */
export const isUsernameFormatValid = (username: unknown): boolean => {
	try {
		validateUsernameFormat(username)
		return true
	} catch {
		return false
	}
}

/**
 * Validate a username pin against the recorded shape
 * (HB-795 addendum 94): exactly 4 digits. The pin guards
 * username lookups for accounts that set one; an absent
 * pin is the caller's choice, a malformed one is refused
 * before it can ride a query.
 */
export const validateUsernamePin = (pin: unknown): string => {
	if (typeof pin !== 'string' || !USERNAME_PIN_SHAPE.test(pin)) {
		fail('invalid-format', 'a username pin is exactly 4 digits', { reason: 'bad-pin' })
	}

	return pin as string
}

// ---- USync username query node (recorded pattern, derived protocol element) -------------

export interface UsernameQueryOptions {
	/** Fixed sid for golden vectors and tests; a random one is generated when absent (the recorded contacts pattern). */
	sid?: string
}

const reqJid = (value: unknown, what: string): string => {
	if (typeof value !== 'string' || value.length === 0) {
		fail('invalid-input', `${what} must be a non-empty string`, { what })
	}

	return value as string
}

const reqJids = (value: unknown): string[] => {
	if (!Array.isArray(value) || value.length === 0) {
		fail('invalid-input', 'a username query needs a non-empty array of user jids')
	}

	return (value as unknown[]).map((entry, index) => reqJid(entry, `username query jid at index ${index}`))
}

/**
 * Build one USync username query iq node for at most
 * MAX_USERNAME_QUERY_USERS jids, following the recorded contacts
 * pattern byte-for-byte in structure. The session facade fills the
 * iq 'id' attribute on send, exactly as with the sibling services.
 */
export const buildUsernameQueryNode = (jids: string[], options: UsernameQueryOptions = {}): BinaryNode => {
	// HB-997: a null/non-object options used to deref raw below
	// (the default only covers undefined) and escape as a
	// TypeError without a code, against this module's header
	// promise. Snapshot the sid exactly once while guarding.
	if (typeof options !== 'object' || options === null) {
		fail('invalid-input', 'username query options must be an object when provided')
	}

	const sidOption = options.sid
	const users = reqJids(jids)
	if (users.length > MAX_USERNAME_QUERY_USERS) {
		fail('too-many-users', `one usync username query carries at most ${MAX_USERNAME_QUERY_USERS} users, got ${users.length}`, {
			count: users.length
		})
	}

	const sid = sidOption !== undefined ? reqJid(sidOption, 'username query sid') : randomBytes(8).toString('hex')
	return {
		tag: 'iq',
		attrs: { to: SERVER_JID, type: 'get', xmlns: 'usync' },
		content: [
			{
				tag: 'usync',
				attrs: { context: 'interactive', mode: 'query', sid, last: 'true', index: '0' },
				content: [
					// HB-795 addendum 94: the recorded protocol element
					// is the contact element typed 'lid' — the
					// pattern-derived <username/> this replaced
					// named a protocol the server does not run.
					{ tag: 'query', attrs: {}, content: [{ tag: 'contact', attrs: { type: 'lid' } }] },
					{ tag: 'list', attrs: {}, content: users.map((jid) => ({ tag: 'user', attrs: { jid } })) }
				]
			}
		]
	}
}

// ---- response parse ------------------------------------------------------------------------

export interface UsernameLookupResult {
	jid: string
	/** The username the reply carried for this user, or null when its <user> entry carried none. */
	username: string | null
	/** The 4-digit pin the contact entry stated (HB-795 addendum 94), when it stated a well-formed one. */
	pin?: string
}

/**
 * Parse the <list> of a USync username reply into per-user
 * results (HB-795 addendum 94): each <user> names its jid
 * and carries a <contact> child whose `username`/`pin`
 * attrs state the name and its optional pin. The
 * pattern-derived <username> text form stays as a fallback
 * for replies in the older shape. A user entry without a
 * jid names nobody and is skipped; a user stating no name
 * yields username: null — nothing is fabricated for it,
 * and a malformed pin is dropped, never echoed.
 */
export const parseUsernameList = (listNode: unknown): UsernameLookupResult[] => {
	// fix2494 (HB-795 addendum 167): a list node or its
	// content array carrying definitive failure fields is
	// a reply read marked failed — the invalid-response
	// verdict an error-only node already earned. A user
	// child or attrs record carrying them skips its entry
	// below, like an entry naming nobody.
	if (hasDefinitiveFailureFields(listNode) || !listNode || typeof listNode !== 'object' || (listNode as BinaryNode).tag !== 'list') {
		fail('invalid-response', 'a usync username response must carry a list node')
	}

	let listContent: unknown
	try {
		listContent = (listNode as BinaryNode).content
	} catch {
		listContent = undefined
	}

	if (hasDefinitiveFailureFields(listContent)) {
		fail('invalid-response', 'a usync username response must carry a list node')
	}

	const results: UsernameLookupResult[] = []
	// HB-591 add. 9: dedup first-wins. A duplicated <user> entry
	// used to survive parsing, and the two consumers then answered
	// contradictorily from the same reply — queryUsernames' Map
	// kept the LAST entry, queryUsername's find kept the FIRST.
	const seen = new Set<string>()
	for (const user of childrenNamed(listNode as BinaryNode, 'user')) {
		const jid = attrOf(user, 'jid')
		if (!jid || seen.has(jid)) {
			continue
		}

		let userAttrs: unknown
		let userContent: unknown
		try {
			userAttrs = user.attrs
			userContent = user.content
		} catch {
			continue
		}

		if (hasDefinitiveFailureFields(user) || hasDefinitiveFailureFields(userAttrs) || hasDefinitiveFailureFields(userContent)) {
			continue
		}

		const contactNode = childOf(user, 'contact')
		let contactAttrs: unknown
		try {
			contactAttrs = contactNode?.attrs
		} catch {
			continue
		}

		if (hasDefinitiveFailureFields(contactNode) || hasDefinitiveFailureFields(contactAttrs)) {
			continue
		}

		seen.add(jid)
		const contactName = contactNode ? attrOf(contactNode, 'username') : undefined
		const contactPin = contactNode ? attrOf(contactNode, 'pin') : undefined
		const usernameNode = contactName === undefined ? childOf(user, 'username') : undefined
		const text = usernameNode ? textOf(usernameNode) : undefined
		const username =
			contactName !== undefined && contactName.length > 0
				? contactName
				: text !== undefined && text.length > 0
					? text
					: null
		results.push({
			jid,
			username,
			...(contactPin !== undefined && USERNAME_PIN_SHAPE.test(contactPin) ? { pin: contactPin } : {})
		})
	}

	return results
}

// ---- Mex username operations (recorded ids, HB-795 addendum 94) --------------------------------

/**
 * Recorded Mex query ids for the username operations
 * (HB-795 addendum 94, latest recorded capture). The ids
 * rotate between captures — an earlier recorded set
 * (check 26124072630599520, set 27108705368767936, get
 * 32618050064506056, pinSet 25529696019976770; checkMulti
 * and getRecommendations unchanged) is kept in the spec —
 * so this table is versioned data, not a constant of the
 * protocol.
 */
export const USERNAME_MEX_QUERY_IDS = {
	check: '26122779627399568',
	set: '25757341163897635',
	get: '25347099718279209',
	pinSet: '9749436995157074',
	checkMulti: '27134626522840290',
	getRecommendations: '26077456248616956'
} as const

export type UsernameMexOperation = keyof typeof USERNAME_MEX_QUERY_IDS

/** Recorded Mex data-path family for the username operations. */
export const USERNAME_MEX_DATA_PATH_PREFIX = 'xwa2_username_'

/**
 * Locate one username payload inside a Mex response body:
 * the per-operation data path is recorded only as the
 * xwa2_username_* family, so the payload is the single
 * data value under that prefix. Zero or several family
 * values is a malformed answer — fail closed rather than
 * guess which operation answered.
 */
export const usernameMexPayloadOf = (data: unknown): unknown => {
	if (!data || typeof data !== 'object' || Array.isArray(data)) {
		fail('invalid-response', 'a username mex response must carry a data object')
	}

	const matches = Object.entries(data as Record<string, unknown>).filter(([key]) => key.startsWith(USERNAME_MEX_DATA_PATH_PREFIX))
	if (matches.length !== 1) {
		fail('invalid-response', 'a username mex response must carry exactly one xwa2_username_* payload', { count: matches.length })
	}

	return matches[0]?.[1]
}

// ---- the service ------------------------------------------------------------------------------

export interface UsernameServiceOptions {
	/** Sid generator override, for tests; defaults to random 8-byte hex, as in the recorded pattern. */
	sidGenerator?: () => string
}

export class UsernameService implements DomainService {
	readonly name = 'username'
	private readonly sidGenerator: (() => string) | undefined
	// HB-631 addendum 11: the send-only services carried no
	// dispose latch — a disposed service kept querying. The
	// latch refuses every public surface after dispose;
	// start() clears it (the chats shape).
	private disposedFlag = false

	constructor(
		private readonly port: SessionPort,
		options: UsernameServiceOptions = {}
	) {
		if (!port || typeof port !== 'object' || typeof port.query !== 'function') {
			fail('invalid-port', 'UsernameService requires a session port with a query function')
		}

		// HB-997: a null/non-object options, or a non-function
		// sidGenerator, used to be stored verbatim and surface as a
		// raw TypeError without a code on first use. Snapshot and
		// validate at the boundary, per the module header.
		if (typeof options !== 'object' || options === null) {
			fail('invalid-input', 'UsernameService options must be an object when provided')
		}

		const sidGenerator = options.sidGenerator
		if (sidGenerator !== undefined && typeof sidGenerator !== 'function') {
			fail('invalid-input', 'UsernameService sidGenerator must be a function when provided')
		}

		this.sidGenerator = sidGenerator
	}

	start(): void {
		this.disposedFlag = false
	}

	dispose(): void {
		this.disposedFlag = true
	}

	private assertLive(): void {
		if (this.disposedFlag) {
			throw new KernelError('service/disposed', 'the username service has been disposed', {})
		}
	}

	/**
	 * Look up the usernames of one or more users over USync. Lists
	 * larger than the recorded 256-user query cap are sent as
	 * successive batches and merged, so no requested user is
	 * silently left unchecked.
	 */
	async queryUsernames(jids: string[]): Promise<UsernameLookupResult[]> {
		this.assertLive()
		const users = reqJids(jids)
		const results = await this.queryUsernamesRaw(users)

		// Per-jid accounting (HB-591 addendum 4): every requested
		// user the reply did not answer is accounted for with an
		// explicit username: null entry, in request order — a user
		// the server omitted must not vanish silently, and a foreign
		// entry in the reply must never be attributed to them.
		const answered = new Map(results.map((entry) => [entry.jid, entry]))
		return users.map((jid) => answered.get(jid) ?? { jid, username: null })
	}

	/** The reply's entries exactly as parsed, with no per-jid accounting applied. */
	private async queryUsernamesRaw(users: string[]): Promise<UsernameLookupResult[]> {
		const results: UsernameLookupResult[] = []
		for (let offset = 0; offset < users.length; offset += MAX_USERNAME_QUERY_USERS) {
			const batch = users.slice(offset, offset + MAX_USERNAME_QUERY_USERS)
			// HB-997: a sidGenerator that throws when called is a
			// host failure like any other boundary input — wrap it
			// structured instead of letting it escape raw.
			let sid: string | undefined
			if (this.sidGenerator) {
				try {
					sid = this.sidGenerator()
				} catch (error) {
					fail('sid-generator-failed', 'the username sid generator threw when called', {
						reason: error instanceof Error ? error.message : String(error)
					})
				}
			}

			const node = buildUsernameQueryNode(batch, {
				...(sid !== undefined ? { sid } : {})
			})
			// Send the prebuilt node through the port so the golden
			// node shape is exactly what leaves; validate the reply
			// with the same guards the IqClient pattern applies.
			const result = await adoptThenable(this.port.query(node))
			requireIqResult(result, 'usync:username')
			const usyncNode = childOf(result, 'usync')
			const listNode = childOf(usyncNode, 'list')
			if (!listNode) {
				throw new KernelError('service/invalid-response', 'usync username response carried no list node', {})
			}

			results.push(...parseUsernameList(listNode))
		}

		return results
	}

	/** Look up one user's username; undefined when the reply carried no entry for it. */
	async queryUsername(jid: string): Promise<UsernameLookupResult | undefined> {
		this.assertLive()
		const target = reqJid(jid, 'username query jid')
		// The RAW reply entries, not the accounted list (HB-591
		// addendum 4): the old `?? results[0]` fallback returned a
		// foreign user's entry for an unanswered target, and the
		// accounted list's synthesized null entry would masquerade
		// as an answer — an unanswered target is undefined here,
		// exactly as documented.
		const results = await this.queryUsernamesRaw([target])
		return results.find((entry) => entry.jid === target)
	}

	/**
	 * Run one recorded username Mex operation (HB-795
	 * addendum 94) with caller-supplied variables and
	 * return its payload. The query ids and the data-path
	 * family are recorded; the per-operation variable and
	 * response field shapes are not, so this transport
	 * moves bytes faithfully and interprets nothing — a
	 * caller that knows an operation's shape reads the
	 * payload itself. GraphQL errors and a response
	 * without exactly one family payload refuse
	 * structurally.
	 */
	async queryUsernameMex(operation: UsernameMexOperation, variables: Record<string, unknown>): Promise<unknown> {
		this.assertLive()
		const queryId = (USERNAME_MEX_QUERY_IDS as Record<string, string>)[operation as string]
		if (queryId === undefined) {
			fail('invalid-input', 'an unknown username mex operation was requested', { operation: String(operation) })
		}

		if (!variables || typeof variables !== 'object' || Array.isArray(variables)) {
			fail('invalid-input', 'username mex variables must be an object')
		}

		let body = ''
		try {
			body = JSON.stringify({ variables })
		} catch {
			fail('invalid-input', 'username mex variables are not JSON-serialisable')
		}

		const result = await adoptThenable(
			this.port.query({
				tag: 'iq',
				attrs: { type: 'get', to: SERVER_JID, xmlns: 'w:mex' },
				content: [{ tag: 'query', attrs: { query_id: queryId as string }, content: new TextEncoder().encode(body) }]
			})
		)
		requireIqResult(result, 'w:mex:username')
		const raw = textOf(childOf(result, 'result'))
		if (raw === undefined || raw.length === 0) {
			fail('invalid-response', 'a username mex response carried no result body')
		}

		let parsed: unknown
		try {
			parsed = JSON.parse(raw as string)
		} catch {
			fail('invalid-response', 'a username mex response body was not valid JSON')
		}

		const envelope = parsed as { errors?: unknown; data?: unknown }
		if (Array.isArray(envelope.errors) && envelope.errors.length > 0) {
			fail('mex-error', 'the username mex query was refused by the server', { operation: String(operation) })
		}

		return usernameMexPayloadOf(envelope.data)
	}

	/**
	 * DEFERRED (narrowed by HB-795 addendum 94): the Mex
	 * SET query id is recorded, but its variable and
	 * response shapes are not — sending invented variables
	 * could claim a name under terms the caller never
	 * stated, so nothing is fabricated here. The candidate
	 * value (and pin, when given) still runs through the
	 * recorded format rules first, so callers get format
	 * feedback today; queryUsernameMex carries the
	 * recorded transport for a caller holding the shape.
	 */
	async setUsername(username: string, pin?: string): Promise<never> {
		this.assertLive()
		validateUsernameFormat(username)
		if (pin !== undefined) {
			validateUsernamePin(pin)
		}

		throw new KernelError(
			'username/deferred-wire-shape',
			'the username set query id is recorded but its variable shape is not, so no claim is fabricated for it',
			{ surface: 'username-set', queryId: USERNAME_MEX_QUERY_IDS.set }
		)
	}
}
