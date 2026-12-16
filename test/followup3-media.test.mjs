// Follow-up 3 regression tests for the media service: the upload
// failover attempt budget (HB-538). Fully offline — a scriptable fake
// SessionPort and fake fetches only, in the shape of the run-1447 probe.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

const mediaConnResult = (hostnames) =>
	iqResult([
		node('media_conn', { auth: 'auth-token', ttl: '3600' }, hostnames.map((hostname) => node('host', { hostname })))
	])

class FakePort {
	constructor(responder) {
		this.queries = []
		this.responder = responder
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query(q) {
		this.queries.push(q)
		return this.responder(q)
	}

	onNode() {
		return () => {}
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

const deadFetch = (counter) => async () => {
	counter.count += 1
	return { ok: false, status: 503, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) }
}

test('HB-538: rotating hostnames settle service/upload-failed after exactly the attempt budget', async () => {
	let n = 0
	const port = new FakePort(() => mediaConnResult([`rot-${++n}.example.test`]))
	const counter = { count: 0 }
	const media = new MediaService(port, undefined, { fetch: deadFetch(counter), timeoutMs: 5000 })
	await assert.rejects(
		() => media.uploadMedia(new TextEncoder().encode('hello media world'), { mediaType: 'image' }),
		(err) => err.code === 'service/upload-failed'
	)
	// The budget is 8 attempts: one initial media_conn query plus one
	// forced refresh after each of the first seven failures.
	assert.equal(counter.count, 8)
	assert.equal(port.queries.length, 8)
})

test('HB-538: a stable dead host list still settles after exactly its own size (control)', async () => {
	const port = new FakePort(() => mediaConnResult(['dead1.example.test', 'dead2.example.test']))
	const counter = { count: 0 }
	const media = new MediaService(port, undefined, { fetch: deadFetch(counter), timeoutMs: 5000 })
	await assert.rejects(
		() => media.uploadMedia(new TextEncoder().encode('hello media world'), { mediaType: 'image' }),
		(err) => err.code === 'service/upload-failed'
	)
	assert.equal(counter.count, 2)
})
