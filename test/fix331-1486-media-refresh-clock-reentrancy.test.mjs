// fix331-fix1486 — batch 3.0.31 (HB-698 addendum 50,
// run-3054): refreshMediaConn read cachedConn.fetchedAt
// after calling the host clock, with no snapshot and no
// post-clock generation check — a clock that reentrantly
// disposed the service escaped a raw TypeError instead
// of the structured service/disposed verdict. The cache
// is now snapshotted before the clock read and the
// generation re-checked after it. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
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

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('fix1486 control: a plain clock serves the cache hit without a second query', async () => {
	const port = new FakePort(() => mediaConnResult('auth-1', ['mmg.whatsapp.net']))
	const svc = new MediaService(port, undefined, { now: () => 1_700_000_000_000 })
	assert.equal((await svc.refreshMediaConn(false)).auth, 'auth-1')
	assert.equal((await svc.refreshMediaConn(false)).auth, 'auth-1')
	assert.equal(port.queries, 1)
})

test('fix1486: a clock disposing during the cache-age read answers service/disposed, never a raw TypeError', async () => {
	const port = new FakePort(() => mediaConnResult('auth-1', ['mmg.whatsapp.net']))
	let svc
	let calls = 0
	svc = new MediaService(port, undefined, {
		now: () => {
			calls += 1
			if (calls === 2) {
				svc.dispose()
			}

			return 1_700_000_000_000
		}
	})
	assert.equal((await svc.refreshMediaConn(false)).auth, 'auth-1')
	await assert.rejects(svc.refreshMediaConn(false), hasCode('service/disposed'))
})

test('fix1486: a dispose+start+refresh cycle inside the clock leaves the stale outer call disposed', async () => {
	let authSeq = 0
	const port = new FakePort(() => mediaConnResult(`auth-${++authSeq}`, ['mmg.whatsapp.net']))
	let svc
	let calls = 0
	let inner = null
	svc = new MediaService(port, undefined, {
		now: () => {
			calls += 1
			if (calls === 2) {
				svc.dispose()
				svc.start()
				inner = svc.refreshMediaConn(true)
			}

			return 1_700_000_000_000
		}
	})
	assert.equal((await svc.refreshMediaConn(false)).auth, 'auth-1')
	await assert.rejects(svc.refreshMediaConn(false), hasCode('service/disposed'))
	assert.equal((await inner).auth, 'auth-2')
})
