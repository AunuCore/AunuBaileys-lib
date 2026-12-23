// fix311-1795 — HB-982 addendum 209: the media_conn host
// examined budget reset per candidate, so N candidates
// each scanned 8192 hosts (8192 x 8192 worst case). One
// shared examined budget now bounds the whole refresh.
// Fully offline.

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
	constructor(result) {
		this.result = result
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query() {
		return this.result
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

test('fix1795: host scans across candidates share one examined budget', async () => {
	let hostnameReads = 0
	const countingAttrs = {}
	Object.defineProperty(countingAttrs, 'hostname', {
		enumerable: true,
		get() {
			hostnameReads += 1
			return ''
		}
	})
	const candidates = []
	for (let c = 0; c < 16; c += 1) {
		const hosts = []
		for (let h = 0; h < 8192; h += 1) {
			hosts.push(node('host', countingAttrs))
		}

		candidates.push(node('media_conn', { auth: 'auth-token', ttl: '3600' }, hosts))
	}

	candidates.push(node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'good.example.test' })]))
	const result = node('iq', { type: 'result' }, candidates)
	let fetches = 0
	const media = new MediaService(new FakePort(result), undefined, {
		fetch: async () => {
			fetches += 1
			throw new Error('must not fetch')
		}
	})
	await assert.rejects(
		() => media.uploadMedia(new TextEncoder().encode('hello'), { mediaType: 'image' }),
		(err) => err.code === 'service/invalid-response'
	)
	assert.equal(fetches, 0)
	assert.ok(hostnameReads <= 8192, `hostname reads ${hostnameReads} must stay within one shared budget`)
})

test('fix1795 control: a valid candidate inside the budget still wins', async () => {
	const result = node('iq', { type: 'result' }, [
		node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: '' })]),
		node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'good.example.test' })])
	])
	const media = new MediaService(new FakePort(result), undefined, {
		fetch: async (url) => {
			const body = new TextEncoder().encode(
				JSON.stringify({ direct_path: '/v/blob', url: `https://${new URL(url).hostname}/v/blob` })
			)
			return {
				ok: true,
				status: 200,
				arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
			}
		}
	})
	const uploaded = await media.uploadMedia(new TextEncoder().encode('hello'), { mediaType: 'image' })
	assert.equal(uploaded.directPath, '/v/blob')
})
