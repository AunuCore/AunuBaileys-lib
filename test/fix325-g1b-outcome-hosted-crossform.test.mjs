// fix325-g1b-outcome-hosted-crossform.test.mjs — batch 3.0.25 G1b
// item 266 (HB-795 addendum 56): outcome matching was exact-spelling plus a suffix bare branch — a hosted-form answer for a plain-form request of the same class read as missing and the applied roster change was never announced
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makePort = (entryAttrs) => ({
	onNode: () => () => {},
	sendNode: () => {},
	query: async () => node('iq', { type: 'result' }, [node('add', {}, [node('participant', entryAttrs)])])
})

test('item 266: a hosted PN answer earns the verdict for a plain PN request, named in the requested form', async () => {
	const bus = new TypedBus()
	const updates = []
	bus.on('group-participants.update', (payload) => updates.push(payload))
	const groups = new GroupsService(makePort({ jid: '628111@hosted' }), bus)
	const outcomes = await groups.participantsUpdate(GROUP, ['628111@s.whatsapp.net'], 'add')
	assert.deepEqual(outcomes, [{ jid: '628111@s.whatsapp.net', status: '200' }])
	assert.equal(updates.length, 1, 'the applied change is announced')
	assert.deepEqual(updates[0].participants, ['628111@s.whatsapp.net'])
	groups.dispose()
})

test('item 266: a hosted-LID answer earns the verdict for a plain LID request', async () => {
	const groups = new GroupsService(makePort({ jid: '628999@hosted.lid' }), new TypedBus())
	const outcomes = await groups.participantsUpdate(GROUP, ['628999@lid'], 'add')
	assert.deepEqual(outcomes, [{ jid: '628999@lid', status: '200' }])
	groups.dispose()
})

test('item 266: a plain answer earns the verdict for a hosted request, named in the hosted form', async () => {
	const groups = new GroupsService(makePort({ jid: '628111@s.whatsapp.net' }), new TypedBus())
	const outcomes = await groups.participantsUpdate(GROUP, ['628111@hosted'], 'add')
	assert.deepEqual(outcomes, [{ jid: '628111@hosted', status: '200' }])
	groups.dispose()
})

test('item 266: the community outcome matches the hosted form the same way', async () => {
	const communities = new CommunitiesService(makePort({ jid: '628111@hosted' }), new TypedBus())
	const outcomes = await communities.communityParticipantsUpdate(GROUP, ['628111@s.whatsapp.net'], 'add')
	assert.deepEqual(outcomes, [{ jid: '628111@s.whatsapp.net', status: '200' }])
	communities.dispose()
})

test('item 266 control: a same-userpart answer of the other class earns no verdict', async () => {
	const groups = new GroupsService(makePort({ jid: '628111@lid' }), new TypedBus())
	const outcomes = await groups.participantsUpdate(GROUP, ['628111@s.whatsapp.net'], 'add')
	assert.deepEqual(outcomes, [{ jid: '628111@s.whatsapp.net', status: 'missing' }], 'class differs and no pairing was stated — missing stays honest')
	groups.dispose()
})

test('item 266 control: an answer naming another participant still reads missing', async () => {
	const groups = new GroupsService(makePort({ jid: '628222@hosted' }), new TypedBus())
	const outcomes = await groups.participantsUpdate(GROUP, ['628111@s.whatsapp.net'], 'add')
	assert.deepEqual(outcomes, [{ jid: '628111@s.whatsapp.net', status: 'missing' }])
	groups.dispose()
})
