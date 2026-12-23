// fix311-1830 — HB-795 addendum 133: a media_conn host
// first advertised without a limit and then duplicated
// with maxContentLengthBytes kept no limit — the duplicate
// was dropped whole, so an oversize upload was fetched to
// a host that had advertised it would refuse. The duplicate
// now completes the limit. Fully offline.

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
	constructor(hosts) {
		this.hosts = hosts
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query() {
		return node('iq', { type: 'result' }, [
			node(
				'media_conn',
				{ auth: 'auth-token', ttl: '3600' },
				this.hosts.map((attrs) => node('host', attrs))
			)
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

const runUpload = async (hosts) => {
	let fetches = 0
	const media = new MediaService(new FakePort(hosts), undefined, {
		fetch: async (url) => {
			fetches += 1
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
	let error
	try {
		await media.uploadMedia(new Uint8Array(64).fill(7), { mediaType: 'image' })
	} catch (err) {
		error = err
	}

	return { error, fetches }
}

test('fix1830: sparse-then-limited duplicate host advertisement binds the limit', async () => {
	const { error, fetches } = await runUpload([
		{ hostname: 'good.example.test' },
		{ hostname: 'good.example.test', maxContentLengthBytes: '10' }
	])
	assert.equal(error?.code, 'service/media-too-large')
	assert.equal(fetches, 0)
})

test('fix1830 control: limited-then-sparse keeps the limit too', async () => {
	const { error, fetches } = await runUpload([
		{ hostname: 'good.example.test', maxContentLengthBytes: '10' },
		{ hostname: 'good.example.test' }
	])
	assert.equal(error?.code, 'service/media-too-large')
	assert.equal(fetches, 0)
})
