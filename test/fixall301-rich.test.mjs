// Fix-All 3.0.1, item D-1456-A: rich primitive builder tests.
//
// The builder compiles structured rich primitives into the rich response
// content shape (message field 97) through the ONE shared message-proto
// encoder, and wraps the same primitives as a pending edit in a protocol
// message. Primitives whose sub-message shape is not recorded in
// spec/content-catalog.md must surface as DEFERRED entries, never as
// invented wire fields and never as silent drops. Malformed primitives
// fail with structured content/* KernelErrors, never raw TypeErrors.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter, readProtoFields } from '../dist/esm/kernel/session/proto.js'
import { relayOutgoing } from '../dist/esm/services/content.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import {
	buildRichEdit,
	buildRichMessage,
	compileRichMessage,
	parseRichEdit,
	RICH_EDIT_PROTOCOL_TYPE
} from '../dist/esm/services/rich-message.js'

const hex = (bytes) => Buffer.from(bytes).toString('hex')
const specText = readFileSync(new URL('../spec/content-catalog.md', import.meta.url), 'utf8')
const specHexFor = (name) => {
	const match = new RegExp(`"name": "${name}",\\s*"shape": "[^"]*",\\s*"bytes": "([0-9a-f]+)"`).exec(specText)
	assert.ok(match, `spec carries a real hex vector named ${name}`)
	return match[1]
}

const keyRef = { chat: '628111@s.whatsapp.net', id: 'MSGKEY1', fromMe: true }

const structured = (fn, codePart) => {
	let caught
	try {
		fn()
	} catch (error) {
		caught = error
	}

	assert.ok(caught instanceof KernelError, `expected a KernelError, got ${caught}`)
	assert.ok(!(caught instanceof TypeError), 'must not be a raw TypeError')
	assert.ok(caught.code.startsWith('content/'), `code must be content/*, got ${caught.code}`)
	if (codePart !== undefined) {
		assert.ok(caught.code.includes(codePart), `code must include ${codePart}, got ${caught.code}`)
	}

	return caught
}

// ---- text primitive: compile, encode, decode parity -------------------------

test('rich builder: a single text primitive matches the catalog ai-rich vector byte for byte', () => {
	const built = buildRichMessage([{ kind: 'text', text: 'Ringkasan hasil untukmu.' }])
	assert.deepEqual(built.content, { aiRichResponse: { text: 'Ringkasan hasil untukmu.' } })
	assert.deepEqual(built.deferred, [])
	assert.equal(hex(built.protoBytes), specHexFor('ai-rich-basic'))
	assert.equal(hex(built.protoBytes), specHexFor('rich-builder-text-basic'))
	const parsed = parseMessageProto(built.protoBytes)
	assert.deepEqual(parsed.content, built.content)
})

test('rich builder: several text primitives keep order through encode -> decode', () => {
	const primitives = [
		{ kind: 'text', text: 'Paragraf pertama.' },
		{ kind: 'text', text: 'Paragraf kedua.' },
		{ kind: 'text', text: 'Paragraf ketiga.' }
	]
	const built = buildRichMessage(primitives)
	assert.deepEqual(built.content, {
		aiRichResponse: { text: 'Paragraf pertama.', additionalTexts: ['Paragraf kedua.', 'Paragraf ketiga.'] }
	})
	assert.equal(hex(built.protoBytes), specHexFor('rich-builder-multi-text'))
	const parsed = parseMessageProto(built.protoBytes)
	assert.deepEqual(parsed.content, built.content)
})

test('rich builder: generate and relay share one function (relay of a built rich message is byte-identical)', () => {
	const built = buildRichMessage([
		{ kind: 'text', text: 'Satu.' },
		{ kind: 'text', text: 'Dua.' }
	])
	const relayed = relayOutgoing(built.protoBytes)
	assert.equal(hex(relayed.protoBytes), hex(built.protoBytes))
})

test('rich builder: compile output feeds the shared encoder directly', () => {
	const compiled = compileRichMessage([{ kind: 'text', text: 'Langsung.' }])
	assert.equal(hex(buildMessageProto(compiled.content)), hex(buildRichMessage([{ kind: 'text', text: 'Langsung.' }]).protoBytes))
})

// ---- deferred families: validated, reported, never encoded ------------------

const DEFERRED_CASES = [
	['code', { kind: 'code', code: 'const total = 1 + 2', language: 'ts' }],
	['table', { kind: 'table', rows: [['Nama', 'Nilai'], ['Budi', '90']] }],
	['html', { kind: 'html', html: '<p>Halo</p>' }],
	['image', { kind: 'image', url: 'https://cdn.example.test/m/abc', caption: 'Foto' }],
	['imageV2', { kind: 'imageV2', url: 'https://cdn.example.test/m/def' }],
	['hscroll', { kind: 'hscroll', items: [{ id: 'i1', title: 'Satu' }, { id: 'i2', title: 'Dua' }] }],
	['sources', { kind: 'sources', sources: [{ title: 'Dokumen A', url: 'https://example.test/a' }] }],
	['tip', { kind: 'tip', text: 'Coba perintah ini.' }],
	['suggestions', { kind: 'suggestions', suggestions: ['Lanjutkan', 'Ringkas lagi'] }],
	['footer', { kind: 'footer', text: 'Dibuat otomatis' }],
	['footerAction', { kind: 'footerAction', label: 'Buka', url: 'https://example.test/open' }]
]

test('rich builder: every deferred family is reported per-primitive while the text still compiles', () => {
	for (const [kind, primitive] of DEFERRED_CASES) {
		const compiled = compileRichMessage([{ kind: 'text', text: 'Isi utama.' }, primitive])
		assert.deepEqual(compiled.content, { aiRichResponse: { text: 'Isi utama.' } }, kind)
		assert.equal(compiled.deferred.length, 1, kind)
		assert.equal(compiled.deferred[0].kind, kind)
		assert.equal(compiled.deferred[0].index, 1, kind)
		assert.match(compiled.deferred[0].reason, /content-catalog/, kind)
		const parsed = parseMessageProto(buildMessageProto(compiled.content))
		assert.deepEqual(parsed.content, compiled.content, kind)
	}
})

test('rich builder: a message with only deferred primitives is a structured refusal, not an empty rich message', () => {
	structured(() => compileRichMessage([{ kind: 'tip', text: 'Hanya tip.' }]), 'rich-no-encodable-primitive')
	structured(() => buildRichMessage([{ kind: 'footer', text: 'Hanya kaki.' }]), 'rich-no-encodable-primitive')
})

test('rich builder: citations and inline entities are validated then reported as deferred facets of their text', () => {
	const compiled = compileRichMessage([
		{
			kind: 'text',
			text: 'Hasil dari dokumen sumber.',
			citations: [{ startIndex: 0, endIndex: 5, title: 'Dokumen A' }],
			entities: [{ type: 'bold', offset: 0, length: 5 }]
		}
	])
	assert.deepEqual(compiled.content, { aiRichResponse: { text: 'Hasil dari dokumen sumber.' } })
	assert.deepEqual(
		compiled.deferred.map((entry) => entry.kind),
		['citation', 'inlineEntity']
	)
})

// ---- malformed input: structured errors only --------------------------------

test('rich builder: malformed primitive collections fail structured', () => {
	structured(() => compileRichMessage('bukan array'), 'rich-invalid')
	structured(() => compileRichMessage([]), 'rich-invalid')
	structured(() => compileRichMessage([null]), 'rich-invalid')
	structured(() => compileRichMessage([{ kind: 'tidak-dikenal', text: 'x' }]), 'rich-invalid')
	structured(() => compileRichMessage([{ text: 'tanpa kind' }]), 'rich-invalid')
	structured(
		() => compileRichMessage(Array.from({ length: 65 }, () => ({ kind: 'text', text: 'x' }))),
		'rich-invalid'
	)
})

test('rich builder: malformed text primitives fail structured', () => {
	structured(() => compileRichMessage([{ kind: 'text', text: '' }]), 'rich-invalid')
	structured(() => compileRichMessage([{ kind: 'text', text: 42 }]), 'rich-invalid')
	structured(() => compileRichMessage([{ kind: 'text' }]), 'rich-invalid')
})

test('rich builder: malformed citation and entity ranges fail structured (sanitized numbers)', () => {
	const base = { kind: 'text', text: 'Lima kata saja.' }
	structured(() => compileRichMessage([{ ...base, citations: [{ startIndex: 5, endIndex: 5 }] }]), 'rich-invalid')
	structured(() => compileRichMessage([{ ...base, citations: [{ startIndex: 0, endIndex: 999 }] }]), 'rich-invalid')
	structured(() => compileRichMessage([{ ...base, citations: [{ startIndex: Number.NaN, endIndex: 3 }] }]), 'rich-invalid')
	structured(() => compileRichMessage([{ ...base, citations: [{ startIndex: 0.5, endIndex: 3 }] }]), 'rich-invalid')
	structured(() => compileRichMessage([{ ...base, entities: [{ type: 'bold', offset: -1, length: 2 }] }]), 'rich-invalid')
	structured(() => compileRichMessage([{ ...base, entities: [{ type: 'bold', offset: 0, length: 0 }] }]), 'rich-invalid')
	structured(() => compileRichMessage([{ ...base, entities: [{ offset: 0, length: 2 }] }]), 'rich-invalid')
})

test('rich builder: malformed deferred primitives still fail structured (validation precedes deferral)', () => {
	structured(() => compileRichMessage([{ kind: 'text', text: 'Ok.' }, { kind: 'code', code: '' }]), 'rich-invalid')
	structured(() => compileRichMessage([{ kind: 'text', text: 'Ok.' }, { kind: 'table', rows: [] }]), 'rich-invalid')
	structured(() => compileRichMessage([{ kind: 'text', text: 'Ok.' }, { kind: 'table', rows: [['a'], [1]] }]), 'rich-invalid')
	structured(() => compileRichMessage([{ kind: 'text', text: 'Ok.' }, { kind: 'html', html: 7 }]), 'rich-invalid')
	structured(() => compileRichMessage([{ kind: 'text', text: 'Ok.' }, { kind: 'image', url: '' }]), 'rich-invalid')
	structured(() => compileRichMessage([{ kind: 'text', text: 'Ok.' }, { kind: 'hscroll', items: [{ id: 'i1' }] }]), 'rich-invalid')
	structured(() => compileRichMessage([{ kind: 'text', text: 'Ok.' }, { kind: 'sources', sources: [{ title: 'A' }] }]), 'rich-invalid')
	structured(() => compileRichMessage([{ kind: 'text', text: 'Ok.' }, { kind: 'suggestions', suggestions: ['ok', 3] }]), 'rich-invalid')
	structured(() => compileRichMessage([{ kind: 'text', text: 'Ok.' }, { kind: 'footerAction', label: '' }]), 'rich-invalid')
})

// ---- edit flow: pending edit via protocol message ---------------------------

test('rich edit: the wrapper is a protocol message of edit type carrying key and embedded rich message', () => {
	const edit = buildRichEdit(keyRef, [{ kind: 'text', text: 'Ringkasan hasil untukmu.' }])
	assert.equal(hex(edit.protoBytes), specHexFor('rich-builder-edit-basic'))
	const outer = readProtoFields(edit.protoBytes)
	const protocolBytes = outer.find((field) => field.field === 12)?.bytes
	assert.ok(protocolBytes, 'outer message carries protocol field 12')
	const protocol = readProtoFields(protocolBytes)
	const type = protocol.find((field) => field.field === 2)?.varint
	assert.equal(type, BigInt(RICH_EDIT_PROTOCOL_TYPE))
	assert.equal(RICH_EDIT_PROTOCOL_TYPE, 14)
	const embedded = protocol.find((field) => field.field === 14)?.bytes
	assert.ok(embedded, 'protocol message carries the edited message')
	assert.deepEqual(parseMessageProto(embedded).content, { aiRichResponse: { text: 'Ringkasan hasil untukmu.' } })
})

test('rich edit: parseRichEdit round-trips key and content built by buildRichEdit', () => {
	const edit = buildRichEdit(keyRef, [
		{ kind: 'text', text: 'Versi sunting satu.' },
		{ kind: 'text', text: 'Versi sunting dua.' },
		{ kind: 'tip', text: 'Tip tertunda.' }
	])
	assert.deepEqual(
		edit.deferred.map((entry) => entry.kind),
		['tip']
	)
	const parsed = parseRichEdit(edit.protoBytes)
	assert.deepEqual(parsed.key, keyRef)
	assert.deepEqual(parsed.content, edit.content)
	assert.deepEqual(parsed.content, {
		aiRichResponse: { text: 'Versi sunting satu.', additionalTexts: ['Versi sunting dua.'] }
	})
})

test('rich edit: malformed keys and non-edit bytes fail structured', () => {
	structured(() => buildRichEdit({ chat: '', id: 'X' }, [{ kind: 'text', text: 'Ok.' }]), 'rich-invalid')
	structured(() => buildRichEdit({ chat: '628111@s.whatsapp.net' }, [{ kind: 'text', text: 'Ok.' }]), 'rich-invalid')
	structured(() => buildRichEdit(null, [{ kind: 'text', text: 'Ok.' }]), 'rich-invalid')
	structured(() => parseRichEdit(buildMessageProto({ text: 'Bukan edit.' })), 'rich-edit')
	structured(() => parseRichEdit(new Uint8Array(0)), 'rich-edit')
	const notEdit = new ProtoWriter().bytesField(12, new ProtoWriter().varintField(2, 0).finish()).finish()
	structured(() => parseRichEdit(notEdit), 'rich-edit')
})
