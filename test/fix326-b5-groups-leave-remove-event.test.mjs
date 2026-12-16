// fix326-b5-groups-leave-remove-event.test.mjs — batch 3.0.26 B5
// item 95 (HB-865 addendum 7): a successful group leave
// invalidated the cache but announced nothing, while the
// community leave emits the remove event. Trials fail
// without the fix; controls pin the failed-leave silence.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makeRig = (failLeave = false) => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async (stanza) => {
			const child = stanza.content?.[0]
			if (child?.tag === 'leave' && failLeave) {
				throw new Error('leave lost')
			}

			return node('iq', { type: 'result' }, [])
		}
	}
	const bus = new TypedBus()
	const events = []
	bus.on('group-participants.update', (payload) => events.push(payload))
	const groups = new GroupsService(port, bus)
	return { groups, events }
}

test('item 95: a successful group leave emits the remove event', async () => {
	const { groups, events } = makeRig()
	await groups.leaveGroup(GROUP)
	assert.deepEqual(events, [{ id: GROUP, action: 'remove' }], 'hosts following the bus see the departure')
	groups.dispose()
})

test('item 95 control: a failed leave emits nothing', async () => {
	const { groups, events } = makeRig(true)
	await assert.rejects(() => groups.leaveGroup(GROUP))
	assert.deepEqual(events, [])
	groups.dispose()
})
