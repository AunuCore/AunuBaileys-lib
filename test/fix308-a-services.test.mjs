// fix308-a-services.test.mjs — Batch A regression tests for release
// 3.0.8 (domain services):
// - HB-591 add. 5: ContactsService.onWhatsApp validates every
//   element at the boundary — a non-string element, an empty
//   string or a digit-less string is refused with
//   'service/invalid-request' instead of vanishing silently from
//   the results (the HB-591 contract: every requested number
//   appears exactly once).
// - HB-633 add. 4 (RE-OPENED — reported fixed in 3.0.7 Batch C but
//   the fix and its test never existed): inspectMediaDownload
//   honours the plaintext-blob exception — media whose
//   fileSha256 equals its fileEncSha256 downloads with NO media
//   key (MediaService.downloadMedia, HB-724), so the inspector no
//   longer reports it 'missing-media-key'.
//
// Fully offline, against a fake SessionPort / plain inputs.
import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

// ---- HB-591 add. 5: boundary validation in onWhatsApp -------------------------

test('HB-591 add. 5: onWhatsApp refuses non-string, empty and digit-less entries instead of dropping them silently', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('usync', {}, [node('list', {}, [])])])
	const contacts = new ContactsService(port)
	const invalidInputs = [[42], [null], [undefined], [''], ['abc'], ['+'], ['6281234567890', 42], ['6281234567890', 'abc']]
	for (const input of invalidInputs) {
		await assert.rejects(
			contacts.onWhatsApp(input),
			(err) => err instanceof KernelError && err.code === 'service/invalid-request',
			`input ${JSON.stringify(input)} must be refused, not silently shortened`
		)
	}

	assert.equal(port.queries.length, 0, 'a refused input never reaches the wire')
})

test('HB-591 add. 5: valid numbers still answer exactly once each (contract control)', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('usync', {}, [
				node('list', {}, [node('user', { jid: '628111@s.whatsapp.net' }, [node('contact', { type: 'in' }, '+628111')])])
			])
		])
	const contacts = new ContactsService(port)
	const results = await contacts.onWhatsApp(['628111', '628222'])
	assert.deepEqual(results, [
		{ jid: '628111@s.whatsapp.net', exists: true },
		{ jid: '628222@s.whatsapp.net', exists: false, verified: false }
	])
})

// ---- HB-633 add. 4: the plaintext-blob exception in the inspector -------------

const HASH_A = new Uint8Array(32).fill(7)
const HASH_B = new Uint8Array(32).fill(9)

test('HB-633 add. 4: a plaintext-blob media message without a media key inspects as ready', () => {
	const inspection = inspectMediaDownload({
		imageMessage: { fileSha256: HASH_A, fileEncSha256: new Uint8Array(HASH_A), directPath: '/o1/v/t24/f/plaintext.jpg' }
	})
	assert.equal(inspection.status, 'ready', 'equal hashes prove a plaintext blob — no key is required to download it')
	assert.equal(inspection.reason, 'ready')
	assert.equal(inspection.mediaType, 'image')
})

test('HB-633 add. 4: encrypted media without a key still reports missing-media-key; plaintext without a location reports missing-media-location', () => {
	const encrypted = inspectMediaDownload({
		imageMessage: { fileSha256: HASH_A, fileEncSha256: HASH_B, directPath: '/o1/v/t24/f/encrypted.jpg' }
	})
	assert.equal(encrypted.status, 'unavailable')
	assert.equal(encrypted.reason, 'missing-media-key', 'differing hashes mean an encrypted blob — the key is genuinely required')

	const noLocation = inspectMediaDownload({
		imageMessage: { fileSha256: HASH_A, fileEncSha256: new Uint8Array(HASH_A) }
	})
	assert.equal(noLocation.status, 'unavailable')
	assert.equal(noLocation.reason, 'missing-media-location', 'the plaintext exception skips only the key check, not the location check')

	const keyed = inspectMediaDownload({
		imageMessage: { fileSha256: HASH_A, fileEncSha256: HASH_B, mediaKey: new Uint8Array(32).fill(3), directPath: '/o1/v/t24/f/keyed.jpg' }
	})
	assert.equal(keyed.status, 'ready', 'a keyed encrypted message is ready as before')
})
