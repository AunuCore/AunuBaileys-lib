// fix326-b5-communities-request-reject-no-roster-event.test.mjs — batch 3.0.26 B5
// item 94 (HB-1081 addendum 1): communityRequestParticipantsUpdate
// emitted the roster event for a reject whose 200 means the
// rejection applied, not that the roster changed. Trials fail
// without the fix; controls pin the approve emit.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'

const GROUP = '120363000000000111@g.us'
const USER = '628222@s.whatsapp.net'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makeRig = (action) => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () =>
			node('iq', { type: 'result' }, [
				node('membership_requests_action', {}, [node(action, {}, [node('participant', { jid: USER })])])
			])
	}
	const bus = new TypedBus()
	const events = []
	bus.on('group-participants.update', (payload) => events.push(payload))
	const communities = new CommunitiesService(port, bus)
	return { communities, events }
}

test('item 94: a reject outcome emits no roster event', async () => {
	const { communities, events } = makeRig('reject')
	const outcomes = await communities.communityRequestParticipantsUpdate(GROUP, [USER], 'reject')
	assert.deepEqual(outcomes, [{ jid: USER, status: '200' }], 'the rejection itself applied')
	assert.deepEqual(events, [], 'no roster change is announced for a reject')
	communities.dispose()
})

test('item 94 control: an approve outcome still emits the roster event', async () => {
	const { communities, events } = makeRig('approve')
	const outcomes = await communities.communityRequestParticipantsUpdate(GROUP, [USER], 'approve')
	assert.deepEqual(outcomes, [{ jid: USER, status: '200' }])
	assert.equal(events.length, 1)
	assert.equal(events[0].action, 'approve')
	assert.deepEqual(events[0].participants, [USER])
	communities.dispose()
})
