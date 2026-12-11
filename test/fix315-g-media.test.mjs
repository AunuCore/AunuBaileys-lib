// fix315-g-media.test.mjs — 3.0.15 regression test (heartbeat
// run-2558, media focus):
// - HB-676 add. 31: MediaService.clockNow did not sanitize
//   non-finite readings — a transient Infinity stamped into
//   fetchedAt pinned the media_conn cache forever after the
//   clock recovered, and NaN forced a query on every call.
// Fully offline: fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const makeSvc = (now) => {
	let queries = 0
	const port = {
		query: async () => {
			queries += 1
			return {
				tag: 'iq',
				attrs: { type: 'result' },
				content: [
					{
						tag: 'media_conn',
						attrs: { auth: 'AUTH', ttl: '60' },
						content: [{ tag: 'host', attrs: { hostname: 'mmg.whatsapp.net' } }]
					}
				]
			}
		},
		onNode: () => () => {},
		sendNode: () => {}
	}
	return { svc: new MediaService(port, undefined, { now }), queries: () => queries }
}

test('HB-676 add. 31: transient Infinity clock does not pin the media_conn cache', async () => {
	let clock = Number.POSITIVE_INFINITY
	const { svc, queries } = makeSvc(() => clock)
	const first = await svc.refreshMediaConn()
	assert.ok(Number.isFinite(first.fetchedAt), 'fetchedAt is a finite wall-clock stamp')
	clock = first.fetchedAt + 61_000
	await svc.refreshMediaConn()
	assert.equal(queries(), 2, 'cache expires normally once the clock recovers')
})

test('HB-676 add. 31: NaN clock does not force a query on every call', async () => {
	const { svc, queries } = makeSvc(() => Number.NaN)
	const first = await svc.refreshMediaConn()
	assert.ok(Number.isFinite(first.fetchedAt))
	await svc.refreshMediaConn()
	assert.equal(queries(), 1, 'the cached conn is reused within its ttl')
})
