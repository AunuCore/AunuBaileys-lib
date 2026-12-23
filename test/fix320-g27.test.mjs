// fix320-g27.test.mjs — batch 3.0.20 group G27 (run-2732, focus 4
// groups/chats) regressions: iterator step reads escaping the
// guarded child walk raw, surfaced identity fields keeping
// non-canonical userparts, outbound spellings departing verbatim,
// required constructor slots never validated, caps spending on
// duplicates before the filter, a broken first child shadowing a
// valid second one, the app-state numeric/identifier domains, the
// collection version increment past the uint32 ceiling, the
// contacts patcher thenable orphan, and the community
// addressingMode closed set. Fully offline against fake ports.

import assert from 'node:assert/strict'
import test from 'node:test'
import { hkdfSync } from 'node:crypto'

import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { CommunitiesService, parseCommunityNode } from '../dist/esm/services/communities.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'
import { NotificationsService, lowPreKeyCountFromNotification } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

// 3.0.28: resync adoption judges hash/index-map coherence, so
// ceiling fixtures must fold their hash like the patcher does.
// HB-1035 add. 49 (3.0.29): that fold is the wire LT
// construction — HKDF-SHA256 expansion under the recorded info
// string, summed limb-wise little-endian. The previous
// HMAC-block/big-endian oracle folds a zero MAC to ZiCzHykk...
// where the donor construction gives T6AN03Lb..., so adoption
// rightly refused the stale ceiling hash before the cap could
// bind.
const foldHash = (macs) => {
	const out = Buffer.alloc(128)
	for (const mac of macs) {
		const expanded = Buffer.from(hkdfSync('sha256', mac, new Uint8Array(0), Buffer.from('WhatsApp Patch Integrity', 'utf8'), 128))
		for (let limb = 0; limb < 64; limb++) {
			out.writeUInt16LE((out.readUInt16LE(limb * 2) + expanded.readUInt16LE(limb * 2)) & 0xffff, limb * 2)
		}
	}
	return new Uint8Array(out)
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 40))

const n = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iqOk = (content, extraAttrs = {}) => ({ tag: 'iq', attrs: { type: 'result', ...extraAttrs }, content })

const makeBus = () => {
	const emits = []
	const handlers = new Map()
	return {
		emits,
		handlers,
		on: (event, fn) => {
			handlers.set(event, fn)
			return () => {}
		},
		emit: (event, payload) => {
			emits.push([event, payload])
		}
	}
}

const makePort = (responder) => {
	const queries = []
	const sent = []
	const handlers = new Map()
	return {
		queries,
		sent,
		handlers,
		query: async (node) => {
			queries.push(node)
			return responder ? responder(node) : iqOk([])
		},
		onNode: (tag, fn) => {
			handlers.set(tag, fn)
			return () => {}
		},
		sendNode: (node) => {
			sent.push(node)
		},
		state: () => 'open',
		creds: () => ({ me: { id: '628111@s.whatsapp.net', name: 'Me' } }),
		signal: {},
		identity: {}
	}
}

const codeOf = async (fn) => {
	try {
		await fn()
		return 'RESOLVED'
	} catch (err) {
		return err && err.code ? err.code : `NONE:${err && err.constructor ? err.constructor.name : typeof err}`
	}
}

const feedNotif = async (port, node) => {
	port.handlers.get('notification')(node)
	await tick()
}

const testKeys = () => ({
	keyId: new Uint8Array([1]),
	indexKey: new Uint8Array(32).fill(1),
	valueEncryptionKey: new Uint8Array(32).fill(2),
	valueMacKey: new Uint8Array(32).fill(3),
	snapshotMacKey: new Uint8Array(32).fill(4),
	patchMacKey: new Uint8Array(32).fill(5)
})

const patchSpec = (overrides = {}) => ({
	collection: 'regular_low',
	index: ['archive', '628111@s.whatsapp.net'],
	apiVersion: 3,
	operation: 'SET',
	actionField: 17,
	actionInner: new Uint8Array([1]),
	...overrides
})

// ---------- HB-1004 addendum 158: iterator step + ctor getters + proxy copies ----------

test('HB-1004 add. 158: iterateChildren step reads stay inside the guarded contract', () => {
	const proxyContent = (iterator) => new Proxy([], { get: (t, p) => (p === Symbol.iterator ? () => iterator : t[p]) })
	const groupNode = (content) => ({ tag: 'group', attrs: { id: '123@g.us', subject: 'S' }, content })
	assert.equal(parseGroupNode(groupNode(proxyContent({ next: () => null }))).id, '123@g.us')
	assert.equal(
		parseGroupNode(groupNode(proxyContent({ next: () => ({ get done() { throw new Error('done boom') }, value: undefined }) }))).id,
		'123@g.us'
	)
	assert.equal(
		parseGroupNode(groupNode(proxyContent({ next: () => ({ done: false, get value() { throw new Error('value boom') } }) }))).id,
		'123@g.us'
	)
	// Controls: a throwing next() already read as no children, and a
	// plain participant still parses.
	assert.equal(parseGroupNode(groupNode(proxyContent({ next: () => { throw new Error('next boom') } }))).id, '123@g.us')
	assert.equal(parseGroupNode(groupNode([n('participant', { jid: '628111@s.whatsapp.net' })])).participants.length, 1)
})

test('HB-1004 add. 158: throwing constructor slot getters refuse structured', async () => {
	const evilBus = { on: () => () => {}, get emit() { throw new Error('emit boom') } }
	assert.equal(await codeOf(() => new GroupsService(makePort(), evilBus)), 'service/invalid-request')
	assert.equal(await codeOf(() => new ChatsService(makePort(), evilBus)), 'service/invalid-request')
	assert.equal(await codeOf(() => new CommunitiesService(makePort(), evilBus)), 'service/invalid-request')
	assert.equal(await codeOf(() => new NotificationsService(makePort(), evilBus)), 'service/invalid-request')
	assert.equal(await codeOf(() => new ContactsService(makePort(), evilBus)), 'service/invalid-request')
	assert.equal(await codeOf(() => new PresenceService(makePort(), evilBus)), 'service/invalid-request')
	const evilKeysProvider = { get keys() { throw new Error('keys boom') } }
	assert.equal(await codeOf(() => new AppStatePatcher(makePort(), evilKeysProvider)), 'service/invalid-request')
	// Control: plain buses construct.
	assert.equal(await codeOf(() => new GroupsService(makePort(), makeBus())), 'RESOLVED')
})

test('HB-1004 add. 158: proxy-wrapped app-state key/state bytes refuse structured', async () => {
	const keys = { ...testKeys(), valueEncryptionKey: new Proxy(new Uint8Array(32).fill(2), {}) }
	const patcher = new AppStatePatcher(makePort(), { keys: () => keys })
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec())), 'service/requires-app-state-keys')
	const patcher2 = new AppStatePatcher(makePort(), { keys: () => testKeys() })
	assert.equal(
		await codeOf(() => patcher2.resyncCollection('regular_low', { version: 1, hash: new Proxy(new Uint8Array(128), {}), indexValueMap: new Map() })),
		'service/invalid-request'
	)
	// Control: plain bytes resync.
	assert.equal(
		await codeOf(() => patcher2.resyncCollection('regular_low', { version: 1, hash: new Uint8Array(128), indexValueMap: new Map() })),
		'RESOLVED'
	)
})

// ---------- HB-849 addendum 9: canonical userpart on surfaced identity ----------

test('HB-849 add. 9: community roster identity fields carry canonical userparts', () => {
	const comm = parseCommunityNode(n('community', { id: '123@g.us', subject: 'C', creator: '628111:5@s.whatsapp.net' }, [
		n('participant', { jid: '628222@s.whatsapp.net', phone_number: '00628111@s.whatsapp.net', lid: '00123@lid' }),
		n('parent', {})
	]))
	assert.equal(comm.owner, '628111@s.whatsapp.net')
	assert.equal(comm.participants[0].phoneNumber, undefined)
	assert.equal(comm.participants[0].lid, undefined)
	// Control: canonical cross-domain pairings surface
	// unchanged (HB-849 add. 16: a same-domain field naming
	// a different userpart is omitted, asserted below).
	const comm2 = parseCommunityNode(n('community', { id: '123@g.us', subject: 'C' }, [
		n('participant', { jid: '628123@lid', phone_number: '628111@s.whatsapp.net' }),
		n('participant', { jid: '628222@s.whatsapp.net', lid: '628456@lid' }),
		n('parent', {})
	]))
	assert.equal(comm2.participants[0].phoneNumber, '628111@s.whatsapp.net')
	assert.equal(comm2.participants[1].lid, '628456@lid')
	const comm3 = parseCommunityNode(n('community', { id: '123@g.us', subject: 'C' }, [
		n('participant', { jid: '628222@s.whatsapp.net', phone_number: '628111@s.whatsapp.net', lid: '628123@lid' }),
		n('parent', {})
	]))
	assert.equal(comm3.participants[0].phoneNumber, undefined, 'same-domain phone_number naming another userpart is omitted')
	assert.equal(comm3.participants[0].lid, '628123@lid')
})

test('HB-849 add. 9: notification actor, devices and newsletter identities are canonical', async () => {
	const port = makePort()
	const bus = makeBus()
	const deviceUpdates = []
	const svc = new NotificationsService(port, bus, { onDevicesUpdate: (u) => deviceUpdates.push(u) })
	svc.start()
	await feedNotif(port, n('notification', { from: '123@g.us', id: 'n1', type: 'w:gp2', participant: '00628111@s.whatsapp.net', participant_pn: '628111:5@s.whatsapp.net' }, [n('subject', { subject: 'New' })]))
	const groupUpdate = bus.emits.find(([event]) => event === 'groups.update')
	assert.equal(groupUpdate[1].groups[0].author, undefined)
	assert.equal(groupUpdate[1].groups[0].authorPn, '628111@s.whatsapp.net')
	// Batch 3.0.26 items 164/165: a device index past the
	// uint16 wire range (:628005) names no representable
	// device (HB-795 addendum 46), so no update surfaces
	// for it; the canonicalisation facet rides :5.
	await feedNotif(port, n('notification', { from: '628111:5@s.whatsapp.net', id: 'n2', type: 'devices' }, [n('add', {}, [n('device', { jid: '628111:5@s.whatsapp.net' })])]))
	assert.equal(deviceUpdates[0].user, '628111@s.whatsapp.net')
	assert.deepEqual(deviceUpdates[0].devices, ['628111:5@s.whatsapp.net'])
	bus.emits.length = 0
	await feedNotif(port, n('notification', { from: '123@newsletter', id: 'n3', type: 'newsletter', participant: '00628222@s.whatsapp.net' }, [n('participant', { action: 'add', jid: '00628111@s.whatsapp.net', role: 'admin' })]))
	const nl = bus.emits.find(([event]) => event === 'newsletter-participants.update')
	assert.equal(nl[1].user, undefined)
	assert.equal(nl[1].author, undefined)
	assert.equal(nl[1].action, 'add')
})

test('HB-849 add. 9: presence drops non-digit userparts and canonicalises the rest', async () => {
	const port = makePort()
	const bus = makeBus()
	const svc = new PresenceService(port, bus)
	svc.start()
	port.handlers.get('presence')(n('presence', { from: 'abc@s.whatsapp.net', type: 'available' }))
	assert.equal(bus.emits.length, 0)
	port.handlers.get('presence')(n('presence', { from: '00628111@s.whatsapp.net', type: 'available' }))
	assert.equal(bus.emits[0][1].id, '628111@s.whatsapp.net')
	bus.emits.length = 0
	port.handlers.get('presence')(n('presence', { from: '628111:5@s.whatsapp.net', type: 'available' }))
	assert.equal(bus.emits[0][1].id, '628111@s.whatsapp.net')
})

// ---------- HB-795 addendum 32: outbound canonical spelling ----------

test('HB-795 add. 32: chatModify indexes and emits the canonical chat spelling', async () => {
	const patches = []
	const chats = new ChatsService(makePort(), makeBus(), { applyPatch: async (spec) => { patches.push(spec) } }) // fix1994: void ack; push() number is a refused primitive ack
	await chats.chatModify('00628111@s.whatsapp.net', { archive: true })
	assert.deepEqual(patches.at(-1).index, ['archive', '628111@s.whatsapp.net'])
	await chats.chatModify('628111:5@s.whatsapp.net', { pin: true })
	assert.deepEqual(patches.at(-1).index, ['pin_v1', '628111@s.whatsapp.net'])
})

test('HB-795 add. 32: contact patches, sidelist delete and picture target depart canonical', async () => {
	const patches = []
	const fakePatcher = { applyPatch: async (spec) => { patches.push(spec) } } // fix1994: void ack; push() number is a refused primitive ack
	const bus = makeBus()
	const contacts = new ContactsService(makePort(), bus, fakePatcher)
	await contacts.addOrEditContact('628111', { fullName: 'A' })
	assert.deepEqual(patches.at(-1).index, ['contact', '628111@s.whatsapp.net'])
	assert.ok(Buffer.from(patches.at(-1).actionInner).includes(Buffer.from('628111@s.whatsapp.net')))
	assert.equal(bus.emits.at(-1)[1].contacts[0].jid, '628111@s.whatsapp.net')
	await contacts.removeContact('00628111@s.whatsapp.net')
	assert.deepEqual(patches.at(-1).index, ['contact', '628111@s.whatsapp.net'])
	assert.equal(await codeOf(() => contacts.addOrEditContact('123@g.us', { fullName: 'A' })), 'service/invalid-request')
	const sport = makePort(() => iqOk([n('usync', {}, [n('list', {}, [n('user', { jid: '628111@s.whatsapp.net' }, [n('sidelist', { type: 'lid' })])])])]))
	const scontacts = new ContactsService(sport, makeBus(), fakePatcher)
	await scontacts.deleteSidelistEntry('628111')
	assert.equal(sport.queries.at(-1).content[0].content[1].content[0].attrs.jid, '628111@s.whatsapp.net')
	const pport = makePort(() => iqOk([n('picture', { url: 'https://mmg.whatsapp.net/y' })]))
	const pcontacts = new ContactsService(pport, makeBus(), fakePatcher)
	await pcontacts.profilePictureUrl('00123@g.us')
	assert.equal(pport.queries.at(-1).attrs.target, '123@g.us')
	await pcontacts.profilePictureUrl('628111:5@s.whatsapp.net')
	assert.equal(pport.queries.at(-1).attrs.target, '628111@s.whatsapp.net')
})

test('HB-795 add. 32: onWhatsApp canonicalises digits across dedupe, query and fallback', async () => {
	const oport = makePort(() => iqOk([n('usync', {}, [n('list', {}, [n('user', { jid: '628111@s.whatsapp.net' }, [n('contact', { type: 'in' }, '+628111')])])])]))
	const results = await new ContactsService(oport, makeBus()).onWhatsApp(['00628111', '628111'])
	assert.deepEqual(results, [{ jid: '628111@s.whatsapp.net', exists: true }])
	const users = oport.queries.at(-1).content[0].content[1].content
	assert.equal(users.length, 1)
	assert.equal(users[0].content[0].content, '+628111')
})

test('HB-795 add. 32: community invite V4 spellings canonicalise and the admin binds to the user domain', async () => {
	const cport = makePort(() => iqOk([]))
	const comms = new CommunitiesService(cport, makeBus())
	await comms.communityRevokeInviteV4('123@g.us', '00628111@s.whatsapp.net')
	assert.equal(cport.queries.at(-1).content[0].content[0].attrs.jid, '628111@s.whatsapp.net')
	assert.equal(await codeOf(() => comms.communityRevokeInviteV4('123@g.us', '456@g.us')), 'service/invalid-request')
	const aport = makePort(() => iqOk([], { from: '123@g.us' }))
	const comms2 = new CommunitiesService(aport, makeBus())
	assert.equal(
		await codeOf(() => comms2.communityAcceptInviteV4({ chat: '123@g.us' }, { groupJid: '123@g.us', inviteCode: 'code1' })),
		'service/invalid-request'
	)
	assert.equal(aport.queries.length, 0)
	const joined = await comms2.communityAcceptInviteV4({ chat: '628111:5@s.whatsapp.net' }, { groupJid: '123@g.us', inviteCode: 'code1' })
	assert.equal(joined, '123@g.us')
	assert.equal(aport.queries.at(-1).content[0].attrs.admin, '628111@s.whatsapp.net')
})

test('HB-795 add. 32: presence targets canonicalise and subscribe binds to the user domain', async () => {
	const port = makePort()
	const svc = new PresenceService(port, makeBus())
	assert.equal(await codeOf(() => svc.presenceSubscribe('00123@g.us')), 'service/invalid-request')
	assert.equal(port.sent.length, 0)
	await svc.presenceSubscribe('00628111@s.whatsapp.net')
	assert.equal(port.sent.at(-1).attrs.to, '628111@s.whatsapp.net')
	await svc.sendPresenceUpdate('composing', '00123@g.us')
	assert.equal(port.sent.at(-1).attrs.to, '123@g.us')
	assert.equal(await codeOf(() => svc.sendPresenceUpdate('composing', 'abc@newsletter')), 'service/invalid-request')
	await svc.sendPresenceUpdate('composing', '628111:5@s.whatsapp.net')
	assert.equal(port.sent.at(-1).attrs.to, '628111@s.whatsapp.net')
})

// ---------- HB-975 addendum 54: required constructor slots ----------

test('HB-975 add. 54: focus-4 constructors refuse missing required slots', async () => {
	assert.equal(await codeOf(() => new ContactsService(makePort(), {})), 'service/invalid-request')
	assert.equal(await codeOf(() => new ContactsService(makePort(), makeBus(), {})), 'service/invalid-request')
	assert.equal(await codeOf(() => new ContactsService({}, makeBus())), 'service/invalid-request')
	assert.equal(await codeOf(() => new PresenceService(makePort(), {})), 'service/invalid-request')
	assert.equal(await codeOf(() => new PresenceService({}, makeBus())), 'service/invalid-request')
	const noCreds = makePort()
	delete noCreds.creds
	assert.equal(await codeOf(() => new PresenceService(noCreds, makeBus())), 'service/invalid-request')
	assert.equal(await codeOf(() => new GroupsService({})), 'service/invalid-request')
	assert.equal(await codeOf(() => new CommunitiesService({})), 'service/invalid-request')
	assert.equal(await codeOf(() => new NotificationsService({}, makeBus())), 'service/invalid-request')
	assert.equal(await codeOf(() => new AppStatePatcher({}, { keys: () => testKeys() })), 'service/invalid-request')
	// Controls: complete ports construct; the chats bus gate stands.
	assert.equal(await codeOf(() => new ContactsService(makePort(), makeBus())), 'RESOLVED')
	assert.equal(await codeOf(() => new ChatsService(makePort(), {})), 'service/invalid-request')
	assert.equal(await codeOf(() => new GroupsService(null)), 'service/invalid-request')
})

// ---------- HB-982 addendum 80: caps after filter/dedupe + residue caps ----------

test('HB-982 add. 80: dirty-collection caps count distinct collections, not duplicates', async () => {
	const port = makePort()
	const dirty = []
	const svc = new NotificationsService(port, makeBus(), { onAppStateDirty: (c) => dirty.push(c) })
	svc.start()
	await feedNotif(port, n('notification', { from: '@s.whatsapp.net', id: 's1', type: 'server_sync' }, [
		...Array.from({ length: 1024 }, () => n('collection', { name: 'regular_low' })),
		n('collection', { name: 'regular_high' })
	]))
	assert.deepEqual(dirty, ['regular_low', 'regular_high'])
	dirty.length = 0
	await feedNotif(port, n('notification', { from: '@s.whatsapp.net', id: 's2', type: 'account_sync' }, [
		...Array.from({ length: 1024 }, () => n('collection', { name: 'regular_low', type: 'dirty' })),
		n('collection', { name: 'regular_high', type: 'dirty' })
	]))
	assert.deepEqual(dirty, ['regular_low', 'regular_high'])
	dirty.length = 0
	await feedNotif(port, n('notification', { from: '@s.whatsapp.net', id: 's3', type: 'server_sync' }, [
		n('collection', { name: 'regular_low' }),
		n('collection', { name: 'regular_high' })
	]))
	assert.deepEqual(dirty, ['regular_low', 'regular_high'])
})

test('HB-982 add. 80: USync user selection, status text and onWhatsApp entries are capped after the filter', async () => {
	const strangers = Array.from({ length: 256 }, (_, i) => n('user', { jid: `${900000 + i}@s.whatsapp.net` }, [n('status', { t: '10' }, 'stranger')]))
	const uport = makePort(() => iqOk([n('usync', {}, [n('list', {}, [...strangers, n('user', { jid: '628111@s.whatsapp.net' }, [n('status', { t: '10' }, 'mine')])])])]))
	const status = await new ContactsService(uport, makeBus()).fetchStatus('628111@s.whatsapp.net')
	assert.equal(status.status, 'mine')
	const lport = makePort(() => iqOk([n('usync', {}, [n('list', {}, [n('user', { jid: '628111@s.whatsapp.net' }, [n('status', { t: '10' }, 'x'.repeat(100000))])])])]))
	const longStatus = await new ContactsService(lport, makeBus()).fetchStatus('628111@s.whatsapp.net')
	assert.equal(longStatus.status, null)
	const oport = makePort(() => iqOk([n('usync', {}, [n('list', {}, [])])]))
	assert.equal(await codeOf(() => new ContactsService(oport, makeBus()).onWhatsApp(['9'.repeat(100)])), 'service/invalid-request')
	assert.equal(await codeOf(() => new ContactsService(oport, makeBus()).onWhatsApp([`+${'6'.repeat(40)}`])), 'service/invalid-request')
})

test('HB-982 add. 80: app-state collection, index and state-map caps bind', async () => {
	const patcher = new AppStatePatcher(makePort(), { keys: () => testKeys() })
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ collection: 'c'.repeat(100000) }))), 'service/invalid-request')
	assert.equal(
		await codeOf(() => patcher.buildPatchNode(patchSpec({ index: Array.from({ length: 10000 }, (_, i) => `p${i}`) }))),
		'service/invalid-request'
	)
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ index: ['x'.repeat(300)] }))), 'service/invalid-request')
	const bigMap = new Map(Array.from({ length: 50000 }, (_, i) => [`k${i}`, new Uint8Array(32)]))
	assert.equal(
		await codeOf(() => patcher.resyncCollection('regular_high', { version: 1, hash: new Uint8Array(128), indexValueMap: bigMap })),
		'service/invalid-request'
	)
	// The ceiling admits exactly its bound and refuses a SET past it.
	const atCeiling = new Map(Array.from({ length: 16384 }, (_, i) => [`k${i}`, new Uint8Array(32)]))
	patcher.resyncCollection('regular_high', { version: 1, hash: foldHash(atCeiling.values()), indexValueMap: atCeiling })
	assert.equal(
		await codeOf(() => patcher.applyPatch(patchSpec({ collection: 'regular_high', index: ['brand', 'new'] }))),
		'service/invalid-request'
	)
	assert.equal(
		await codeOf(() => patcher.applyPatch(patchSpec({ collection: 'regular_high', index: ['brand', 'new'], operation: 'REMOVE' }))),
		'RESOLVED'
	)
})

// ---------- HB-609 addendum 58: first-child shadowing ----------

test('HB-609 add. 58: the first child that passes wins over a broken first child', async () => {
	assert.equal(lowPreKeyCountFromNotification(n('notification', {}, [n('count', { value: 'abc' }), n('count', { value: '3' })]), '@s.whatsapp.net'), 3)
	assert.equal(lowPreKeyCountFromNotification(n('notification', {}, [n('count', { value: '3' })]), '@s.whatsapp.net'), 3)
	assert.equal(lowPreKeyCountFromNotification(n('notification', {}, [n('count', { value: '10' }), n('count', { value: '3' })]), '@s.whatsapp.net'), undefined)
	const port = makePort()
	const bus = makeBus()
	const svc = new NotificationsService(port, bus)
	svc.start()
	const mexPayload = JSON.stringify({ data: { xwa2_notify_new_chat_messages_capping_info_update: { total_quota: 42 } } })
	await feedNotif(port, n('notification', { from: '@s.whatsapp.net', id: 'm1', type: 'mex' }, [
		n('update', { op_name: 'OtherOp' }, '{}'),
		n('update', { op_name: 'MessageCappingInfoNotification' }, mexPayload)
	]))
	assert.equal(bus.emits.length, 1)
	assert.equal(bus.emits[0][1].cap, 42)
	const gport = makePort(() => iqOk([n('invite', {}), n('invite', { code: 'abc123' })]))
	assert.equal(await new GroupsService(gport, makeBus()).inviteCode('123@g.us'), 'abc123')
	assert.equal(await new GroupsService(gport, makeBus()).revokeInviteCode('123@g.us'), 'abc123')
	assert.equal(await new CommunitiesService(gport, makeBus()).communityInviteCode('123@g.us'), 'abc123')
	const pport = makePort(() => iqOk([n('picture', {}), n('picture', { url: 'https://mmg.whatsapp.net/y' })]))
	assert.equal(await new ContactsService(pport, makeBus()).profilePictureUrl('628111@s.whatsapp.net'), 'https://mmg.whatsapp.net/y')
	const mport = makePort(() => iqOk([n('group', { id: '999@g.us', subject: 'Other' }), n('group', { id: '123@g.us', subject: 'Mine' })]))
	assert.equal((await new GroupsService(mport, makeBus()).getGroupMetadata('123@g.us')).subject, 'Mine')
	const onlyOther = makePort(() => iqOk([n('group', { id: '999@g.us', subject: 'Other' })]))
	assert.equal(await codeOf(() => new GroupsService(onlyOther, makeBus()).getGroupMetadata('123@g.us')), 'groups/invalid-response')
	const cport = makePort(() => iqOk([
		n('community', { id: '999@g.us', subject: 'Other' }, [n('parent', {})]),
		n('community', { id: '123@g.us', subject: 'Mine' }, [n('parent', {})])
	]))
	assert.equal((await new CommunitiesService(cport, makeBus()).communityMetadata('123@g.us')).subject, 'Mine')
	const sport = makePort(() => iqOk([n('usync', {}, [n('list', {}, [n('user', { jid: '628111@s.whatsapp.net' }, [n('status', { t: '10' }), n('status', { t: '10' }, 'hi')])])])]))
	assert.equal((await new ContactsService(sport, makeBus()).fetchStatus('628111@s.whatsapp.net')).status, 'hi')
})

// ---------- HB-974 addendum 25: app-state numeric domain ----------

test('HB-974 add. 25: app-state numeric fields refuse at the boundary without consuming a slot', async () => {
	const patcher = new AppStatePatcher(makePort(), { keys: () => testKeys() })
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ timestampMs: Number.NaN }))), 'service/invalid-request')
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ timestampMs: 1.9 }))), 'service/invalid-request')
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ timestampMs: '123' }))), 'service/invalid-request')
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ timestampMs: -1 }))), 'service/invalid-request')
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ apiVersion: 0 }))), 'service/invalid-request')
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ collection: 'fresh_coll', apiVersion: 1.5 }))), 'service/invalid-request')
	assert.equal(patcher.collectionState('fresh_coll'), undefined)
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ actionField: 0 }))), 'service/invalid-request')
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ actionField: 1.5 }))), 'service/invalid-request')
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ collection: 'fresh_coll2', deviceIndex: -1 }))), 'service/invalid-request')
	assert.equal(patcher.collectionState('fresh_coll2'), undefined)
	// Batch 3.0.26 items 83-85 (HB-974 addendum 61)
	// supersede the zero-timestamp control: the receive
	// side refuses a zero action timestamp, so the send
	// domain is the receive domain (timestamp at least
	// 1) — a zero stamp would build a patch no fetch can
	// adopt whole.
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ timestampMs: 0 }))), 'service/invalid-request')
	// Control: the smallest in-domain stamp builds.
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ timestampMs: 1 }))), 'RESOLVED')
})

// ---------- HB-593 addendum 3: version increment ceiling ----------

test('HB-593 add. 3: the live version increment refuses past the uint32 ceiling', async () => {
	const patcher = new AppStatePatcher(makePort(), { keys: () => testKeys() })
	patcher.resyncCollection('regular_low', { version: 0xfffffffe, hash: new Uint8Array(128), indexValueMap: new Map() })
	// Batch 3.0.25 amendment (HB-593 add. 6, item 17): the
	// refusal now starts at the adoption ceiling itself — a
	// base AT 0xfffffffe is exhausted, because the patch it
	// would build (0xffffffff) is a state no resync can
	// adopt back. The version stands at the ceiling.
	assert.equal(await codeOf(() => patcher.applyPatch(patchSpec())), 'service/invalid-request')
	assert.equal(patcher.collectionState('regular_low').version, 0xfffffffe)
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec())), 'service/invalid-request')
	assert.equal(await codeOf(() => patcher.applyPatch(patchSpec())), 'service/invalid-request')
	assert.equal(patcher.collectionState('regular_low').version, 0xfffffffe)
	// Control: the adoption ceiling still refuses 0xffffffff.
	assert.equal(
		await codeOf(() => patcher.resyncCollection('regular_high', { version: 0xffffffff, hash: new Uint8Array(128), indexValueMap: new Map() })),
		'service/invalid-request'
	)
})

// ---------- HB-1018 addendum 83: app-state identifier hygiene ----------

test('HB-1018 add. 83: app-state collection and index identifiers are clean', async () => {
	const patcher = new AppStatePatcher(makePort(), { keys: () => testKeys() })
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ collection: ' ' }))), 'service/invalid-request')
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ collection: 'a\u0001b' }))), 'service/invalid-request')
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ index: [''] }))), 'service/invalid-request')
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ index: ['a\u0001b'] }))), 'service/invalid-request')
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ index: ['a b'] }))), 'service/invalid-request')
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec({ collection: '' }))), 'service/invalid-request')
	assert.equal(
		await codeOf(() => patcher.resyncCollection(' ', { version: 1, hash: new Uint8Array(128), indexValueMap: new Map() })),
		'service/invalid-request'
	)
	assert.equal(await codeOf(() => patcher.buildPatchNode(patchSpec())), 'RESOLVED')
})

// ---------- HB-676 addendum 82: contacts patcher thenable ----------

test('HB-676 add. 82: contacts patcher awaits adopt foreign thenables', async () => {
	const thenable2 = { then: (res) => { res(); return Promise.reject(new Error('deep boom')) } }
	const foreignPatcher = { applyPatch: () => thenable2 }
	const before = unhandled
	await new ContactsService(makePort(), makeBus(), foreignPatcher).addOrEditContact('628111@s.whatsapp.net', { fullName: 'A' })
	await new ContactsService(makePort(), makeBus(), foreignPatcher).removeContact('628111@s.whatsapp.net')
	await tick()
	assert.equal(unhandled - before, 0)
	// Control: the chats mirror over the same patcher stays clean.
	const before2 = unhandled
	await new ChatsService(makePort(), makeBus(), foreignPatcher).chatModify('628111@s.whatsapp.net', { archive: true })
	await tick()
	assert.equal(unhandled - before2, 0)
})

// ---------- HB-954 addendum 2: addressingMode closed set ----------

test('HB-954 add. 2: community addressingMode surfaces only the recorded texts', () => {
	const bogus = parseCommunityNode(n('community', { id: '123@g.us', subject: 'C' }, [n('addressing_mode', {}, 'bogus'), n('parent', {})]))
	assert.equal(bogus.addressingMode, undefined)
	const lid = parseCommunityNode(n('community', { id: '123@g.us', subject: 'C' }, [n('addressing_mode', {}, 'lid'), n('parent', {})]))
	assert.equal(lid.addressingMode, 'lid')
	const pn = parseCommunityNode(n('community', { id: '123@g.us', subject: 'C' }, [n('addressing_mode', {}, 'pn'), n('parent', {})]))
	assert.equal(pn.addressingMode, 'pn')
})
