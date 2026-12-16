// Fix 3.0.26 regression tests, cluster B6-content item 29
// (HB-1004 addendum 306): MediaService validated the
// injected fetch for liveness but only typeof-checked the
// injected clock — a revoked callable answered 'function'
// at construction and failed raw at first use. The clock
// now takes the same live verdict as fetch.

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

class FakePort {
	async query() {
		return node('iq', { type: 'result' }, [node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'mmg.whatsapp.net' })])])
	}

	sendNode() {}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '111@s.whatsapp.net' }, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

test('HB-1004 add.306: a revoked clock callable is refused at construction', () => {
	const revocable = Proxy.revocable(() => 0, {})
	revocable.revoke()
	assert.throws(
		() => new MediaService(new FakePort(), undefined, { now: revocable.proxy }),
		(error) => error.code === 'service/invalid-request'
	)
})

test('HB-1004 add.306: a live clock constructs and drives the refresh', async () => {
	const media = new MediaService(new FakePort(), undefined, { now: () => Date.now() })
	const info = await media.refreshMediaConn()
	assert.equal(info.hosts[0].hostname, 'mmg.whatsapp.net')
})
