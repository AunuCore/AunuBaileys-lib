// fix326-b5-channel-status-post-dispose-epoch.test.mjs — batch 3.0.26 B5
// item 100 (HB-631 addendum 20): ChannelStatusService.postStatus
// asserted liveness only at its head — a metadata fetch
// settling after dispose still sent the status. Trials fail
// without the fix; controls pin the live post.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChannelStatusService } from '../dist/esm/services/newsletter-status.js'

const CHANNEL = '120363000000000111@newsletter'
const hasCode = (code) => (err) => err && err.code === code
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const makeRig = () => {
	const sent = []
	let releaseMetadata
	const held = new Promise((resolve) => {
		releaseMetadata = resolve
	})
	const port = {
		onNode: () => () => {},
		sendNode: (stanza) => { sent.push(stanza) } // fix2017: void ack; push() number is a refused primitive ack
	}
	const fetchMetadata = async (jid) => {
		await held
		return { id: jid, viewerRole: 'OWNER' }
	}
	const service = new ChannelStatusService(port, fetchMetadata)
	return { service, sent, releaseMetadata: () => releaseMetadata() }
}

test('item 100: a post whose metadata settles after dispose sends nothing', async () => {
	const { service, sent, releaseMetadata } = makeRig()
	const pending = service.postTextStatus(CHANNEL, 'halo')
	await tick()
	service.dispose()
	releaseMetadata()
	await assert.rejects(() => pending, hasCode('service/disposed'))
	assert.equal(sent.length, 0, 'the disposed service never posts')
})

test('item 100: a post crossing dispose -> start still sends nothing', async () => {
	const { service, sent, releaseMetadata } = makeRig()
	const pending = service.postTextStatus(CHANNEL, 'halo')
	await tick()
	service.dispose()
	service.start()
	releaseMetadata()
	await assert.rejects(() => pending, hasCode('service/disposed'), 'the stale lifecycle post refuses')
	assert.equal(sent.length, 0)
	service.dispose()
})

test('item 100 control: a live post sends as before', async () => {
	const { service, sent, releaseMetadata } = makeRig()
	releaseMetadata()
	const result = await service.postTextStatus(CHANNEL, 'halo')
	assert.equal(result.type, 'text')
	assert.equal(sent.length, 1)
	service.dispose()
	await assert.rejects(() => service.postTextStatus(CHANNEL, 'halo'), hasCode('service/disposed'))
	assert.equal(sent.length, 1, 'a post started after dispose departs nothing')
})
