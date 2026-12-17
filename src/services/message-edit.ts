// Encrypted message-edit add-on decryption.
//
// Protocol facts this module relies on (behaviour specification):
// - An encrypted edit arrives as a secret-encrypted message node
//   whose secret type is MESSAGE_EDIT. The node carries the target
//   message key (its id is the original message id), the encrypted
//   payload, and a 12-byte IV.
// - The decryption key is HKDF-HMAC-SHA256 over the 32-byte message
//   secret of the original message:
//     info = utf8(originalMsgId) | utf8(senderJid) | utf8(editorJid) |
//            utf8('Message Edit') | 0x01
//     key0 = HMAC-SHA256(key = 32 zero bytes, data = messageSecret)
//     key  = HMAC-SHA256(key = key0, data = info)
//   That pair is the HKDF extract step plus the first (and only
//   needed) expand block, whose counter byte is the trailing 0x01 in
//   info. Both JIDs are normalised — device suffix stripped — before
//   they enter info.
// - The payload is AES-256-GCM ciphertext with the 16-byte tag
//   appended; the plaintext is a proto message decoded with this
//   tree's existing message decoder.
//
// The module is a standalone surface: the host pulls the add-on node
// out of an incoming message and calls decryptMessageEdit. Every
// validation breach is a structured KernelError with a stable code,
// never a raw throw.

import { createDecipheriv, createHmac } from 'node:crypto'

import { formatJid, parseJid } from '../kernel/codec/jid.js'
import { KernelError, safeErrorMessage } from '../kernel/errors.js'
import { copyIntrinsicBytes, intrinsicByteLength } from '../kernel/safe-render.js'
import type { ParsedMessage } from './message-proto.js'
import { parseMessageProto } from './message-proto.js'

export interface DecryptMessageEditInput {
	/** The incoming message carrying the add-on node, or the add-on node itself. */
	message: unknown
	/** The 32-byte secret of the original message. */
	messageSecret: Uint8Array
	/** Author of the original message. */
	senderJid: string
	/** Author of the edit add-on. */
	editorJid: string
}

export interface DecryptedMessageEdit {
	/** Id of the message being edited, taken from the add-on's target key. */
	originalMsgId: string
	/** The decrypted replacement message, decoded by the tree's message decoder. */
	message: ParsedMessage
}

const GCM_TAG_LENGTH = 16
const GCM_IV_LENGTH = 12
const MESSAGE_SECRET_LENGTH = 32

/** Secret-type tag of an edit add-on: the string form, or its numeric wire value. */
const isEditSecretType = (value: unknown): boolean => value === 'MESSAGE_EDIT' || value === 2

type RecordLike = Record<string, unknown>

// HB-1004 addenda 243/244: Array.isArray and instanceof
// both throw on a revoked proxy; the shape probes are
// guarded so a revoked host value takes the site's
// structured refusal instead of a raw TypeError.
const isBytes = (value: unknown): value is Uint8Array => {
	try {
		return value instanceof Uint8Array
	} catch {
		return false
	}
}

const isRecord = (value: unknown): value is RecordLike => {
	try {
		return typeof value === 'object' && value !== null && !Array.isArray(value) && !isBytes(value)
	} catch {
		return false
	}
}

// HB-1004 addendum 325: read one field of a host-supplied
// node or input record under a guard — a throwing getter
// (or a proxy trap) used to escape these public surfaces
// as a raw host throw with no code. The caller names the
// structured refusal its site already raises.
const isKernelErrorValue = (error: unknown): error is KernelError => {
	try {
		return error instanceof KernelError
	} catch {
		return false
	}
}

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

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

const hmacSha256 = (key: Uint8Array, data: Uint8Array): Uint8Array =>
	new Uint8Array(createHmac('sha256', key).update(data).digest())

const joinChunks = (chunks: Uint8Array[]): Uint8Array => {
	let total = 0
	for (const chunk of chunks) {
		total += chunk.length
	}

	const out = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		out.set(chunk, offset)
		offset += chunk.length
	}

	return out
}

/** Pull the add-on node out of a message-shaped value; the node itself is also accepted bare. */
const extractNode = (message: unknown): RecordLike | undefined => {
	if (!isRecord(message)) {
		return undefined
	}

	// HB-1004 addendum 325: the wrapper read and the
	// bare-node probes run under a guard — a throwing
	// getter or `in` trap answers "no node" here:
	// isEncryptedMessageEdit answers false over it, and
	// decryptMessageEdit raises its structured
	// payload-missing refusal.
	try {
		const wrapped = message['secretEncryptedMessage']
		if (isRecord(wrapped)) {
			return wrapped
		}

		if ('encPayload' in message || 'secretEncType' in message || 'targetMessageKey' in message) {
			return message
		}
	} catch {
		return undefined
	}

	return undefined
}

const requireSecret = (secret: unknown): Uint8Array => {
	// HB-1004 addendum 91: judge the intrinsic length — a
	// 16-byte secret claiming 32 through a shadowed length
	// derived a key from the wrong material instead of
	// refusing as message-edit-secret-invalid.
	if (!isBytes(secret) || intrinsicByteLength(secret) !== MESSAGE_SECRET_LENGTH) {
		throw new KernelError('messages/message-edit-secret-invalid', 'decrypting a message edit requires the original message secret as exactly 32 bytes', {
			length: isBytes(secret) ? intrinsicByteLength(secret) : -1
		})
	}

	return copyIntrinsicBytes(secret)
}

/** Normalise a JID for key derivation: it must parse as a JID, and any device suffix is stripped. */
const requireNormalisedJid = (value: unknown, role: 'sender' | 'editor'): string => {
	const parsed = typeof value === 'string' ? parseJid(value) : undefined
	if (parsed === undefined) {
		throw new KernelError('messages/message-edit-jid-invalid', `decrypting a message edit requires a valid ${role} JID`, {
			role,
			received: typeof value
		})
	}

	return formatJid(parsed.user, parsed.server)
}

const requireOriginalMsgId = (node: RecordLike): string => {
	// HB-1004 addendum 325: pin the target key and its id
	// under the guard — a throwing getter refuses as the
	// target-missing verdict this site already raises.
	const targetFail = (): never => {
		throw new KernelError('messages/message-edit-target-missing', 'the edit add-on target message key could not be read (an accessor threw)')
	}
	const key = hostRead(() => node['targetMessageKey'], targetFail)
	const id = isRecord(key) ? hostRead(() => key['id'], targetFail) : undefined
	// HB-1018 addendum 10: a whitespace-bearing target id is no
	// id — the length-only check derived a key for a ghost.
	if (typeof id !== 'string' || id.trim().length === 0 || /\s/.test(id)) {
		throw new KernelError('messages/message-edit-target-missing', 'the edit add-on carries no target message key id, so the original message is unknown')
	}

	return id
}

/** True when the value is a message (or bare node) carrying a MESSAGE_EDIT secret-encrypted add-on. */
export const isEncryptedMessageEdit = (message: unknown): boolean => {
	const node = extractNode(message)
	if (node === undefined) {
		return false
	}

	// HB-1004 addendum 325: an unreadable secret type is
	// not an edit — the predicate answers false instead
	// of letting the host throw escape raw.
	try {
		return isEditSecretType(node['secretEncType'])
	} catch {
		return false
	}
}

/**
 * Derive the AES-256-GCM key for one encrypted edit, following the
 * HKDF-HMAC-SHA256 schedule recorded at the top of this file. Inputs
 * are validated exactly as decryptMessageEdit validates them.
 */
export const deriveMessageEditKey = (messageSecret: Uint8Array, originalMsgId: string, senderJid: string, editorJid: string): Uint8Array => {
	const secret = requireSecret(messageSecret)
	// HB-1018 addendum 10: same whitespace refusal as
	// requireOriginalMsgId — ' ' / 'a b' resolved a 32-byte key.
	if (typeof originalMsgId !== 'string' || originalMsgId.trim().length === 0 || /\s/.test(originalMsgId)) {
		throw new KernelError('messages/message-edit-target-missing', 'deriving a message edit key requires the original message id')
	}

	const sender = requireNormalisedJid(senderJid, 'sender')
	const editor = requireNormalisedJid(editorJid, 'editor')
	const info = joinChunks([utf8(originalMsgId), utf8(sender), utf8(editor), utf8('Message Edit'), new Uint8Array([0x01])])
	const key0 = hmacSha256(new Uint8Array(MESSAGE_SECRET_LENGTH), secret)
	return hmacSha256(key0, info)
}

/** Decrypt one encrypted message-edit add-on and decode the replacement message it carries. */
export const decryptMessageEdit = (input: DecryptMessageEditInput): DecryptedMessageEdit => {
	if (!isRecord(input)) {
		throw new KernelError('messages/message-edit-payload-missing', 'decryptMessageEdit requires an input object carrying the edit add-on')
	}

	// HB-1004 addendum 325: pin every input and node read
	// under the guard — a throwing getter on the input
	// record or the add-on node refuses with the
	// structured code of the site that needed the value.
	const inputFail = (): never => {
		throw new KernelError('messages/message-edit-payload-missing', 'the decryptMessageEdit input could not be read (an accessor threw)')
	}
	const messageSecret = hostRead(() => input.messageSecret, inputFail)
	const inputMessage = hostRead(() => input.message, inputFail)
	const senderJid = hostRead(() => input.senderJid, inputFail)
	const editorJid = hostRead(() => input.editorJid, inputFail)
	const secret = requireSecret(messageSecret)
	const node = extractNode(inputMessage)
	if (node === undefined) {
		throw new KernelError('messages/message-edit-payload-missing', 'the message carries no secret-encrypted add-on node')
	}

	const secretEncType = hostRead(
		() => node['secretEncType'],
		(): never => {
			throw new KernelError('messages/message-edit-wrong-type', 'the secret-encrypted add-on type could not be read (an accessor threw)')
		}
	)
	if (!isEditSecretType(secretEncType)) {
		throw new KernelError('messages/message-edit-wrong-type', 'the secret-encrypted add-on is not a message edit', {
			secretEncType: typeof secretEncType
		})
	}

	const payloadRaw = hostRead(
		() => node['encPayload'],
		(): never => {
			throw new KernelError('messages/message-edit-payload-missing', 'the edit add-on payload could not be read (an accessor threw)')
		}
	)
	if (!isBytes(payloadRaw) || intrinsicByteLength(payloadRaw) === 0) {
		throw new KernelError('messages/message-edit-payload-missing', 'the edit add-on carries no encrypted payload')
	}

	// HB-1004 addendum 91: copy the intrinsic bytes once — the
	// gates and the tag slicing below must describe the same
	// payload a shadowed length claim cannot mis-slice.
	const payload = copyIntrinsicBytes(payloadRaw)
	const ivRaw = hostRead(
		() => node['encIv'],
		(): never => {
			throw new KernelError('messages/message-edit-iv-invalid', 'the edit add-on IV could not be read (an accessor threw)')
		}
	)
	if (!isBytes(ivRaw) || intrinsicByteLength(ivRaw) !== GCM_IV_LENGTH) {
		throw new KernelError('messages/message-edit-iv-invalid', 'the edit add-on IV must be exactly 12 bytes', {
			length: isBytes(ivRaw) ? intrinsicByteLength(ivRaw) : -1
		})
	}

	const iv = copyIntrinsicBytes(ivRaw)

	const originalMsgId = requireOriginalMsgId(node)
	const key = deriveMessageEditKey(secret, originalMsgId, senderJid, editorJid)

	if (payload.length <= GCM_TAG_LENGTH) {
		throw new KernelError('messages/message-edit-decrypt-failed', 'the edit payload is too short to carry a GCM tag')
	}

	let plaintext: Buffer
	try {
		const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(iv))
		decipher.setAuthTag(Buffer.from(payload.subarray(payload.length - GCM_TAG_LENGTH)))
		plaintext = Buffer.concat([decipher.update(Buffer.from(payload.subarray(0, payload.length - GCM_TAG_LENGTH))), decipher.final()])
	} catch (err) {
		throw new KernelError('messages/message-edit-decrypt-failed', `message edit decryption failed: ${safeErrorMessage(err)}`, {
			originalMsgId
		})
	}

	let message: ParsedMessage
	try {
		message = parseMessageProto(new Uint8Array(plaintext))
	} catch (err) {
		throw new KernelError('messages/message-edit-decode-failed', `the decrypted edit did not decode as a message: ${safeErrorMessage(err)}`, {
			originalMsgId
		})
	}

	return { originalMsgId, message }
}
