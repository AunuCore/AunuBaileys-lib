// fix1671 (HB-631 addendum 34): the bulk participating tail
// emitted groups.update with no epoch gate — a fetch sent
// before dispose and resolving after dispose->start published
// an empty groups.update from the dead lifecycle into the new
// one. The final emit now takes the same epoch gate the
// eviction half already had.

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService } from '../dist/esm/services/groups.js'

const participatingResult = () => ({
	tag: 'iq',
	attrs: {},
	content: [
		{
			tag: 'groups',
			attrs: {},
			content: [
				{
					tag: 'group',
					attrs: { id: '120363000000001@g.us', subject: 'Probe Group', creator: '6281@s.whatsapp.net', creation: '1700000000', size: '1' },
					content: [{ tag: 'participant', attrs: { jid: '6281@s.whatsapp.net' }, content: [] }]
				}
			]
		}
	]
})

const makeBus = (events) => ({
	on: () => () => {},
	emit: (event, payload) => {
		events.push({ event, payload })
	}
})

test('fix1671: a live bulk fetch still emits its groups.update', async () => {
	const events = []
	const svc = new GroupsService({ query: async () => participatingResult() }, makeBus(events))
	const data = await svc.fetchAllParticipating()
	assert.equal(Object.keys(data).length, 1)
	const updates = events.filter((entry) => entry.event === 'groups.update')
	assert.equal(updates.length, 1)
	assert.equal(updates[0].payload.groups.length, 1)
})

test('fix1671: a bulk fetch resolving after dispose->start publishes nothing into the new lifecycle', async () => {
	const events = []
	let resolveQuery
	const port = {
		query: () =>
			new Promise((resolve) => {
				resolveQuery = resolve
			})
	}
	const svc = new GroupsService(port, makeBus(events))
	const pending = svc.fetchAllParticipating()
	await new Promise((resolve) => setTimeout(resolve, 10))
	svc.dispose()
	svc.start()
	resolveQuery(participatingResult())
	const data = await pending
	assert.equal(Object.keys(data).length, 0)
	assert.equal(events.filter((entry) => entry.event === 'groups.update').length, 0)
	assert.equal(events.length, 0)
})
