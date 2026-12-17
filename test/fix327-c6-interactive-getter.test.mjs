// fix327-c6-interactive-getter.test.mjs — batch 3.0.27
// cluster C6-send item 97 (HB-1004 add. 338): the
// interactive encoder read record['buttons'] /
// record['cards'] (and the subtitle/footer/params reads
// beside them) without the pin-and-guard HB-1004 addendum
// 110 gave bodyText/headerTitle, so a throwing getter
// escaped buildMessageProto as a raw Error with no code.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { buildMessageProto } from '../dist/esm/services/message-proto.js'

const codeOf = (err) => (err !== null && typeof err === 'object' ? err.code : undefined)

const hostileInteractive = (field) => {
	const interactive = { bodyText: 'hello', buttons: [{ name: 'cta', paramsJson: '{"id":"a"}' }] }
	Object.defineProperty(interactive, field, {
		get() {
			throw new Error('hostile getter')
		}
	})
	return { interactive }
}

test('HB-1004 add.338: a throwing buttons getter refuses structured', () => {
	assert.throws(
		() => buildMessageProto(hostileInteractive('buttons')),
		(err) => codeOf(err) === 'content/invalid-interactive'
	)
})

test('HB-1004 add.338: a throwing cards getter refuses structured', () => {
	assert.throws(
		() => buildMessageProto(hostileInteractive('cards')),
		(err) => codeOf(err) === 'content/invalid-interactive'
	)
})

test('HB-1004 add.338: throwing subtitle/footer/params getters refuse structured', () => {
	for (const field of ['headerSubtitle', 'footerText', 'messageParamsJson']) {
		assert.throws(
			() => buildMessageProto(hostileInteractive(field)),
			(err) => codeOf(err) === 'content/invalid-interactive',
			`field ${field}`
		)
	}
})

test('HB-1004 add.338 control: a healthy interactive still encodes', () => {
	const bytes = buildMessageProto({ interactive: { bodyText: 'hello', buttons: [{ name: 'cta', paramsJson: '{"id":"a"}' }] } })
	assert.ok(bytes.length > 0)
	const cardBytes = buildMessageProto({
		interactive: { bodyText: 'pick', cards: [{ bodyText: 'card', buttons: [{ name: 'cta', paramsJson: '{"id":"b"}' }] }] }
	})
	assert.ok(cardBytes.length > 0)
})
