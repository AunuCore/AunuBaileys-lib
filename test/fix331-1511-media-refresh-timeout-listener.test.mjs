// fix331-fix1511 — batch 3.0.31 (HB-698 addendum 54,
// run-3061): the performRefresh timeout settle path
// rejected without removing the abort listener on the
// generation's transferAbort signal — cleanup was
// deferred to the losing query's settlement, so a query
// that never settles (the stall the local bound exists
// for) left one listener per stalled refresh without
// bound. The timer now releases the listener itself,
// mirroring fetchWithTimeout's finish(). Fully offline.

import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const mediaConnResult = (auth, hosts) =>
	node('iq', { type: 'result' }, [
		node('media_conn', { auth, ttl: '3600' }, hosts.map((hostname) => node('host', { hostname })))
	])

class FakePort {
	constructor(responder) {
		this.responder = responder
		this.queries = 0
	}

	async query(queriedNode) {
		this.queries += 1
		return this.responder(queriedNode, this.queries)
	}
}

const listenerCount = (svc) => getEventListeners(svc.transferAbort.signal, 'abort').length

test('fix1511 control: a settling query cleans its listener up', async () => {
	const port = new FakePort(() => mediaConnResult('auth-1', ['mmg.whatsapp.net']))
	const svc = new MediaService(port, undefined, { now: () => 1_700_000_000_000, timeoutMs: 30 })
	await svc.refreshMediaConn(true)
	assert.equal(listenerCount(svc), 0)
})

test('fix1511: never-settling queries leave no listener behind per stalled refresh', async () => {
	const port = new FakePort(() => new Promise(() => {}))
	const svc = new MediaService(port, undefined, { now: () => 1_700_000_000_000, timeoutMs: 30 })
	for (let i = 0; i < 3; i++) {
		await assert.rejects(svc.refreshMediaConn(true), (err) => err?.code === 'service/media-timeout')
		assert.equal(listenerCount(svc), 0, `listener count after stalled refresh ${i + 1}`)
	}

	assert.equal(port.queries, 3)
	svc.dispose()
	assert.equal(listenerCount(svc), 0)
})

test('fix1511: the listener is gone at timeout, not only after a late settlement', async () => {
	let settle
	const port = new FakePort(
		() =>
			new Promise((resolve) => {
				settle = resolve
			})
	)
	const svc = new MediaService(port, undefined, { now: () => 1_700_000_000_000, timeoutMs: 30 })
	await assert.rejects(svc.refreshMediaConn(true), (err) => err?.code === 'service/media-timeout')
	assert.equal(listenerCount(svc), 0)
	settle(mediaConnResult('auth-late', ['mmg.whatsapp.net']))
	await new Promise((resolve) => setTimeout(resolve, 10))
	assert.equal(listenerCount(svc), 0)
})
