// fix321-participants-update-partial-outcomes.test.mjs — 3.0.21
// regression tests (item 74, HB-852 addendum 3): participantsUpdate
// (groups and the community mirror) resolved as a partial success
// when the response named only some requested participants — the
// unnamed ones, and ones whose status was malformed, simply had no
// outcome. Every requested participant now earns an explicit
// outcome; an unanswered one is 'missing', never a silent success.
// Fully offline; fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)

const PARTICIPANTS = ['6281281@s.whatsapp.net', '6282282@s.whatsapp.net', '6286283@s.whatsapp.net']

const outcomePort = (entries) => ({
	onNode: () => () => {},
	sendNode: () => {},
	query: async () => iqResult([node('add', {}, entries)])
})

const byJid = (outcomes) => Object.fromEntries(outcomes.map((entry) => [entry.jid, entry.status]))

test('HB-852 add. 3: a response naming 1 of 3 participants gives the other two explicit missing outcomes', async () => {
	const bus = new TypedBus()
	const emitted = []
	bus.on('group-participants.update', (payload) => emitted.push(payload))
	const groups = new GroupsService(outcomePort([node('participant', { jid: '6281281@s.whatsapp.net' })]), bus)

	const outcomes = await groups.participantsUpdate('111@g.us', PARTICIPANTS, 'add')
	assert.equal(outcomes.length, 3, 'every requested participant has an outcome')
	assert.deepEqual(byJid(outcomes), {
		'6281281@s.whatsapp.net': '200',
		'6282282@s.whatsapp.net': 'missing',
		'6286283@s.whatsapp.net': 'missing'
	})
	assert.deepEqual(emitted, [{ id: '111@g.us', participants: ['6281281@s.whatsapp.net'], action: 'add' }], 'only the applied participant is emitted')
	groups.dispose()
})

test('HB-852 add. 3: a malformed status earns a missing outcome, not silence', async () => {
	const groups = new GroupsService(
		outcomePort([
			node('participant', { jid: '6281281@s.whatsapp.net' }),
			node('participant', { jid: '6282282@s.whatsapp.net', error: 'bogus' }),
			node('participant', { jid: '6286283@s.whatsapp.net', error: '403' })
		])
	)
	const outcomes = await groups.participantsUpdate('111@g.us', PARTICIPANTS, 'add')
	assert.deepEqual(byJid(outcomes), {
		'6281281@s.whatsapp.net': '200',
		'6282282@s.whatsapp.net': 'missing',
		'6286283@s.whatsapp.net': '403'
	})
	groups.dispose()
})

test('HB-852 add. 3 control: a full response keeps exactly its stated outcomes', async () => {
	const groups = new GroupsService(
		outcomePort([
			node('participant', { jid: '6281281@s.whatsapp.net' }),
			node('participant', { jid: '6282282@s.whatsapp.net', error: '403' }),
			node('participant', { jid: '6286283@s.whatsapp.net' })
		])
	)
	const outcomes = await groups.participantsUpdate('111@g.us', PARTICIPANTS, 'add')
	assert.deepEqual(outcomes, [
		{ jid: '6281281@s.whatsapp.net', status: '200' },
		{ jid: '6282282@s.whatsapp.net', status: '403' },
		{ jid: '6286283@s.whatsapp.net', status: '200' }
	])
	groups.dispose()
})

test('HB-852 add. 3: the community mirror fills missing outcomes the same way', async () => {
	const bus = new TypedBus()
	const emitted = []
	bus.on('group-participants.update', (payload) => emitted.push(payload))
	const communities = new CommunitiesService(
		outcomePort([
			node('participant', { jid: '6281281@s.whatsapp.net' }),
			node('participant', { jid: '6282282@s.whatsapp.net', error: 'bogus' })
		]),
		bus
	)

	const outcomes = await communities.communityParticipantsUpdate('111@g.us', PARTICIPANTS, 'add')
	assert.equal(outcomes.length, 3, 'every requested participant has an outcome')
	assert.deepEqual(byJid(outcomes), {
		'6281281@s.whatsapp.net': '200',
		'6282282@s.whatsapp.net': 'missing',
		'6286283@s.whatsapp.net': 'missing'
	})
	assert.deepEqual(emitted, [{ id: '111@g.us', participants: ['6281281@s.whatsapp.net'], action: 'add' }], 'only the applied participant is emitted')
	communities.dispose()
})
