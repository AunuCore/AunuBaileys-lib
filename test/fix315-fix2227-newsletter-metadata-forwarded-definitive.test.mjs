// fix2227 (HB-888 addendum 5): newsletter metadata whose
// record, thread record, or name-text record carried a
// definitive refusal field still minted channel metadata,
// and a definitive forwarded-info record still became a
// forward attribution. Each now takes its parser's refusal
// verdict. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { normalizeForwardedNewsletterInfo, parseNewsletterMetadata } from '../dist/esm/services/newsletter.js'

const CHANNEL = '12345@newsletter'
const lawfulMetadata = () => ({ id: CHANNEL, thread_metadata: { name: { text: 'Chan' } } })

test('fix2227 control: lawful metadata and forwarded info parse', () => {
	const metadata = parseNewsletterMetadata(lawfulMetadata())
	assert.equal(metadata.id, CHANNEL)
	assert.equal(metadata.name, 'Chan')
	assert.equal(parseNewsletterMetadata({ id: CHANNEL, name: 'Chan', error: '', errors: [] }).name, 'Chan')
	const info = normalizeForwardedNewsletterInfo({ newsletterJid: CHANNEL, newsletterName: 'Chan' })
	assert.equal(info.newsletterJid, CHANNEL)
	assert.equal(info.newsletterName, 'Chan')
	assert.equal(info.serverMessageId, 1)
	assert.equal(info.forwardingScore, 1)
})

test('fix2227: a definitive metadata record refuses invalid-response', () => {
	for (const extra of [{ error: 'failed' }, { acknowledged: false }, { errors: ['failed'] }]) {
		assert.throws(
			() => parseNewsletterMetadata({ ...lawfulMetadata(), ...extra }),
			(err) => err.code === 'service/invalid-response',
			JSON.stringify(extra)
		)
	}
})

test('fix2227: a definitive thread record refuses instead of falling back', () => {
	for (const extra of [{ error: 'failed' }, { acknowledged: false }]) {
		assert.throws(
			() =>
				parseNewsletterMetadata({
					id: CHANNEL,
					name: 'Flat',
					thread_metadata: { name: { text: 'Chan' }, ...extra }
				}),
			(err) => err.code === 'service/invalid-response',
			JSON.stringify(extra)
		)
	}
})

test('fix2227: a definitive name-text record refuses instead of surfacing', () => {
	for (const extra of [{ error: 'failed' }, { acknowledged: false }]) {
		assert.throws(
			() =>
				parseNewsletterMetadata({
					id: CHANNEL,
					name: 'Flat',
					thread_metadata: { name: { text: 'Chan', ...extra } }
				}),
			(err) => err.code === 'service/invalid-response',
			JSON.stringify(extra)
		)
		assert.throws(
			() => parseNewsletterMetadata({ id: CHANNEL, name: { text: 'Chan', ...extra } }),
			(err) => err.code === 'service/invalid-response',
			JSON.stringify(extra)
		)
	}
})

test('fix2227: definitive forwarded info refuses invalid-request', () => {
	for (const extra of [{ error: 'failed' }, { acknowledged: false }]) {
		assert.throws(
			() => normalizeForwardedNewsletterInfo({ newsletterJid: CHANNEL, newsletterName: 'Chan', ...extra }),
			(err) => err.code === 'service/invalid-request',
			JSON.stringify(extra)
		)
	}
})

test('fix2227 contrast: error-only material refuses the same way', () => {
	assert.throws(
		() => parseNewsletterMetadata({ error: 'failed' }),
		(err) => err.code === 'service/invalid-response'
	)
	assert.throws(
		() => normalizeForwardedNewsletterInfo({ error: 'failed' }),
		(err) => err.code === 'service/invalid-request'
	)
})
