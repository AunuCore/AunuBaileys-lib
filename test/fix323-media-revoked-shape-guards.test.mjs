// fix323-media-revoked-shape-guards.test.mjs — batch 3.0.23
// item 45 (HB-1004 addendum 212): Array.isArray probes on revoked
// proxy options/requests/content threw raw TypeErrors without a
// code at nine media sites. Every site now answers its
// structured verdict. Trials fail without the fix.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { RecentMessageStore, ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'
import { BoundedMap } from '../dist/esm/store/bounded-map.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const structured = (err) => err instanceof KernelError && typeof err.code === 'string'
const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}
const node = (tag, attrs = {}, content) => (content === undefined ? { tag, attrs } : { tag, attrs, content })
const makeSvc = () => {
	const port = {
		query: async () =>
			node('iq', { type: 'result' }, [node('media_conn', { auth: 'tok', ttl: '60' }, [node('host', { hostname: 'mmg.whatsapp.net' })])]),
		onNode: () => () => {},
		sendNode: () => {}
	}
	return new MediaService(port, undefined, { fetch: async () => ({ ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) }) })
}
const goodMessage = {
	id: 'm1',
	chatId: '628123@s.whatsapp.net',
	from: '628123@s.whatsapp.net',
	fromMe: false,
	timestamp: 1_700_000_000,
	content: { conversation: 'hi' }
}

test('item 45: MediaService construction and entry points refuse revoked options/requests structurally', async () => {
	const port = { query: async () => node('iq', { type: 'result' }, []), onNode: () => () => {}, sendNode: () => {} }
	assert.throws(() => new MediaService(port, undefined, revoked({})), hasCode('service/invalid-request'))
	const svc = makeSvc()
	await assert.rejects(svc.uploadMedia(new Uint8Array([1]), revoked({})), hasCode('service/invalid-request'))
	await assert.rejects(svc.downloadMedia(revoked({})), hasCode('service/invalid-request'))
})

test('item 45: PhotoReactions and the view-once surfaces refuse revoked shapes structurally', async () => {
	assert.throws(() => new PhotoReactions(revoked({})), hasCode('runtime/photo-reaction-invalid-options'))
	const downloader = new ViewOnceDownloader(async () => new Uint8Array(0))
	assert.throws(() => new ViewOnceDownloader(async () => new Uint8Array(0), revoked({})), hasCode('runtime/view-once-invalid-options'))
	assert.equal(downloader.onPlaceholderResend(revoked({})), 0, 'a revoked batch remembers nothing and throws nothing raw')
	await assert.rejects(downloader.downloadViewOnce({ ...goodMessage, content: revoked({}) }), structured)
	await assert.rejects(downloader.downloadViewOnce(goodMessage, { ...goodMessage, content: revoked({}) }), structured)
})

test('item 45: the recent store and BoundedMap refuse revoked options structurally', () => {
	assert.throws(() => new RecentMessageStore(revoked({})), hasCode('runtime/recent-store-invalid-options'))
	assert.throws(() => new BoundedMap(revoked({})), hasCode('config/invalid-options'))
	// Controls: plain options construct.
	assert.ok(new RecentMessageStore({}))
	assert.ok(new BoundedMap({ maxEntries: 4 }))
})
