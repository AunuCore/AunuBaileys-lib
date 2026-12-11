// IQ transport helper shared by the L5 domain services.
//
// Every domain method in this layer is built on one pattern: build an
// iq stanza, hand it to SessionPort.query (the facade fills the id and
// matches the response), then parse the response defensively. Two
// invariants live here so no domain re-implements them badly:
//
// - a response stanza of type "error" (or carrying an <error> child)
//   always becomes a KernelError with code 'iq/error' that carries the
//   stanza's own code/text — never a fabricated success;
// - an empty or wrongly-shaped response is a structured error, never
//   an empty result dressed up as success.

import type { SessionPort } from '../client/client.js'
import type { BinaryNode } from '../kernel/codec/node.js'
import { KernelError } from '../kernel/errors.js'

/** The server JID most iq namespaces are addressed to (wire fact; inbound from decodes as '@s.whatsapp.net' — see isServerJid, HB-1029). */
export const SERVER_JID = 's.whatsapp.net'

/** True for the bare server JID in either spelling ('@s.whatsapp.net' as decoded inbound, 's.whatsapp.net' as some callers/fixtures write it) — HB-1029. */
export const isServerJid = (value: unknown): boolean =>
	value === SERVER_JID || value === '@s.whatsapp.net'

/** The group server JID used by group-level iq addressing (wire fact). */
export const GROUP_SERVER_JID = '@g.us'

// ---- identifier shape --------------------------------------------------------

// HB-1018 addendum 24 / HB-982 addendum 17: the whitespace-only guards
// across the domain services let C0/DEL control bytes (which are not
// \s) ride into ghost metadata, rosters, stanzas and patch indexes,
// and no identifier carried a length cap, so a megabyte-long id
// departed verbatim and was embedded whole in error context. One
// shared predicate: a clean identifier is a non-empty string of at
// most MAX_IDENTIFIER_LENGTH chars with no whitespace or control
// byte anywhere. Display text keeps its trim-empty guard elsewhere.
export const MAX_IDENTIFIER_LENGTH = 256

const IDENTIFIER_FORBIDDEN = /[\s\u0000-\u001f\u007f]/

export const isCleanIdentifier = (value: unknown): value is string =>
	typeof value === 'string' &&
	value.length > 0 &&
	value.length <= MAX_IDENTIFIER_LENGTH &&
	!IDENTIFIER_FORBIDDEN.test(value)

// ---- guarded node access ---------------------------------------------------

/**
 * HB-982 addendum 8 / HB-1004 addendum 60: the child helpers used to
 * filter the WHOLE content array (re-reading node.content and every
 * entry's tag) before callers sliced to their cap, and childOf
 * rescanned from zero per tag — a 100k-participant group node cost
 * ~20 full scans in one parse. Content is snapshotted once, entries
 * are walked directly, and a cap stops the walk as soon as it is
 * filled. iterateChildren yields each guarded entry with its tag
 * read exactly once, for single-pass parsers.
 */
export function* iterateChildren(node: BinaryNode | undefined): Generator<{ tag: string; node: BinaryNode }> {
	if (!node) {
		return
	}

	const content = node.content
	if (!Array.isArray(content)) {
		return
	}

	for (const entry of content) {
		if (typeof entry !== 'object' || entry === null) {
			continue
		}

		const tag: unknown = entry.tag
		if (typeof tag === 'string') {
			yield { tag, node: entry }
		}
	}
}

/** Children of a node (at most cap), or an empty list when the node carries none. */
export const childrenOf = (node: BinaryNode | undefined, cap = Number.POSITIVE_INFINITY): BinaryNode[] => {
	const children: BinaryNode[] = []
	if (cap <= 0) {
		return children
	}

	for (const { node: entry } of iterateChildren(node)) {
		children.push(entry)
		if (children.length >= cap) {
			break
		}
	}

	return children
}

/** First child with the given tag, guarded; stops at the match. */
export const childOf = (node: BinaryNode | undefined, tag: string): BinaryNode | undefined => {
	for (const entry of iterateChildren(node)) {
		if (entry.tag === tag) {
			return entry.node
		}
	}

	return undefined
}

/** All children with the given tag (at most cap), guarded. */
export const childrenNamed = (node: BinaryNode | undefined, tag: string, cap = Number.POSITIVE_INFINITY): BinaryNode[] => {
	const children: BinaryNode[] = []
	if (cap <= 0) {
		return children
	}

	for (const entry of iterateChildren(node)) {
		if (entry.tag === tag) {
			children.push(entry.node)
			if (children.length >= cap) {
				break
			}
		}
	}

	return children
}

/** Text payload of a node: string content, or UTF-8 decoded bytes. */
export const textOf = (node: BinaryNode | undefined): string | undefined => {
	if (!node) {
		return undefined
	}

	// HB-1004 addendum 60: snapshot content once — re-reading it per
	// branch let a flipping getter change the answer's type mid-check.
	const content = node.content
	if (typeof content === 'string') {
		return content
	}

	if (content instanceof Uint8Array) {
		return new TextDecoder().decode(content)
	}

	return undefined
}

/**
 * Resolve the participant id carried by a wire node: the `jid`
 * attribute wins, then `phone_number` normalised to a phone JID (a
 * bare digit string is not routable, so it never leaks downstream as
 * an id), then `lid`. Absent all three, the node names no participant.
 */
export const participantIdOf = (node: BinaryNode | undefined): string | undefined => {
	// HB-1018 addendum 2: a whitespace-only attribute names no
	// participant — it used to pass through verbatim, so a ghost
	// ' ' participant was emitted and entered the roster. Each
	// branch treats trim-empty as absent, the empty pattern.
	// HB-1018 addendum 24: internal whitespace and C0/DEL control
	// bytes name nobody either — '6281 11@…' entered the roster
	// verbatim under the trim-only guard. A jid/lid must be a clean
	// identifier; a bare phone number may still carry formatting
	// spaces (digits are extracted) but never control bytes.
	const jid = attrOf(node, 'jid')
	if (isCleanIdentifier(jid)) {
		return jid
	}

	const phoneNumber = attrOf(node, 'phone_number')
	if (phoneNumber && phoneNumber.length <= MAX_IDENTIFIER_LENGTH && !/[\u0000-\u001f\u007f]/.test(phoneNumber)) {
		if (phoneNumber.includes('@')) {
			if (isCleanIdentifier(phoneNumber)) {
				return phoneNumber
			}
		} else {
			const digits = phoneNumber.replace(/\D/g, '')
			if (digits.length > 0) {
				return `${digits}@s.whatsapp.net`
			}
		}
	}

	const lid = attrOf(node, 'lid')
	return isCleanIdentifier(lid) ? lid : undefined
}

/** Text payload of the first child with the given tag. */
export const childText = (node: BinaryNode | undefined, tag: string): string | undefined => {
	return textOf(childOf(node, tag))
}

/** A string attribute, or undefined when absent/not a string. */
export const attrOf = (node: BinaryNode | undefined, name: string): string | undefined => {
	const value = node?.attrs?.[name]
	return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Sanitise a wire number: non-finite or out-of-range input collapses to
 * the fallback instead of leaking NaN/Infinity downstream.
 */
export const sanitizeInt = (value: unknown, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number => {
	const num = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN
	if (!Number.isFinite(num)) {
		return fallback
	}

	return Math.min(max, Math.max(min, Math.trunc(num)))
}

/** Sanitise a caller-supplied count/limit into a bounded positive int. */
export const sanitizeLimit = (value: number | undefined, fallback: number, max: number): number => {
	if (value === undefined || !Number.isFinite(value)) {
		return fallback
	}

	return Math.min(max, Math.max(1, Math.trunc(value)))
}

// ---- stanza error handling ---------------------------------------------------

export interface StanzaErrorInfo {
	code?: string
	text?: string
}

/** Extract the <error> child of a stanza, if it carries one. */
export const stanzaErrorOf = (node: BinaryNode | undefined): StanzaErrorInfo | undefined => {
	if (!node) {
		return undefined
	}

	const errorNode = childOf(node, 'error')
	if (!errorNode && node.attrs?.type !== 'error') {
		return undefined
	}

	const source = errorNode ?? node
	const info: StanzaErrorInfo = {}
	const code = attrOf(source, 'code')
	if (code !== undefined) {
		info.code = code
	}

	const text = attrOf(source, 'text')
	if (text !== undefined) {
		info.text = text
	}

	return info
}

/** Throw the structured 'iq/error' for a stanza, when it is an error stanza. */
export const assertIqOk = (node: BinaryNode, operation: string): void => {
	const info = stanzaErrorOf(node)
	if (info) {
		throw new KernelError('iq/error', `${operation} failed on the server${info.text ? `: ${info.text}` : ''}`, {
			operation,
			...(info.code !== undefined ? { stanzaCode: info.code } : {}),
			...(info.text !== undefined ? { stanzaText: info.text } : {})
		})
	}
}

/** A response that is missing or not an iq stanza is a structured failure. */
export const requireIqResult = (node: BinaryNode | undefined, operation: string): BinaryNode => {
	if (!node || typeof node !== 'object' || node.tag !== 'iq') {
		throw new KernelError('iq/invalid-response', `${operation} received no usable iq response`, { operation })
	}

	assertIqOk(node, operation)
	return node
}

// ---- the client --------------------------------------------------------------

export interface IqRequest {
	to: string
	xmlns: string
	type: 'get' | 'set'
	child?: BinaryNode
	children?: BinaryNode[]
	timeoutMs?: number
	extraAttrs?: Record<string, string>
}

export class IqClient {
	constructor(private readonly port: SessionPort) {
		// HB-850: refuse a missing port at construction with a
		// structured error instead of letting the first query throw
		// a raw TypeError (mirrors the HB-776/HB-785 service guards).
		// Every service that builds its client here (newsletter,
		// mex-transport, privacy, business, …) inherits the guard.
		if (typeof port !== 'object' || port === null) {
			throw new KernelError('service/invalid-request', 'IqClient requires a session port', {})
		}
	}

	/** Build one iq stanza, send it through the port, and validate the reply. */
	async queryIq(request: IqRequest): Promise<BinaryNode> {
		const content: BinaryNode[] = []
		if (request.children) {
			content.push(...request.children)
		} else if (request.child) {
			content.push(request.child)
		}

		const node: BinaryNode = {
			tag: 'iq',
			attrs: {
				to: request.to,
				type: request.type,
				xmlns: request.xmlns,
				...(request.extraAttrs ?? {})
			},
			...(content.length > 0 ? { content } : {})
		}
		const result = await this.port.query(node, request.timeoutMs)
		return requireIqResult(result, `${request.xmlns}:${request.type}`)
	}

	/**
	 * Mex-style query: an iq to the server in the 'w:mex' namespace whose
	 * <query> child carries a JSON { variables } body keyed by query_id;
	 * the reply's <result> child is a JSON envelope { data, errors? } and
	 * the payload lives under data[dataPath]. Any deviation — GraphQL
	 * errors, non-JSON body, missing data path — is a structured error.
	 */
	async queryMex<T>(variables: Record<string, unknown>, queryId: string, dataPath: string): Promise<T> {
		// Serialise before the stanza is built: a circular structure or
		// a BigInt leaf makes JSON.stringify throw a raw TypeError, so
		// that failure is translated into a structured error here at
		// the boundary instead of escaping to the caller (HB-595).
		let body: string
		try {
			body = JSON.stringify({ variables })
		} catch {
			throw new KernelError('service/invalid-request', 'mex variables are not JSON-serialisable (circular structure or BigInt value)', {
				dataPath,
				queryId
			})
		}

		const result = await this.port.query({
			tag: 'iq',
			attrs: { type: 'get', to: SERVER_JID, xmlns: 'w:mex' },
			content: [
				{
					tag: 'query',
					attrs: { query_id: queryId },
					content: new TextEncoder().encode(body)
				}
			]
		})
		requireIqResult(result, 'w:mex')
		const resultChild = childOf(result, 'result')
		const raw = textOf(resultChild)
		if (raw === undefined || raw.length === 0) {
			throw new KernelError('service/invalid-response', 'mex response carried no result body', { dataPath })
		}

		let parsed: unknown
		try {
			parsed = JSON.parse(raw)
		} catch {
			throw new KernelError('service/invalid-response', 'mex response body was not valid JSON', { dataPath })
		}

		if (!parsed || typeof parsed !== 'object') {
			throw new KernelError('service/invalid-response', 'mex response body was not an object', { dataPath })
		}

		const envelope = parsed as { errors?: unknown; data?: unknown }
		if (Array.isArray(envelope.errors) && envelope.errors.length > 0) {
			const first = envelope.errors[0]
			const message =
				first && typeof first === 'object' && typeof (first as { message?: unknown }).message === 'string'
					? (first as { message: string }).message
					: 'unknown mex error'
			throw new KernelError('iq/error', `mex query failed: ${message}`, { dataPath, queryId })
		}

		if (!envelope.data || typeof envelope.data !== 'object') {
			throw new KernelError('service/invalid-response', 'mex response carried no data object', { dataPath })
		}

		const payload = (envelope.data as Record<string, unknown>)[dataPath]
		if (payload === undefined) {
			throw new KernelError('service/invalid-response', `mex response had no payload at "${dataPath}"`, { dataPath })
		}

		return payload as T
	}
}

/** Build a structured unsupported error for an out-of-scope surface. */
export const unsupportedError = (family: string, method: string, reason: string): KernelError => {
	return new KernelError('service/unsupported', `${family}.${method} is not supported by this session layer: ${reason}`, {
		family,
		method,
		reason
	})
}
