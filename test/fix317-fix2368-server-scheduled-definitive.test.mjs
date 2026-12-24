// fix2368 (HB-795 addendum 159): server-scheduled reveal
// material (sealed record, encIv/encPayload bytes, build
// input, parse records) carrying the definitive failure
// fields was still sealed/opened although the material
// read was stated failed. It now refuses the scheduled/*
// verdict of its own path. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	buildServerScheduledMessage,
	openScheduledMessage,
	parseServerScheduledMessage,
	sealScheduledMessage
} from '../dist/esm/services/scheduled.js'

const withFields = (value, fields) => Object.assign(value, fields)
const KEY = new Uint8Array(32).fill(7)
const IV = new Uint8Array(12).fill(3)
const serverInput = (patch = {}) => ({
	chatId: '628222@s.whatsapp.net',
	messageId: 'M1',
	content: { text: 'hi' },
	scheduleAtSeconds: 2000000000,
	nowSeconds: 1999999000,
	revealKey: new Uint8Array(KEY),
	revealKeyId: 'RK1',
	iv: new Uint8Array(IV),
	...patch
})
const sealed = () => sealScheduledMessage({ text: 'hi' }, KEY, { iv: IV })
const built = () => buildServerScheduledMessage(serverInput())

test('fix2368 control: lawful material seals, opens, builds and parses', () => {
	assert.equal(sealed().encPayload.length, 20)
	assert.deepEqual(openScheduledMessage(sealed(), KEY), { text: 'hi' })
	assert.equal(built().revealKeyId, 'RK1')
	assert.deepEqual(parseServerScheduledMessage(built().content, KEY).content, { text: 'hi' })
})

for (const [label, run, code] of [
	['seal options with an error field', () => sealScheduledMessage({ text: 'hi' }, KEY, { iv: IV, error: 'read failed' }), 'scheduled/invalid-input'],
	['seal IV with an error field', () => sealScheduledMessage({ text: 'hi' }, KEY, { iv: withFields(new Uint8Array(IV), { error: 'read failed' }) }), 'scheduled/reveal-iv-invalid'],
	['seal reveal key with acknowledged false', () => sealScheduledMessage({ text: 'hi' }, withFields(new Uint8Array(KEY), { acknowledged: false }), { iv: IV }), 'scheduled/reveal-key-invalid'],
	['sealed record with an error field', () => openScheduledMessage({ ...sealed(), error: 'read failed' }, KEY), 'scheduled/reveal-iv-invalid'],
	[
		'encIv bytes with an error field',
		() => openScheduledMessage({ encIv: withFields(new Uint8Array(sealed().encIv), { error: 'read failed' }), encPayload: sealed().encPayload }, KEY),
		'scheduled/reveal-iv-invalid'
	],
	[
		'encPayload bytes with errors',
		() => openScheduledMessage({ encIv: sealed().encIv, encPayload: withFields(new Uint8Array(sealed().encPayload), { errors: ['read failed'] }) }, KEY),
		'scheduled/reveal-decrypt-failed'
	],
	['build input with an error field', () => buildServerScheduledMessage(serverInput({ error: 'read failed' })), 'scheduled/invalid-input'],
	['build reveal key with an error field', () => buildServerScheduledMessage(serverInput({ revealKey: withFields(new Uint8Array(KEY), { error: 'read failed' }) })), 'scheduled/reveal-key-invalid'],
	['build IV with acknowledged false', () => buildServerScheduledMessage(serverInput({ iv: withFields(new Uint8Array(IV), { acknowledged: false }) })), 'scheduled/reveal-iv-invalid'],
	['parse outer record with an error field', () => parseServerScheduledMessage({ ...built().content, error: 'read failed' }, KEY), 'scheduled/invalid-input'],
	[
		'parse wrapped record with an error field',
		() => parseServerScheduledMessage({ secretEncryptedMessage: { ...built().content.secretEncryptedMessage, error: 'read failed' } }, KEY),
		'scheduled/invalid-input'
	],
	[
		'parse target key record with acknowledged false',
		() =>
			parseServerScheduledMessage(
				{
					secretEncryptedMessage: {
						...built().content.secretEncryptedMessage,
						targetMessageKey: { ...built().content.secretEncryptedMessage.targetMessageKey, acknowledged: false }
					}
				},
				KEY
			),
		'scheduled/invalid-input'
	],
	[
		'parse encIv bytes with an error field',
		() =>
			parseServerScheduledMessage(
				{
					secretEncryptedMessage: {
						...built().content.secretEncryptedMessage,
						encIv: withFields(new Uint8Array(built().content.secretEncryptedMessage.encIv), { error: 'read failed' })
					}
				},
				KEY
			),
		'scheduled/reveal-iv-invalid'
	],
	[
		'parse encPayload bytes with an error field',
		() =>
			parseServerScheduledMessage(
				{
					secretEncryptedMessage: {
						...built().content.secretEncryptedMessage,
						encPayload: withFields(new Uint8Array(built().content.secretEncryptedMessage.encPayload), { error: 'read failed' })
					}
				},
				KEY
			),
		'scheduled/reveal-decrypt-failed'
	],
	['parse reveal key with an error field', () => parseServerScheduledMessage(built().content, withFields(new Uint8Array(KEY), { error: 'read failed' })), 'scheduled/reveal-key-invalid']
]) {
	test(`fix2368: ${label} refuses ${code}`, () => {
		assert.throws(run, (err) => err.code === code)
	})
}

test('fix2368 contrast: an error-only sealed record refuses reveal-iv-invalid', () => {
	assert.throws(() => openScheduledMessage({ error: 'read failed' }, KEY), (err) => err.code === 'scheduled/reveal-iv-invalid')
})
