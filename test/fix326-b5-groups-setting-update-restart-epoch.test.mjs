// fix326-b5-groups-setting-update-restart-epoch.test.mjs — batch 3.0.26 B5
// item 90 (HB-631 addendum 20): a multi-query settingUpdate
// crossing dispose -> start sent its later query in the new
// lifecycle but published nothing there — the finally stayed
// gated on the epoch pinned before the first query. Trials
// fail without the fix; controls pin the no-restart path.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const makeRig = () => {
	const server = { announce: false, restrict: false }
	let metadataQueries = 0
	let releaseFirst
	const firstHeld = new Promise((resolve) => {
		releaseFirst = resolve
	})
	let firstSeen = false
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async (stanza) => {
			const child = stanza.content?.[0]
			if (child?.tag === 'announcement' || child?.tag === 'not_announcement') {
				if (!firstSeen) {
					firstSeen = true
					await firstHeld
				}

				server.announce = child.tag === 'announcement'
				return node('iq', { type: 'result' }, [])
			}

			if (child?.tag === 'locked' || child?.tag === 'unlocked') {
				server.restrict = child.tag === 'locked'
				return node('iq', { type: 'result' }, [])
			}

			metadataQueries += 1
			return node('iq', { type: 'result' }, [
				node('group', { id: '120363000000000111', subject: 'Grup', creation: '1700000000', size: '1' }, [
					...(server.announce ? [node('announcement')] : []),
					...(server.restrict ? [node('locked')] : []),
					node('participant', { jid: '111@s.whatsapp.net', type: 'superadmin' })
				])
			])
		}
	}
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(payload))
	const groups = new GroupsService(port, bus)
	return { groups, server, events, releaseFirst: () => releaseFirst(), metadataQueries: () => metadataQueries }
}

test('item 90: a settingUpdate crossing dispose -> start publishes in the new lifecycle', async () => {
	const { groups, events, releaseFirst } = makeRig()
	const before = await groups.getGroupMetadata(GROUP)
	assert.equal(before.announce, false)
	const pending = groups.settingUpdate(GROUP, { announce: true, restrict: true })
	await tick()
	groups.dispose()
	groups.start()
	const fresh = await groups.getGroupMetadata(GROUP)
	assert.equal(fresh.announce, false, 'the fresh cache predates the held write')
	releaseFirst()
	await pending
	const after = await groups.getGroupMetadata(GROUP)
	assert.equal(after.announce, true, 'the first write is reflected after the restart')
	assert.equal(after.restrict, true, 'the second write is reflected after the restart')
	assert.equal(events.length, 1, 'the applied subset emits in the new lifecycle')
	groups.dispose()
})

test('item 90 control: without a restart the applied subset publishes as before', async () => {
	const { groups, events, releaseFirst } = makeRig()
	await groups.getGroupMetadata(GROUP)
	const pending = groups.settingUpdate(GROUP, { announce: true, restrict: true })
	await tick()
	releaseFirst()
	await pending
	const after = await groups.getGroupMetadata(GROUP)
	assert.equal(after.announce, true)
	assert.equal(after.restrict, true)
	assert.equal(events.length, 1)
	groups.dispose()
})
