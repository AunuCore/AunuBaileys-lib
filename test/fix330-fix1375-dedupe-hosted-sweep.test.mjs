// fix330-fix1375 — HB-795 addendum 79 (batch 3.0.30 item 8):
// the verbatim-server dedupe sweep — approval requests,
// newsletter invites, the blocklist and favorites each
// keyed one person/chat stated plain and hosted as two
// records, splitting merges and spending caps on twins.
// Every site's dedupe key now folds the hosted class; the
// first stated form stays on the record.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { parseApprovalRequestRecords } from '../dist/esm/services/groups.js'
import { parseNewsletterPendingInvites } from '../dist/esm/services/newsletter.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iq = (content) => node('iq', { type: 'result' }, content)
const CHANNEL = '120363999999999999@newsletter'

test('fix1375: an approval request stated plain and hosted is one completed record', () => {
	const records = parseApprovalRequestRecords(
		node('membership_approval_requests', {}, [
			node('membership_approval_request', { jid: '628111@s.whatsapp.net' }),
			node('membership_approval_request', { jid: '628111@hosted', request_method: 'invite_link', t: '1700000000' })
		])
	)
	assert.equal(records.length, 1)
	assert.equal(records[0].jid, '628111@s.whatsapp.net', 'the first stated form stays')
	assert.equal(records[0].request_method, 'invite_link', 'the hosted copy completes the record')
	assert.equal(records[0].t, '1700000000')
})

test('fix1375: a newsletter invite naming its user plain and hosted is one invite', () => {
	const invites = parseNewsletterPendingInvites([
		{ jid: CHANNEL, user_id: '628111@s.whatsapp.net' },
		{ jid: CHANNEL, user_id: '628111@hosted', state: 'pending' },
		{ jid: CHANNEL, user_id: '628222@hosted', state: 'pending' }
	])
	assert.equal(invites.length, 2, 'the twin merges; a distinct user stays a distinct invite')
	assert.equal(invites[0].userId, '628111@s.whatsapp.net')
	assert.equal(invites[0].state, 'pending', 'the hosted copy completes the first invite')
	assert.equal(invites[1].userId, '628222@hosted')
})

test('fix1375: the blocklist lists one blocked peer once across spellings', async () => {
	const port = {
		sent: [],
		queries: [],
		sendNode() {},
		async query(queried) {
			port.queries.push(queried)
			return iq([
				node('list', {}, [
					node('item', { jid: '628111@s.whatsapp.net' }),
					node('item', { jid: '628111@hosted' }),
					node('item', { jid: '628999@hosted.lid' }),
					node('item', { jid: '628999@lid' })
				])
			])
		},
		onNode: () => () => {},
		state: () => 'open',
		creds: () => ({ me: { id: '628000@s.whatsapp.net' } })
	}
	const events = []
	const bus = { emit: (name, payload) => events.push([name, payload]), on: () => () => {} }
	const svc = new ContactsService(port, bus, { applyPatch: async () => {} })
	const blocklist = await svc.fetchBlocklist()
	assert.deepEqual(blocklist, ['628111@s.whatsapp.net', '628999@lid'], 'one entry per peer, canonical class spelling')
	assert.deepEqual(events.at(-1), ['blocklist.set', { blocklist: ['628111@s.whatsapp.net', '628999@lid'] }])
	svc.dispose()
})

test('fix1375: favorites patch one chat once across spellings', async () => {
	const seed = (label) => new Uint8Array(createHash('sha256').update(label).digest())
	const keys = () => ({
		keyId: new Uint8Array(Buffer.from('a2V5LWlk', 'base64')),
		indexKey: seed('index'),
		valueEncryptionKey: seed('enc'),
		valueMacKey: seed('vmac'),
		snapshotMacKey: seed('smac'),
		patchMacKey: seed('pmac')
	})
	const port = {
		sent: [],
		queries: [],
		sendNode(sentNode) {
			port.sent.push(sentNode)
		},
		async query(queried) {
			port.queries.push(queried)
			return iq([])
		},
		onNode: () => () => {},
		state: () => 'registered',
		creds: () => ({ me: { id: '628111@s.whatsapp.net', name: 'Tester' }, registrationId: 42 }),
		get signal() {
			return undefined
		},
		get identity() {
			return undefined
		}
	}
	const bus = new TypedBus()
	const events = []
	bus.on('chats.update', (payload) => events.push(payload))
	const chats = new ChatsService(port, bus, new AppStatePatcher(port, { keys }))
	await chats.addToFavorites(['628222@s.whatsapp.net', '628222@hosted', '628333@hosted.lid', '628333@lid'])
	assert.equal(port.queries.length, 1, 'one patch departs')
	assert.deepEqual(events, [
		// fix1506: the surviving spelling folds to the
		// canonical lid form.
		{ chats: [{ id: '628222@s.whatsapp.net', favorite: true }, { id: '628333@lid', favorite: true }] }
	], 'each chat patches and emits once, first stated form')
	chats.dispose()
})

test('fix1375 control: distinct approval requesters stay distinct records', () => {
	const records = parseApprovalRequestRecords(
		node('membership_approval_requests', {}, [
			node('membership_approval_request', { jid: '628111@hosted' }),
			node('membership_approval_request', { jid: '628222@s.whatsapp.net' }),
			node('membership_approval_request', { jid: '628111@lid' })
		])
	)
	assert.equal(records.length, 3, 'different userparts and the other class are different requesters')
})
