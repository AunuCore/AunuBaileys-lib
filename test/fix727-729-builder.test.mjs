// Regression + feature tests for the 3.0.3 fold-in item 35 (run-1697):
// D-1697-A — native URL + copy-code buttons with their recorded wire
// shapes (cta_url / cta_copy). Fully offline: the builder compiles
// through the shared encoder and the bytes round-trip through the
// message proto parser; the golden vector lives in
// spec/catalog-fragments/p2-builder.md.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { ButtonBuilder } from '../dist/esm/services/message-builder.js'

const hex = (bytes) => Buffer.from(bytes).toString('hex')

// HB-616 addendum 2: build() stamps the same per-instance
// messageSecret send() uses, so the golden vector records the shape
// and this helper appends the instance's own stamp for an exact match.
const withStampedSecret = (goldenHex, built) => {
	assert.ok(built.messageSecret, 'a secret-stamping kind must report its stamped secret')
	assert.equal(built.messageSecret.length, 32)
	return `${goldenHex}9a02221a20${hex(built.messageSecret)}`
}
const fragmentText = readFileSync(new URL('../spec/catalog-fragments/p2-builder.md', import.meta.url), 'utf8')
const fragmentHexFor = (name) => {
	const match = new RegExp(`"name": "${name}",\\s*"shape": "[^"]*",\\s*"bytes": "([0-9a-f]+)"`).exec(fragmentText)
	assert.ok(match, `fragment carries a real hex vector named ${name}`)
	return match[1]
}

const structured = (fn, codePart) => {
	let caught
	try {
		fn()
	} catch (error) {
		caught = error
	}

	assert.ok(caught instanceof KernelError, `expected a KernelError, got ${caught}`)
	assert.ok(caught.code.includes(codePart), `expected code to include ${codePart}, got ${caught.code}`)
	return caught
}

test('D-1697-A: URL + copy buttons encode with the recorded paramsJson and round-trip', () => {
	const built = new ButtonBuilder()
		.setBody('Pick an action.')
		.addUrl('Open Website', 'https://example.com')
		.addCopy('Copy Code', 'KODE-1')
		.build()
	assert.deepEqual(built.content.interactive.buttons, [
		{
			name: 'cta_url',
			paramsJson: '{"display_text":"Open Website","url":"https://example.com","merchant_url":"https://example.com"}'
		},
		{ name: 'cta_copy', paramsJson: '{"display_text":"Copy Code","id":"KODE-1","copy_code":"KODE-1"}' }
	])
	assert.deepEqual(built.deferred, [])
	assert.deepEqual(parseMessageProto(built.protoBytes).content, built.content)
	assert.equal(hex(built.protoBytes), withStampedSecret(fragmentHexFor('builder-button-url-copy'), built))
})

test('D-1697-A: a missing button text fails structured (never a raw throw)', () => {
	structured(() => new ButtonBuilder().addUrl('', 'https://example.com'), 'builder-invalid-input')
	structured(() => new ButtonBuilder().addCopy('', 'KODE-1'), 'builder-invalid-input')
	structured(() => new ButtonBuilder().addUrl(42, 'https://example.com'), 'builder-invalid-input')
	structured(() => new ButtonBuilder().addCopy('Copy', ''), 'builder-invalid-input')
})
