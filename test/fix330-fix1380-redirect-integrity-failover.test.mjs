// fix1380 (HB-877 addendum 21): a download whose serving
// path differed from the requested path — the explicit
// redirect walk landed elsewhere — judged its integrity
// failure as the terminal blob verdict, even though the
// bytes came from a different resource than the one the
// descriptor names. A redirected-path body now rides the
// untrusted flag, so its hash/MAC failure fails over to
// the next host like a host misreport; a body served from
// the requested path keeps the terminal verdict.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makePort = () => ({
	sendNode() {},
	async query() {
		return node('iq', { type: 'result' }, [
			node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'h1.example.test' }), node('host', { hostname: 'h2.example.test' })])
		])
	},
	onNode: () => () => {},
	state: () => 'registered',
	creds: () => ({ me: { id: '628111@s.whatsapp.net', name: 'Tester' }, registrationId: 42 })
})

const GOOD = new TextEncoder().encode('the real media payload, long enough to matter here')
const BAD = new TextEncoder().encode('the WRONG media payload, long enough to matter!!')
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const buffered = (bytes) => ({
	ok: true,
	status: 200,
	// A reported total proves completeness, so a requested-path
	// integrity failure is the blob's own verdict; without it
	// every clean-EOF body would already ride the untrusted
	// flag (HB-877 addendum 19) and the redirect distinction
	// could not be observed.
	headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(bytes.length) : null) },
	json: async () => {
		throw new Error('not json')
	},
	arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
})

const redirect = (location) => ({
	ok: false,
	status: 302,
	headers: { get: (name) => (name.toLowerCase() === 'location' ? location : null) },
	json: async () => {
		throw new Error('not json')
	},
	arrayBuffer: async () => new ArrayBuffer(0)
})

const request = () => {
	const digest = sha256(GOOD)
	return { mediaType: 'image', fileSha256: digest, fileEncSha256: digest, directPath: '/mms/image/xyz' }
}

test('fix1380: a redirected-path integrity failure fails over to the next host', async () => {
	const calls = []
	const fetch = async (url) => {
		calls.push(url)
		const parsed = new URL(url)
		if (parsed.hostname === 'h1.example.test' && parsed.pathname === '/mms/image/xyz') {
			return redirect('https://h1.example.test/mms/image/other')
		}
		if (parsed.hostname === 'h1.example.test') {
			return buffered(BAD)
		}
		return buffered(GOOD)
	}
	const media = new MediaService(makePort(), undefined, { fetch })
	const out = await media.downloadMedia(request())
	assert.deepEqual(out, GOOD, 'the second host serves the blob the descriptor names')
	assert.ok(calls.some((url) => url.startsWith('https://h2.example.test/')), 'the next host was tried')
	media.dispose()
})

test('fix1380 control: a requested-path integrity failure stays terminal', async () => {
	const calls = []
	const fetch = async (url) => {
		calls.push(url)
		return buffered(BAD)
	}
	const media = new MediaService(makePort(), undefined, { fetch })
	await assert.rejects(media.downloadMedia(request()), (err) => err instanceof KernelError && err.code === 'service/media-hash-mismatch')
	assert.ok(!calls.some((url) => url.startsWith('https://h2.example.test/')), 'no failover: the named resource itself refuted the hash')
	media.dispose()
})

test('fix1380 control: a redirected path serving the right blob resolves without failover', async () => {
	const calls = []
	const fetch = async (url) => {
		calls.push(url)
		const parsed = new URL(url)
		if (parsed.pathname === '/mms/image/xyz') {
			return redirect('https://h1.example.test/mms/image/other')
		}
		return buffered(GOOD)
	}
	const media = new MediaService(makePort(), undefined, { fetch })
	const out = await media.downloadMedia(request())
	assert.deepEqual(out, GOOD)
	assert.ok(!calls.some((url) => url.startsWith('https://h2.example.test/')), 'a good redirected body needs no second host')
	media.dispose()
})
