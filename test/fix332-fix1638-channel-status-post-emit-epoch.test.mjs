// fix332-fix1638-channel-status-post-emit-epoch —
// HB-631 addendum 33 (batch 3.0.32 item 70): the
// 'newsletter.status: posted' emit after the awaited
// sendNode carried no epoch recheck — a service disposed
// (or disposed and restarted) mid-send still published
// into the new lifecycle. The emit is now gated on the
// epoch the post pinned; the caller's result stands.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChannelStatusService } from '../dist/esm/services/newsletter-status.js'

const JID = '123@newsletter'
const fetchMetadata = async (jid) => ({ id: jid, viewerRole: 'OWNER' })

const runCase = async (duringSend) => {
	const emits = []
	let svc
	const port = {
		sendNode: async () => {
			duringSend(svc)
		}
	}
	const bus = {
		emit: (event, payload) => {
			emits.push(`${event}:${payload.status}`)
		}
	}
	svc = new ChannelStatusService(port, fetchMetadata, bus)
	const result = await svc.postTextStatus(JID, 'hello status')
	return { result, emits, svc }
}

test('control: without a dispose the posted emit fires once', async () => {
	const { result, emits, svc } = await runCase(() => {})
	assert.equal(result.type, 'text')
	assert.deepEqual(emits, ['newsletter.status:posted'])
	svc.dispose()
})

test('dispose during send keeps the result but publishes nothing', async () => {
	const { result, emits } = await runCase((svc) => {
		svc.dispose()
	})
	assert.equal(result.type, 'text')
	assert.deepEqual(emits, [])
})

test('dispose -> start during send publishes nothing into the new lifecycle', async () => {
	const { result, emits, svc } = await runCase((svc) => {
		svc.dispose()
		svc.start()
	})
	assert.equal(result.type, 'text')
	assert.deepEqual(emits, [])
	svc.dispose()
})
