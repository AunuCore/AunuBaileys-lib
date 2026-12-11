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

// ---- guarded node access ---------------------------------------------------

/** Children of a node, or an empty list when the node carries none. */
export const childrenOf = (node: BinaryNode | undefined): BinaryNode[] => {
	if (!node || !Array.isArray(node.content)) {
		return []
	}

	return node.content.filter((entry): entry is BinaryNode => typeof entry === 'object' && entry !== null && typeof entry.tag === 'string')
}

/** First child with the given tag, guarded. */
export const childOf = (node: BinaryNode | undefined, tag: string): BinaryNode | undefined => {
	return childrenOf(node).find((entry) => entry.tag === tag)
}

/** All children with the given tag, guarded. */
export const childrenNamed = (node: BinaryNode | undefined, tag: string): BinaryNode[] => {
	return childrenOf(node).filter((entry) => entry.tag === tag)
}

/** Text payload of a node: string content, or UTF-8 decoded bytes. */
export const textOf = (node: BinaryNode | undefined): string | undefined => {
	if (!node) {
		return undefined
	}

	if (typeof node.content === 'string') {
		return node.content
	}

	if (node.content instanceof Uint8Array) {
		return new TextDecoder().decode(node.content)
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
	const jid = attrOf(node, 'jid')
	if (jid && jid.trim().length > 0) {
		return jid
	}

	const phoneNumber = attrOf(node, 'phone_number')
	if (phoneNumber && phoneNumber.trim().length > 0) {
		if (phoneNumber.includes('@')) {
			return phoneNumber
		}

		const digits = phoneNumber.replace(/\D/g, '')
		if (digits.length > 0) {
			return `${digits}@s.whatsapp.net`
		}
	}

	const lid = attrOf(node, 'lid')
	return lid && lid.trim().length > 0 ? lid : undefined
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
