// Fix 3.0.26 regression tests, cluster B6-content item 5
// (HB-1043 addendum 30): the media_conn refresh awaited the
// host query with no local bound — a query that never
// settled left the refresh creator and every joiner hanging
// past dispose. The refresh now races the service timeout
// and the generation's transfer abort, and the query itself
// carries timeoutMs. Fully offline: fake SessionPort only.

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

const mediaConnResult = (hosts, ttl = '3600') =>
	node('iq', { type: 'result' }, [
		node(
			'media_conn',
			{ auth: 'auth-token', ttl },
			hosts.map((hostname) => node('host', { hostname }))
		)
	])

class FakePort {
	constructor(responder) {
		this.queries = []
		this.responder = responder ?? null
	}

	sendNode() {}

	async query(queriedNode, timeoutMs) {
		this.queries.push({ node: queriedNode, timeoutMs })
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
	}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '111@s.whatsapp.net', name: 'Tester' }, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

test('HB-1043 add.30: a never-settling media_conn query times out for creator and joiner alike', async () => {
	const port = new FakePort(() => new Promise(() => {}))
	const media = new MediaService(port, undefined, { timeoutMs: 60 })
	const startedAt = Date.now()
	const creator = media.refreshMediaConn()
	const joiner = media.refreshMediaConn()
	const results = await Promise.allSettled([creator, joiner])
	assert.ok(Date.now() - startedAt < 2000, 'the refresh settles at its bound, not never')
	for (const result of results) {
		assert.equal(result.status, 'rejected')
		assert.equal(result.reason.code, 'service/media-timeout')
	}

	assert.equal(port.queries.length, 1, 'the joiner shares the one in-flight query')
	assert.equal(port.queries[0].timeoutMs, 60, 'the host query itself carries the bound')
})

test('HB-1043 add.30: dispose settles a stalled refresh with the disposed verdict', async () => {
	const port = new FakePort(() => new Promise(() => {}))
	const media = new MediaService(port, undefined, { timeoutMs: 5000 })
	const startedAt = Date.now()
	const pending = media.refreshMediaConn()
	setTimeout(() => media.dispose(), 30)
	await assert.rejects(pending, (error) => error.code === 'service/disposed')
	assert.ok(Date.now() - startedAt < 2000, 'dispose settles the refresh at once, not at the timeout')
})

test('HB-1043 add.30: a settling media_conn query still refreshes normally', async () => {
	const port = new FakePort(() => mediaConnResult(['mmg.whatsapp.net']))
	const media = new MediaService(port, undefined, { timeoutMs: 500 })
	const info = await media.refreshMediaConn()
	assert.deepEqual(
		info.hosts.map((host) => host.hostname),
		['mmg.whatsapp.net']
	)
})
