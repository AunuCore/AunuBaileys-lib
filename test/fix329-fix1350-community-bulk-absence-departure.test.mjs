// fix329-fix1350 — HB-1073 addendum 4: the
// communities bulk absence eviction dropped a
// departed community from the cache without
// announcing the departure on the bus, while the
// groups twin announces group-participants.update
// remove (HB-795 addendum 69) — a host tracking
// membership from the bus kept the departed
// community forever. The absence eviction now
// announces the same departure.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

class IqPort {
	constructor(responder) { this.responder = responder; this.queries = [] }
	async query(q) { this.queries.push(q); return this.responder(q) }
	sendNode() {}
	onNode() { return () => {} }
	state() { return 'registered' }
	creds() { return { me: { id: '628111@s.whatsapp.net' }, registrationId: 1 } }
	get signal() { return undefined }
	get identity() { return undefined }
}

const iqResult = (content) => node('iq', { type: 'result' }, content)
const communityNode = (id) => node('community', { id, subject: `C${id}` }, [node('participant', { jid: '6281281@s.whatsapp.net' })])

test('HB-1073 add. 4: a bulk absence announces the departed community on the bus', async () => {
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (p) => events.push(`groups.update:[${p.groups.map((g) => g.id).join(',')}]`))
	bus.on('group-participants.update', (p) => events.push(`participants:${p.id}:${p.action ?? 'no-action'}`))
	let round = 0
	const port = new IqPort(() => {
		round += 1
		return iqResult([node('communities', {}, round === 1 ? [communityNode('111'), communityNode('222')] : [communityNode('111')])])
	})
	const communities = new CommunitiesService(port, bus)
	try {
		await communities.communityFetchAllParticipating()
		events.length = 0
		await communities.communityFetchAllParticipating()
		assert.ok(events.includes('participants:222@g.us:remove'), `the departure of 222 is announced (got [${events.join(' | ')}])`)
		assert.ok(events.includes('groups.update:[111@g.us]'), 'the surviving roster still publishes')
		events.length = 0
		await communities.communityFetchAllParticipating()
		assert.ok(!events.some((e) => e.endsWith(':remove')), 'a community already gone is not announced twice')
	} finally {
		communities.dispose()
	}
})
