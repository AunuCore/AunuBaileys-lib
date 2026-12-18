// fix328-fix1263-community-bulk-zero-parse-refusal.test.mjs
// HB-795 add.72: a participating-communities answer
// whose records all failed to parse resolved {} and
// evicted every seen community, exactly like a lawful
// empty answer.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const C1 = '120363111111111111@g.us'
const C2 = '120363222222222222@g.us'
const iqResult = (content) => ({ tag: 'iq', attrs: { type: 'result' }, content })
const communityNode = (id, subject) => ({
	tag: 'community',
	attrs: { id, subject, size: '1' },
	content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' } }]
})

const makeService = () => {
	let bulkContent = []
	const events = []
	const port = {
		query: async (node) => {
			const child = node.content?.[0]
			if (child?.tag === 'participating') return iqResult(bulkContent)
			return iqResult([communityNode(node.attrs.to, 'Komunitas Cache')])
		}
	}
	const bus = { on: () => () => {}, emit: (event, payload) => { events.push([event, payload]) } }
	const svc = new CommunitiesService(port, bus)
	svc.start()
	return {
		svc,
		setBulk: (content) => { bulkContent = content },
		invalidationsFor: (id) => events.filter(([e, pl]) => e === 'group-participants.update' && pl.id === id).length
	}
}

test('fix1263: an all-malformed bulk answer refuses without evicting seen communities', async () => {
	const { svc, setBulk, invalidationsFor } = makeService()
	setBulk([{ tag: 'communities', attrs: {}, content: [communityNode(C1, 'Satu'), communityNode(C2, 'Dua')] }])
	const seeded = await svc.communityFetchAllParticipating()
	assert.deepEqual(Object.keys(seeded).sort(), [C1, C2].sort())
	const invBefore = invalidationsFor(C1) + invalidationsFor(C2)
	setBulk([{
		tag: 'communities', attrs: {}, content: [
			{ tag: 'community', attrs: { subject: 'Tanpa Id' }, content: [] },
			{ tag: 'community', attrs: { id: 'abc@g.us', subject: 'Id Hantu' }, content: [] }
		]
	}])
	await assert.rejects(svc.communityFetchAllParticipating(), (err) => err.code === 'communities/invalid-response')
	assert.equal(invalidationsFor(C1) + invalidationsFor(C2) - invBefore, 0)
	svc.dispose()
})

test('fix1263 control: a genuinely empty communities node stays a lawful empty answer', async () => {
	const { svc, setBulk } = makeService()
	setBulk([{ tag: 'communities', attrs: {}, content: [communityNode(C1, 'Satu')] }])
	await svc.communityFetchAllParticipating()
	setBulk([{ tag: 'communities', attrs: {}, content: [] }])
	const empty = await svc.communityFetchAllParticipating()
	assert.deepEqual(empty, {})
	svc.dispose()
})

test('fix1263 control: a mixed bulk answer still returns the parsed communities', async () => {
	const { svc, setBulk } = makeService()
	setBulk([{ tag: 'communities', attrs: {}, content: [communityNode(C2, 'Dua'), { tag: 'community', attrs: { subject: 'Rusak' }, content: [] }] }])
	const data = await svc.communityFetchAllParticipating()
	assert.deepEqual(Object.keys(data), [C2])
	svc.dispose()
})
