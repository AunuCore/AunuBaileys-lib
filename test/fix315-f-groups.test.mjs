// fix315-f-groups.test.mjs — 3.0.15 regression tests (heartbeat
// run-2557, groups/chats/notifications focus):
// - HB-1007 add. 2: a group create notification upserted the
//   embedded <group> id unchecked against the stanza sender, and
//   a bare requested participant id matched an outcome answer on
//   any domain ('6281@newsletter' accepted as applied), with
//   conflicting duplicate outcomes both kept.
// - HB-657 add. 2: a bare-domain sender with an empty userpart
//   ('@g.us', '@newsletter', '@lid') passed the suffix-only
//   notification authority checks.
// - HB-851 add. 2: createGroup subject/participant whitespace-only
//   departed verbatim and resolved (community mirror alike).
// Fully offline; fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))
const hasCode = (code) => (error) => error?.code === code

// HB-1035 add. 1 (F3): the client core owns the notification ack
// and acks after the handlers ran; NotificationsService sends no
// ack of its own, so ack counts below assert 0 where they once
// counted the service's own ack per stanza.
const notify = async (node, options = {}) => {
	const bus = new TypedBus()
	const events = []
	for (const name of ['groups.upsert', 'chats.upsert', 'groups.update', 'newsletter.view', 'chats.update']) {
		bus.on(name, (payload) => events.push(`${name}:${JSON.stringify(payload)}`))
	}
	let handler
	let acks = 0
	const port = {
		onNode: (tag, fn) => {
			handler = fn
			return () => {}
		},
		sendNode: () => {
			acks += 1
		},
		query: async () => ({ tag: 'iq', attrs: {} })
	}
	const service = new NotificationsService(port, bus, options)
	service.start()
	handler(node)
	await tick()
	service.dispose()
	return { events, acks }
}

const createNode = (from, groupId, subject) => ({
	tag: 'notification',
	attrs: { from, id: '1', type: 'w:gp2' },
	content: [{ tag: 'create', attrs: {}, content: [{ tag: 'group', attrs: { id: groupId, subject } }] }]
})

test('HB-1007 add. 2: create notification for another group is not upserted', async () => {
	const mismatch = await notify(createNode('111@g.us', '999', 'Other'))
	assert.deepEqual(mismatch.events, [])
	assert.equal(mismatch.acks, 0, 'no service ack; the core owns it')
	const match = await notify(createNode('111@g.us', '111', 'Mine'))
	assert.equal(match.events.length, 2)
	assert.ok(match.events[0].includes('111@g.us'))
	// The server may announce any group.
	const server = await notify(createNode('s.whatsapp.net', '999', 'Other'))
	assert.equal(server.events.length, 2)
	assert.ok(server.events[0].includes('999@g.us'))
})

test('HB-657 add. 2: bare-domain senders pass no authority branch', async () => {
	const group = await notify({
		tag: 'notification',
		attrs: { from: '@g.us', id: '2', type: 'w:gp2' },
		content: [{ tag: 'subject', attrs: { subject: 'Spoof' } }]
	})
	assert.deepEqual(group.events, [])
	assert.equal(group.acks, 0, 'no service ack; the core owns it')
	const newsletter = await notify({
		tag: 'notification',
		attrs: { from: '@newsletter', id: '3', type: 'newsletter' },
		content: [{ tag: 'view', attrs: {}, content: '5' }]
	})
	assert.deepEqual(newsletter.events, [])
	let devices = null
	const lid = await notify(
		{
			tag: 'notification',
			attrs: { from: '@lid', id: '4', type: 'devices' },
			content: [{ tag: 'add', attrs: {}, content: [{ tag: 'device', attrs: { jid: '6281281@s.whatsapp.net' } }] }]
		},
		{ onDevicesUpdate: (update) => (devices = update) }
	)
	assert.deepEqual(lid.events, [])
	assert.equal(devices, null)
})

const outcomePort = () => {
	const sent = []
	return {
		sent,
		port: {
			onNode: () => () => {},
			sendNode: () => {},
			query: async (node) => {
				sent.push(node)
				return {
					tag: 'iq',
					attrs: { type: 'result' },
					content: [
						{
							tag: 'add',
							attrs: {},
							content: [
								{ tag: 'participant', attrs: { jid: '6281@newsletter' } },
								{ tag: 'participant', attrs: { jid: '6281281@s.whatsapp.net' } },
								{ tag: 'participant', attrs: { jid: '6281281@s.whatsapp.net', error: '403' } }
							]
						}
					]
				}
			}
		}
	}
}

test('HB-1007 add. 2: bare outcome matches participant domains only, first outcome wins', async () => {
	const bus = new TypedBus()
	const emitted = []
	bus.on('group-participants.update', (payload) => emitted.push(payload))
	const groups = new GroupsService(outcomePort().port, bus)
	assert.deepEqual(await groups.participantsUpdate('111@g.us', ['6281281'], 'add'), [
		{ jid: '6281281@s.whatsapp.net', status: '200' }
	])
	assert.deepEqual(emitted, [{ id: '111@g.us', participants: ['6281281@s.whatsapp.net'], action: 'add' }])
	const communities = new CommunitiesService(outcomePort().port, bus)
	assert.deepEqual(await communities.communityParticipantsUpdate('111@g.us', ['6281281'], 'add'), [
		{ jid: '6281281@s.whatsapp.net', status: '200' }
	])
})

test('HB-851 add. 2: whitespace-only subject/participant never departs', async () => {
	const { port, sent } = outcomePort()
	const groups = new GroupsService(port, new TypedBus())
	await assert.rejects(groups.createGroup(' ', ['6281281@s.whatsapp.net']), hasCode('service/invalid-request'))
	await assert.rejects(groups.createGroup('Subject', [' ']), hasCode('service/invalid-request'))
	assert.equal(sent.length, 0)
	const communities = new CommunitiesService(port, new TypedBus())
	await assert.rejects(communities.communityCreate(' '), hasCode('service/invalid-request'))
	await assert.rejects(
		communities.communityCreateGroup('Subject', [' '], '111@g.us'),
		hasCode('service/invalid-request')
	)
	assert.equal(sent.length, 0)
})
