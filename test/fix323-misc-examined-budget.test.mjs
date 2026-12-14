// fix323-misc-examined-budget.test.mjs — batch 3.0.23 G2b item 23:
// HB-982 addendum 111 (one examined budget spans containers and junk).
// Fully offline against fake ports and in-memory buses.

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService } from '../dist/esm/services/groups.js'
import { childOf, childrenNamed } from '../dist/esm/services/iq.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

function makeBus() {
	const events = []
	return {
		events,
		emit(event, payload) {
			events.push([event, payload])
		},
		on() {
			return () => {}
		}
	}
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 15))
const iqResult = (content) => ({ tag: 'iq', attrs: { type: 'result' }, content })
const junk = (count) => Array.from({ length: count }, () => ({ tag: 'junk', attrs: {} }))

test('HB-982 addendum 111: childOf stops at the examined budget instead of walking junk without bound', () => {
	const target = { tag: 'wanted', attrs: {} }
	const near = { tag: 'root', attrs: {}, content: [...junk(100), target] }
	assert.equal(childOf(near, 'wanted'), target)
	const far = { tag: 'root', attrs: {}, content: [...junk(9000), target] }
	assert.equal(childOf(far, 'wanted'), undefined)
})

test('HB-982 addendum 111: childrenNamed spends its examined budget on junk too', () => {
	const wanted = { tag: 'wanted', attrs: {} }
	const node = { tag: 'root', attrs: {}, content: [...junk(9000), wanted] }
	assert.deepEqual(childrenNamed(node, 'wanted', 4), [])
	const near = { tag: 'root', attrs: {}, content: [...junk(50), wanted] }
	assert.deepEqual(childrenNamed(near, 'wanted', 4), [wanted])
})

test('HB-982 addendum 111: the group outcome budget spans action containers (K18a control)', async () => {
	const outcome = { tag: 'participant', attrs: { jid: '628111@s.whatsapp.net', status: '200' } }
	const makeSvc = (junkPerContainer) => {
		const port = {
			async query() {
				return iqResult([
					{ tag: 'add', attrs: {}, content: junk(junkPerContainer) },
					{ tag: 'add', attrs: {}, content: [...junk(junkPerContainer), outcome] }
				])
			},
			onNode() {
				return () => {}
			},
			sendNode() {},
			state() {
				return 'open'
			},
			creds() {
				return { me: { id: '628999@s.whatsapp.net', name: 'Me' } }
			},
			signal: {},
			identity: {}
		}
		return new GroupsService(port, makeBus())
	}

	// Control: junk well under the shared budget — the valid
	// outcome in the second container is still earned.
	const control = await makeSvc(100).participantsUpdate('120363000@g.us', ['628111@s.whatsapp.net'], 'add')
	assert.equal(control.find((entry) => entry.jid === '628111@s.whatsapp.net')?.status, '200')

	// 5000 + 5000 junk across containers exhausts the one
	// shared budget: the outcome behind it is no longer
	// reached, where a per-container budget would have found it.
	const flooded = await makeSvc(5000).participantsUpdate('120363000@g.us', ['628111@s.whatsapp.net'], 'add')
	assert.equal(flooded.find((entry) => entry.jid === '628111@s.whatsapp.net')?.status, 'missing')
})

test('HB-982 addendum 111: the group notification budget spans branch scans in one stanza', async () => {
	const validParticipant = { tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' } }
	const runStanza = async (junkPerBranch) => {
		const nodeHandlers = new Map()
		const port = {
			async query() {
				return iqResult([])
			},
			onNode(tag, handlerFn) {
				nodeHandlers.set(tag, handlerFn)
				return () => {}
			},
			sendNode() {},
			state() {
				return 'open'
			},
			creds() {
				return { me: { id: '628999@s.whatsapp.net', name: 'Me' } }
			},
			signal: {},
			identity: {}
		}
		const bus = makeBus()
		const svc = new NotificationsService(port, bus)
		svc.start()
		nodeHandlers.get('notification')({
			tag: 'notification',
			attrs: { type: 'w:gp2', from: '120363000@g.us', id: 'n1' },
			content: [
				{ tag: 'add', attrs: {}, content: junk(junkPerBranch) },
				{ tag: 'add', attrs: {}, content: [...junk(junkPerBranch), validParticipant] }
			]
		})
		await tick()
		svc.dispose()
		return bus.events.filter(([event]) => event === 'group-participants.update')
	}

	const control = await runStanza(100)
	assert.equal(control.length, 1)
	assert.deepEqual(control[0][1].participants, ['628111@s.whatsapp.net'])

	const flooded = await runStanza(5000)
	assert.equal(flooded.length, 0)
})
