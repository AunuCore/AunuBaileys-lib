// fix311-1827 — HB-775 addendum 18: MediaService fetch/now
// options were snapshotted without binding, so method
// ports keeping state on `this` wrote onto the service
// instead of their options object. Fully offline.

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
	constructor() {
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query() {
		return node('iq', { type: 'result' }, [
			node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'good.example.test' })])
		])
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

test('fix1827: method fetch/now ports run with the options object as this', async () => {
	let fetchesOnOptions = 0
	let nowsOnOptions = 0
	const options = {
		async fetch(url) {
			if (this === options) {
				fetchesOnOptions += 1
			}

			const body = new TextEncoder().encode(
				JSON.stringify({ direct_path: '/v/blob', url: `https://${new URL(url).hostname}/v/blob` })
			)
			return {
				ok: true,
				status: 200,
				arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
			}
		},
		now() {
			if (this === options) {
				nowsOnOptions += 1
			}

			return Date.now()
		}
	}
	const media = new MediaService(new FakePort(), undefined, options)
	const uploaded = await media.uploadMedia(new TextEncoder().encode('hello'), { mediaType: 'image' })
	assert.equal(uploaded.directPath, '/v/blob')
	assert.ok(fetchesOnOptions >= 1, 'fetch ran with the options object as this')
	assert.ok(nowsOnOptions >= 1, 'clock ran with the options object as this')
})
