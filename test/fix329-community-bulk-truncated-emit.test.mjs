// fix329-community-bulk-truncated-emit.test.mjs —
// batch 3.0.29 item 58 (HB-897 addendum 15, fix1325): the
// community bulk pass emitted roster-truncated records on
// groups.update — a host replacing its complete roster
// with the partial one (size stated, participants cut by
// a spent budget) lost the roster outright. Truncated
// records now stay in the return value but are withheld
// from the bulk emit, mirroring the group bulk pass.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)
const participant = (jid) => node('participant', { jid })
const junk = (count) => Array.from({ length: count }, () => node('junk', {}))

class FakePort {
	constructor(responder) {
		this.responder = responder
		this.handlers = new Map()
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query() {
		return this.responder()
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) this.handlers.set(tag, new Set())
		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	creds() {
		return { me: this.me }
	}
}

const runBulk = async (communityNode) => {
	const port = new FakePort(() => iqResult([node('communities', {}, [communityNode])]))
	const bus = new TypedBus()
	const emits = []
	bus.on('groups.update', (p) => emits.push(p))
	const svc = new CommunitiesService(port, bus)
	const data = await svc.communityFetchAllParticipating()
	return { data, emitted: emits.flatMap((e) => e.groups ?? []) }
}

const GID = '120363000000000001@g.us'

test('fix1325: a roster-truncated community record is withheld from the bulk emit but stays in the return', async () => {
	const truncated = node('community', { id: GID, size: '2', subject: 'Komunitas' }, [
		...junk(8193),
		participant('628111@s.whatsapp.net'),
		participant('628222@s.whatsapp.net')
	])
	const { data, emitted } = await runBulk(truncated)
	assert.ok(data[GID] !== undefined, 'the return value still carries the record')
	assert.equal(data[GID].size, 2)
	assert.equal(emitted.length, 0, 'the truncated record must not reach groups.update')
})

test('fix1325 control: a whole community record still emits with its roster', async () => {
	const whole = node('community', { id: GID, size: '2', subject: 'Komunitas' }, [
		participant('628111@s.whatsapp.net'),
		participant('628222@s.whatsapp.net')
	])
	const { data, emitted } = await runBulk(whole)
	assert.equal(data[GID].participants.length, 2)
	assert.equal(emitted.length, 1)
	assert.equal(emitted[0].participants.length, 2)
})
