// Follow-up 3 regression tests for rich-message safety: the content
// nesting depth cap and the interactive silent-drop guards. Fully
// offline — builders and parsers over fabricated inputs and hand-built
// proto bytes only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, contentKindOf, parseMessageProto } from '../dist/esm/services/message-proto.js'

const isContentError = (code) => (err) => {
	assert.ok(err instanceof KernelError, `expected a KernelError, got ${err?.constructor?.name}: ${err?.message}`)
	assert.equal(err.code, code)
	return true
}

// ---- encode: forward / quoted-stub nesting ----------------------------------

const deepForward = (depth) => {
	let inner = { text: 'leaf' }
	for (let i = 0; i < depth; i++) {
		inner = { forward: { content: inner, score: 1 } }
	}

	return inner
}

const deepStub = (depth) => {
	let stub = { text: 'leaf' }
	for (let i = 0; i < depth; i++) {
		stub = {
			extendedText: {
				text: `l${i}`,
				quoted: { id: `q${i}`, chat: '628001@s.whatsapp.net', sender: '628002@s.whatsapp.net', stub }
			}
		}
	}

	return stub
}

test('rich depth: a forward chain of 32 encodes (cap boundary, control)', () => {
	const bytes = buildMessageProto(deepForward(32))
	assert.ok(bytes.length > 0)
})

test('rich depth: a forward chain of 33 fails with the structured depth error', () => {
	assert.throws(() => buildMessageProto(deepForward(33)), isContentError('content/depth-exceeded'))
})

test('rich depth: a forward chain of 1000 fails structured, not with a raw stack overflow', () => {
	assert.throws(() => buildMessageProto(deepForward(1000)), isContentError('content/depth-exceeded'))
})

test('rich depth: a cyclic forward fails structured, not with a raw stack overflow', () => {
	const cyclic = { forward: { content: null } }
	cyclic.forward.content = cyclic
	assert.throws(() => buildMessageProto(cyclic), isContentError('content/depth-exceeded'))
})

test('rich depth: a quoted stub chain of 32 encodes (cap boundary, control)', () => {
	const bytes = buildMessageProto(deepStub(32))
	assert.ok(bytes.length > 0)
})

test('rich depth: a quoted stub chain of 33 fails with the structured depth error', () => {
	assert.throws(() => buildMessageProto(deepStub(33)), isContentError('content/depth-exceeded'))
})

test('rich depth: a cyclic quoted stub fails structured, not with a raw stack overflow', () => {
	const cyclic = { extendedText: { text: 'x' } }
	cyclic.extendedText.quoted = { id: 'q', chat: '628001@s.whatsapp.net', sender: '628002@s.whatsapp.net', stub: cyclic }
	assert.throws(() => buildMessageProto(cyclic), isContentError('content/depth-exceeded'))
})

// ---- encode: interactive silent drops ---------------------------------------

test('rich interactive: a string buttons field fails structured instead of being dropped silently', () => {
	assert.throws(
		() => buildMessageProto({ interactive: { bodyText: 'x', buttons: 'nope' } }),
		isContentError('content/invalid-interactive')
	)
})

test('rich interactive: an empty buttons array fails structured instead of being dropped silently', () => {
	assert.throws(
		() => buildMessageProto({ interactive: { bodyText: 'x', buttons: [] } }),
		isContentError('content/invalid-interactive')
	)
})

test('rich interactive: an empty cards array fails structured instead of being dropped silently', () => {
	assert.throws(
		() => buildMessageProto({ interactive: { bodyText: 'x', cards: [] } }),
		isContentError('content/invalid-interactive')
	)
})

test('rich interactive: a numeric headerTitle fails structured instead of being dropped silently', () => {
	assert.throws(
		() => buildMessageProto({ interactive: { headerTitle: 42, bodyText: 'x' } }),
		isContentError('content/invalid-interactive')
	)
})

test('rich interactive: a numeric bodyText fails structured instead of being dropped silently', () => {
	assert.throws(
		() => buildMessageProto({ interactive: { headerTitle: 'H', bodyText: 42 } }),
		isContentError('content/invalid-interactive')
	)
})

// ---- parse: wire nesting ------------------------------------------------------

const textBytes = buildMessageProto({ text: 'leaf' })

const wrapViewOnce = (inner, depth) => {
	let bytes = inner
	for (let i = 0; i < depth; i++) {
		bytes = new ProtoWriter().bytesField(55, new ProtoWriter().bytesField(1, bytes).finish()).finish()
	}

	return bytes
}

const wrapLimitSharing = (inner, depth) => {
	let bytes = inner
	for (let i = 0; i < depth; i++) {
		bytes = new ProtoWriter().bytesField(99, new ProtoWriter().bytesField(1, bytes).finish()).finish()
	}

	return bytes
}

const nestCarousel = (depth) => {
	let card = new ProtoWriter().bytesField(2, new ProtoWriter().stringField(1, 'leaf').finish()).finish()
	for (let i = 0; i < depth; i++) {
		const carousel = new ProtoWriter().bytesField(1, card).varintField(2, 1).varintField(3, 1).finish()
		card = new ProtoWriter().bytesField(7, carousel).finish()
	}

	return new ProtoWriter().bytesField(45, card).finish()
}

const deepStubBytes = (depth) => {
	let stub = buildMessageProto({ text: 'leaf' })
	for (let i = 0; i < depth; i++) {
		const ctx = new ProtoWriter()
			.stringField(1, `q${i}`)
			.stringField(2, '628002@s.whatsapp.net')
			.bytesField(3, stub)
			.stringField(4, '628001@s.whatsapp.net')
			.finish()
		const ext = new ProtoWriter().stringField(1, `l${i}`).bytesField(17, ctx).finish()
		stub = new ProtoWriter().bytesField(6, ext).finish()
	}

	return stub
}

test('rich depth: view-once nesting of 32 parses (cap boundary, control)', () => {
	const parsed = parseMessageProto(wrapViewOnce(textBytes, 32))
	assert.equal(contentKindOf(parsed.content), 'text')
})

test('rich depth: view-once nesting of 33 fails with the structured depth error', () => {
	assert.throws(() => parseMessageProto(wrapViewOnce(textBytes, 33)), isContentError('content/depth-exceeded'))
})

test('rich depth: view-once nesting of 5000 fails structured, not with a raw stack overflow', () => {
	assert.throws(() => parseMessageProto(wrapViewOnce(textBytes, 5000)), isContentError('content/depth-exceeded'))
})

test('rich depth: limit-sharing nesting of 33 fails with the structured depth error', () => {
	assert.throws(() => parseMessageProto(wrapLimitSharing(textBytes, 33)), isContentError('content/depth-exceeded'))
})

test('rich depth: nested carousels of 33 fail with the structured depth error', () => {
	assert.throws(() => parseMessageProto(nestCarousel(33)), isContentError('content/depth-exceeded'))
})

test('rich depth: nested carousels of 10 still parse (control)', () => {
	const parsed = parseMessageProto(nestCarousel(10))
	assert.equal(contentKindOf(parsed.content), 'interactive')
})

test('rich depth: quoted-stub nesting of 33 degrades the stub and the parent parses', () => {
	// HB-609 add. 77 (batch 3.0.23): a quoted stub is a
	// preview — an over-deep stub degrades to absent instead
	// of failing the whole message parse.
	const parsed = parseMessageProto(deepStubBytes(33))
	assert.equal(contentKindOf(parsed.content), 'extendedText')
})

test('rich depth: quoted-stub nesting of 32 parses (cap boundary, control)', () => {
	const parsed = parseMessageProto(deepStubBytes(32))
	assert.equal(contentKindOf(parsed.content), 'extendedText')
})
