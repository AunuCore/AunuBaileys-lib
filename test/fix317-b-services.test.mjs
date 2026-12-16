// fix317-b-services.test.mjs — 3.0.17 regression tests
// (heartbeat run-2578):
// - HB-1018 add. 13: whitespace-only residue across
//   contacts/presence/privacy/notifications passed length-only /
//   truthy guards — queries, patches, emits, acks and callbacks
//   departed for the ghost ' '. Outbound identifiers now refuse
//   whitespace anywhere and display text refuses trim-empty;
//   inbound blank fields count as absent, and a blank returned
//   jid is dropped (onWhatsApp/fetchBlocklist) or refused as an
//   invalid response (fetchStatus).
// - HB-1019 add. 1: fetchStatus `t` huge/non-decimal produced an
//   Invalid Date or a fabricated setAt. Only a plain non-negative
//   decimal epoch inside the Date range states setAt now.
// Fully offline: fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ContactsService } from '../dist/esm/services/contacts.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'
import { PrivacyService } from '../dist/esm/services/privacy.js'

const hasCode = (code) => (err) => err && err.code === code
const JID = '6282282@s.whatsapp.net'
const ME = '6281281@s.whatsapp.net'

const iq = (content) => ({ tag: 'iq', attrs: { type: 'result' }, content })
const usyncList = (users) =>
	iq([{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }] }])
const statusUser = (jid, t) => ({
	tag: 'user',
	attrs: { jid },
	content: [{ tag: 'status', attrs: t === undefined ? {} : { t }, content: 'hi' }]
})

const makePort = (responder = () => iq([]), me) => {
	const port = {
		sent: [],
		queries: [],
		handlers: new Map(),
		sendNode(node) {
			port.sent.push(node)
		},
		async query(node) {
			port.queries.push(node)
			return responder(node)
		},
		onNode(tag, fn) {
			port.handlers.set(tag, fn)
			return () => port.handlers.delete(tag)
		},
		state() {
			return 'open'
		},
		creds() {
			return me
		}
	}
	return port
}

const makeBus = () => {
	const events = []
	return {
		events,
		emit(name, payload) {
			events.push([name, payload])
		},
		on() {
			return () => {}
		}
	}
}

const makeContacts = (responder) => {
	const bus = makeBus()
	const patches = []
	const port = makePort(responder)
	const svc = new ContactsService(port, bus, {
		async applyPatch(spec) {
			patches.push(spec)
		}
	})
	return { svc, port, bus, patches }
}

// ---- HB-1018 add. 13 T1: contacts outbound whitespace ----

test('HB-1018 add. 13: contacts outbound whitespace jid/name refused, nothing departs', async () => {
	const { svc, port, bus, patches } = makeContacts(() => usyncList([statusUser(JID, '1700000000')]))
	for (const call of [
		() => svc.fetchStatus(' '),
		() => svc.fetchBusinessInfo(' '),
		() => svc.fetchSidelistInfo(' '),
		() => svc.deleteSidelistEntry(' '),
		() => svc.fetchDeviceFeatures(' '),
		() => svc.profilePictureUrl(' '),
		() => svc.updateBlockStatus(' ', 'block'),
		() => svc.addOrEditContact(' ', { fullName: 'Alice' }),
		() => svc.addOrEditContact(JID, { fullName: ' ' }),
		() => svc.removeContact(' '),
		// whitespace anywhere in an identifier, not only trim-empty
		() => svc.fetchStatus('6282 @s.whatsapp.net')
	]) {
		await assert.rejects(call, hasCode('service/invalid-request'))
	}
	assert.equal(port.queries.length, 0)
	assert.equal(patches.length, 0)
	assert.equal(bus.events.length, 0)

	// controls: '' still refused, a real jid + spaced display name pass
	await assert.rejects(() => svc.fetchStatus(''), hasCode('service/invalid-request'))
	const status = await svc.fetchStatus(JID)
	assert.equal(status.jid, JID)
	await svc.addOrEditContact(JID, { fullName: 'Alice Smith' })
	assert.deepEqual(patches.at(-1).index, ['contact', JID])
	assert.equal(bus.events.at(-1)[1].contacts[0].name, 'Alice Smith')
})

// ---- HB-1018 add. 13 T6: contacts/privacy inbound whitespace ----

test('HB-1018 add. 13: blank returned jids dropped/refused, blank privacy entries skipped', async () => {
	const { svc, bus } = makeContacts((node) => {
		if (node.attrs.xmlns === 'blocklist') {
			return iq([
				{
					tag: 'list',
					attrs: {},
					content: [
						{ tag: 'item', attrs: { jid: ' ' } },
						{ tag: 'item', attrs: { jid: JID } }
					]
				}
			])
		}
		if (node.attrs.xmlns === 'privacy') {
			return iq([
				{
					tag: 'privacy',
					attrs: {},
					content: [
						{ tag: 'category', attrs: { name: ' ', value: ' ' } },
						{ tag: 'category', attrs: { name: 'last', value: ' ' } },
						{ tag: 'category', attrs: { name: 'profile', value: 'all' } }
					]
				}
			])
		}
		return usyncList([
			{ tag: 'user', attrs: { jid: ' ' }, content: [{ tag: 'contact', attrs: { type: 'in' }, content: '+6281' }] }
		])
	})

	assert.deepEqual(await svc.fetchBlocklist(), [JID])
	assert.deepEqual(bus.events.at(-1), ['blocklist.set', { blocklist: [JID] }])

	// the ghost answer does not mark the number answered: unverified fallback
	assert.deepEqual(await svc.onWhatsApp(['6281']), [
		{ jid: '6281@s.whatsapp.net', exists: false, verified: false }
	])

	const privacyPort = makePort((node) =>
		node.attrs.xmlns === 'privacy'
			? iq([
					{
						tag: 'privacy',
						attrs: {},
						content: [
							{ tag: 'category', attrs: { name: ' ', value: ' ' } },
							{ tag: 'category', attrs: { name: 'last', value: ' ' } },
							{ tag: 'category', attrs: { name: 'profile', value: 'all' } }
						]
					}
				])
			: iq([])
	)
	assert.deepEqual(await new PrivacyService(privacyPort, makeBus()).fetchPrivacySettings(), { profile: 'all' })

	// fetchStatus: present-but-blank returned jid is an invalid response
	const ghost = makeContacts(() => usyncList([statusUser(' ', '1700000000')]))
	await assert.rejects(() => ghost.svc.fetchStatus(JID), hasCode('service/invalid-response'))
})

// ---- HB-1018 add. 13 T2/T4: presence outbound + inbound ----

test('HB-1018 add. 13: presence whitespace target/me/from/participant refused or dropped', async () => {
	const bus = makeBus()
	const port = makePort(() => iq([]), { me: { id: ' ', name: 'Me' } })
	const svc = new PresenceService(port, bus)
	await assert.rejects(() => svc.presenceSubscribe(' '), hasCode('service/invalid-request'))
	await assert.rejects(() => svc.sendPresenceUpdate('composing', ' '), hasCode('service/invalid-request'))
	await assert.rejects(() => svc.sendPresenceUpdate('available'), hasCode('service/not-authenticated'))
	assert.equal(port.sent.length, 0)
	assert.equal(bus.events.length, 0)

	// chatstate with a blank self id is refused the same way
	await assert.rejects(() => svc.sendPresenceUpdate('composing', JID), hasCode('service/not-authenticated'))
	assert.equal(port.sent.length, 0)

	// inbound: blank from dropped, blank group participant dropped
	svc.start()
	port.handlers.get('presence')({ tag: 'presence', attrs: { from: ' ', type: 'available' } })
	port.handlers.get('chatstate')({
		tag: 'chatstate',
		attrs: { from: '123@g.us', participant: ' ' },
		content: [{ tag: 'composing', attrs: {} }]
	})
	assert.equal(bus.events.length, 0)

	// controls: normal inbound + outbound still flow
	port.handlers.get('presence')({ tag: 'presence', attrs: { from: JID, type: 'available' } })
	assert.equal(bus.events.length, 1)
	assert.equal(bus.events[0][1].id, JID)
	svc.dispose()

	const okPort = makePort(() => iq([]), { me: { id: ME } })
	const okSvc = new PresenceService(okPort, makeBus())
	await okSvc.presenceSubscribe(JID)
	assert.deepEqual(okPort.sent.at(-1).attrs, { to: JID, type: 'subscribe' })
	await assert.rejects(() => okSvc.presenceSubscribe(''), hasCode('service/invalid-request'))
})

// ---- HB-1018 add. 13 T3: privacy value whitespace ----

test('HB-1018 add. 13: setPrivacy whitespace value refused, nothing departs', async () => {
	const bus = makeBus()
	const port = makePort(() => iq([]))
	const svc = new PrivacyService(port, bus)
	await assert.rejects(() => svc.setPrivacy('readreceipts', ' '), hasCode('service/invalid-request'))
	await assert.rejects(() => svc.setPrivacy('readreceipts', ''), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
	assert.equal(bus.events.length, 0)

	await svc.setPrivacy('readreceipts', 'all')
	assert.equal(port.queries.length, 1)
	assert.deepEqual(bus.events.at(-1), ['settings.update', { category: 'readreceipts', value: 'all' }])
})

// ---- HB-1018 add. 13 T5: notifications whitespace ----

test('HB-1018 add. 13: notifications blank from/id/subject/invite/collection/blocklist/device/reaction emit no ghost', async () => {
	const bus = makeBus()
	const dirty = []
	const devices = []
	const port = makePort()
	const svc = new NotificationsService(port, bus, {
		onAppStateDirty: (name) => dirty.push(name),
		onDevicesUpdate: (update) => devices.push(update)
	})
	svc.start()
	const fire = async (node) => {
		port.handlers.get('notification')(node)
		await new Promise((resolve) => setImmediate(resolve))
	}

	// blank from/id: not parsed, not acked
	await fire({ tag: 'notification', attrs: { from: ' ', id: ' ', type: 'w:chat' } })
	assert.equal(port.sent.length, 0)
	assert.equal(bus.events.length, 0)

	// blank subject emits nothing; a present-but-blank invite code
	// states no revocation either (HB-914 addendum 5 supersedes
	// the blank-counts-as-absent reading for invite codes)
	await fire({
		tag: 'notification',
		attrs: { from: '123@g.us', id: 'n1', type: 'w:gp2', participant: JID },
		content: [
			{ tag: 'subject', attrs: { subject: ' ' } },
			{ tag: 'invite', attrs: { code: ' ' } }
		]
	})
	assert.deepEqual(bus.events, [])

	// blank collection name + blank blocklist jid: no callback, no emit
	await fire({
		tag: 'notification',
		attrs: { from: '@s.whatsapp.net', id: 'n2', type: 'account_sync' },
		content: [
			{ tag: 'collection', attrs: { type: 'dirty', name: ' ' } },
			{ tag: 'blocklist', attrs: {}, content: [{ tag: 'item', attrs: { jid: ' ', action: 'block' } }] }
		]
	})
	await fire({
		tag: 'notification',
		attrs: { from: '@s.whatsapp.net', id: 'n2b', type: 'server_sync' },
		content: [{ tag: 'collection', attrs: { name: ' ' } }]
	})
	assert.deepEqual(dirty, [])
	// HB-914 addendum 5: the blank-code facet above emitted
	// nothing, so the accumulated count is still zero.
	assert.equal(bus.events.length, 0)

	// blank device jid: no callback
	await fire({
		tag: 'notification',
		attrs: { from: JID, id: 'n3', type: 'devices' },
		content: [{ tag: 'add', attrs: {}, content: [{ tag: 'device', attrs: { jid: ' ' } }] }]
	})
	assert.deepEqual(devices, [])

	// blank newsletter messageId + code: no reaction emit
	await fire({
		tag: 'notification',
		attrs: { from: '123@newsletter', id: 'n4', type: 'newsletter' },
		content: [
			{ tag: 'reaction', attrs: { message_id: ' ' }, content: [{ tag: 'reaction', attrs: { code: ' ' } }] }
		]
	})
	assert.equal(bus.events.length, 0)

	// controls: real subject/invite/collection/device/reaction still flow,
	// and every handled stanza above was acked to its real sender
	await fire({
		tag: 'notification',
		attrs: { from: '123@g.us', id: 'n5', type: 'w:gp2', participant: JID },
		content: [
			{ tag: 'subject', attrs: { subject: 'Hello World' } },
			{ tag: 'invite', attrs: { code: 'AbC123' } }
		]
	})
	await fire({
		tag: 'notification',
		attrs: { from: '@s.whatsapp.net', id: 'n6', type: 'account_sync' },
		content: [{ tag: 'collection', attrs: { type: 'dirty', name: 'critical_block' } }]
	})
	await fire({
		tag: 'notification',
		attrs: { from: JID, id: 'n7', type: 'devices' },
		content: [{ tag: 'add', attrs: {}, content: [{ tag: 'device', attrs: { jid: '6282282:1@s.whatsapp.net' } }] }]
	})
	await fire({
		tag: 'notification',
		attrs: { from: '123@newsletter', id: 'n8', type: 'newsletter' },
		content: [
			{ tag: 'reaction', attrs: { message_id: 'm1' }, content: [{ tag: 'reaction', attrs: { code: 'x' } }] }
		]
	})
	assert.deepEqual(dirty, ['critical_block'])
	assert.equal(devices.length, 1)
	assert.deepEqual(devices[0].devices, ['6282282:1@s.whatsapp.net'])
	assert.ok(bus.events.some(([name, payload]) => name === 'groups.update' && payload.groups[0].subject === 'Hello World'))
	assert.ok(bus.events.some(([name, payload]) => name === 'groups.update' && payload.groups[0].inviteCode === 'AbC123'))
	assert.ok(bus.events.some(([name]) => name === 'newsletter.reaction'))
	assert.ok(port.sent.every((node) => node.attrs.to.trim().length > 0 && node.attrs.id.trim().length > 0))
	svc.dispose()
})

// ---- HB-1019 add. 1 T7: fetchStatus t strict decimal ----

test('HB-1019 add. 1: fetchStatus huge/non-decimal t omits setAt, decimal epoch kept', async () => {
	const mk = (t) => makeContacts(() => usyncList([statusUser(JID, t)])).svc
	for (const t of ['99999999999999999999', '1e308', '0x10', '1.5', ' 1700000000 ', '-1', '+1700000000', '8640000000001', '']) {
		const result = await mk(t).fetchStatus(JID)
		assert.equal(result.setAt, undefined, `t=${JSON.stringify(t)} must omit setAt`)
		assert.equal(result.status, 'hi')
	}

	// controls: plain decimal epoch, epoch itself, and the Date-range edge
	assert.equal((await mk('1700000000').fetchStatus(JID)).setAt.getTime(), 1700000000000)
	assert.equal((await mk('0').fetchStatus(JID)).setAt.getTime(), 0)
	const edge = await mk('8640000000000').fetchStatus(JID)
	assert.equal(edge.setAt.getTime(), 8640000000000000)
	assert.ok(!Number.isNaN(edge.setAt.getTime()))
})
