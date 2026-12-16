// fix323-groups-outcome-crossform-identity.test.mjs — batch
// 3.0.23 group G1 item 67 (HB-852 addendum 6): the outcome
// scan matched one identity form per entry, so a LID-era
// answer naming the requested participant only through its
// PN<->LID pairing field was dropped — an explicit 403 and
// an applied 200 both read as 'missing', and the applied
// add earned no roster-change emit. Matching now covers
// every valid identity form the entry states (the roster
// identities pattern), the dedupe key is the matched
// requested identity, and the outcome names that requested
// form. A same-domain pairing field naming a different
// userpart still names someone else (HB-849 addendum 16).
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

const outcomePort = (entries) => ({
	onNode: () => () => {},
	sendNode: () => {},
	query: async () => iqResult([node('add', {}, entries)])
})

const PN = '628111@s.whatsapp.net'
const PN_OTHER = '628222@s.whatsapp.net'
const LID = '628555@lid'

test('HB-852 add. 6: a LID-form answer credits the requested PN through its pairing field', async () => {
	const bus = new TypedBus()
	const emitted = []
	bus.on('group-participants.update', (payload) => emitted.push(payload))
	const groups = new GroupsService(
		outcomePort([node('participant', { jid: LID, phone_number: '628111', error: '403' })]),
		bus
	)
	const outcomes = await groups.participantsUpdate('111@g.us', [PN], 'add')
	assert.deepEqual(outcomes, [{ jid: PN, status: '403' }], 'the explicit 403 survives the cross-form answer')
	assert.equal(emitted.length, 0, 'a rejected add earns no roster-change emit')
	groups.dispose()
})

test('HB-852 add. 6 control: a phone_number-only answer still credits its verdict', async () => {
	const groups = new GroupsService(
		outcomePort([node('participant', { phone_number: '628111', error: '403' })]),
		new TypedBus()
	)
	assert.deepEqual(await groups.participantsUpdate('111@g.us', [PN], 'add'), [{ jid: PN, status: '403' }])
	groups.dispose()
})

test('HB-852 add. 6: a PN-form answer credits the requested LID and emits the applied add', async () => {
	const bus = new TypedBus()
	const emitted = []
	bus.on('group-participants.update', (payload) => emitted.push(payload))
	const groups = new GroupsService(outcomePort([node('participant', { jid: PN, lid: LID })]), bus)
	const outcomes = await groups.participantsUpdate('111@g.us', [LID], 'add')
	assert.deepEqual(outcomes, [{ jid: LID, status: '200' }], 'the applied add is credited in the requested form')
	assert.deepEqual(emitted, [{ id: '111@g.us', participants: [LID], action: 'add' }])
	groups.dispose()
})

test('HB-852 add. 6 control: a plain same-form answer is unchanged', async () => {
	const bus = new TypedBus()
	const emitted = []
	bus.on('group-participants.update', (payload) => emitted.push(payload))
	const groups = new GroupsService(outcomePort([node('participant', { jid: PN })]), bus)
	assert.deepEqual(await groups.participantsUpdate('111@g.us', [PN], 'add'), [{ jid: PN, status: '200' }])
	assert.deepEqual(emitted, [{ id: '111@g.us', participants: [PN], action: 'add' }])
	groups.dispose()
})

test('HB-852 add. 6: the community mirror credits the cross-form answer the same way', async () => {
	const communities = new CommunitiesService(
		outcomePort([node('participant', { jid: LID, phone_number: '628111', error: '403' })]),
		new TypedBus()
	)
	assert.deepEqual(await communities.communityParticipantsUpdate('111@g.us', [PN], 'add'), [{ jid: PN, status: '403' }])
	communities.dispose()
})

test('HB-852 add. 6: a same-domain pairing field naming another user credits nobody else', async () => {
	const groups = new GroupsService(
		outcomePort([node('participant', { jid: PN, phone_number: '628222', error: '403' })]),
		new TypedBus()
	)
	const outcomes = await groups.participantsUpdate('111@g.us', [PN, PN_OTHER], 'add')
	assert.deepEqual(outcomes, [
		{ jid: PN, status: '403' },
		{ jid: PN_OTHER, status: 'missing' }
	])
	groups.dispose()
})

test('HB-852 add. 6: cross-form duplicates of one participant earn one outcome, first wins', async () => {
	const groups = new GroupsService(
		outcomePort([
			node('participant', { jid: LID, phone_number: '628111', error: '403' }),
			node('participant', { jid: PN })
		]),
		new TypedBus()
	)
	assert.deepEqual(await groups.participantsUpdate('111@g.us', [PN], 'add'), [{ jid: PN, status: '403' }])
	groups.dispose()
})
