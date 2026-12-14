// fix320-g49.test.mjs — batch 3.0.20 group G49 (run-2753,
// focus 4 groups/chats/notifications) regressions:
//
//   HB-609 addendum 63 (item 661): first-child/first-of-tag
//   shadowing residual — an unusable first container or
//   field hid the valid answer behind it in the group and
//   community parsers, four community response containers,
//   communityAcceptInvite, and six notification branches.
//   HB-849 addendum 12 (item 662): presence, blocklist and
//   receipt user bindings carried no 32-digit cap, so a
//   200-digit (or non-digit, on the blocklist) userpart was
//   emitted as a ghost identity fact.
//   HB-795 addendum 37 (item 663): readMessages keyed its
//   store lookup and wire receipt on the caller's verbatim
//   chat spelling, so a leading-zero or device spelling
//   silently missed the canonical record, and a ghost
//   domain resolved as a silent 0.
//   HB-729 addendum 13 (item 664): an unknown key inside
//   the chatModify star payload (a typo'd 'fromme') was
//   ignored, patching the fromMe '0' key as a success.
//   HB-851 addendum 5 (item 665): communityCreate sent a
//   whitespace-only body verbatim and sent an empty
//   description node for an empty or absent body.
//   HB-912 addendum 7 (item 666): the groups
//   updateDescription emit omitted the descriptionId its
//   own wire write had just issued.
//   HB-795 addendum 38 (item 667): the presence self-echo
//   emitted the device-form own id with an empty
//   presences map.
//   HB-795 addendum 39 (item 668): two handles on one
//   shared TypedBus registration were not refcounted, so
//   the first unsubscribe killed the second owner's
//   subscription silently.
//
// Trials mirror the run-2753 hunt probe facets and fail
// without their fix; controls pin the behaviour that must
// not change. Fully offline against fake ports.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const tick = async () => {
	for (let i = 0; i < 8; i++) {
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
}
const LONG = '9'.repeat(200)

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iq = (content) => node('iq', { type: 'result' }, content)

const groupNode = (id, subject = 'Subjek', extra = []) =>
	node('group', { id, subject, creator: '628111@s.whatsapp.net', creation: '1700000000' }, [
		node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' }),
		...extra
	])

const descChild = (id, body) => node('description', { id }, [node('body', {}, body)])

class FakeQueryPort {
	constructor(handler) {
		this.handler = handler
		this.queries = []
	}

	async query(queried) {
		this.queries.push(queried)
		return this.handler(queried, this.queries.length)
	}

	onNode() {
		return () => {}
	}

	sendNode() {}

	creds() {
		return { me: { id: '628999@s.whatsapp.net' } }
	}
}

class FakeNotifPort {
	constructor() {
		this.handlers = new Map()
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	inject(injected) {
		for (const handler of [...(this.handlers.get(injected.tag) ?? [])]) {
			handler(injected)
		}
	}

	sendNode() {}

	async query() {
		throw new Error('unused')
	}

	creds() {
		return { me: { id: '628999@s.whatsapp.net' } }
	}
}

const notif = (attrs, content) => node('notification', attrs, content)
const childTag = (queried) => queried?.content?.[0]?.tag

// ---- HB-609 addendum 63: parse shadowing -------------------------------

test('HB-609 addendum 63: group parse picks the first usable field candidate, not the first of its tag', async () => {
	const mkGroups = (extra) =>
		new GroupsService(new FakeQueryPort(() => iq([groupNode('111@g.us', 'Grup', extra)])), new TypedBus())
	const services = []
	const meta = async (extra) => {
		const svc = mkGroups(extra)
		services.push(svc)
		return svc.getGroupMetadata('111@g.us')
	}

	// A blank first description shadows neither the valid
	// body behind it nor its id pairing.
	const desc = await meta([descChild('D1', '   '), descChild('D2', 'Baru')])
	assert.equal(desc.description, 'Baru')
	assert.equal(desc.descriptionId, 'D2')
	// A blank first body inside one description node.
	const body = await meta([
		node('description', { id: 'D1' }, [node('body', {}, '   '), node('body', {}, 'Baru')])
	])
	assert.equal(body.description, 'Baru')
	assert.equal(body.descriptionId, 'D1')
	// Control: a lone blank description states no body; its
	// id still names the current description version.
	const blankOnly = await meta([descChild('D1', '   ')])
	assert.equal(blankOnly.description, undefined)
	assert.equal(blankOnly.descriptionId, 'D1')

	const eph = await meta([
		node('ephemeral', { expiration: 'bogus' }),
		node('ephemeral', { expiration: '86400' })
	])
	assert.equal(eph.ephemeralDuration, 86400)
	// An over-maximum first expiration does not shadow a
	// stated one either.
	const ephMax = await meta([
		node('ephemeral', { expiration: '999999999' }),
		node('ephemeral', { expiration: '0' })
	])
	assert.equal(ephMax.ephemeralDuration, 0)
	// Control: only garbage expirations state no duration.
	const ephNone = await meta([node('ephemeral', { expiration: 'bogus' })])
	assert.equal(ephNone.ephemeralDuration, undefined)

	const mode = await meta([
		node('member_add_mode', {}, 'bogus'),
		node('member_add_mode', {}, 'all_member_add')
	])
	assert.equal(mode.memberAddMode, 'all_member')
	// Controls: absent keeps the restrictive default; a
	// present-but-unrecorded text leaves the field unstated.
	assert.equal((await meta([])).memberAddMode, 'admin')
	assert.equal((await meta([node('member_add_mode', {}, 'bogus')])).memberAddMode, undefined)

	const link = await meta([
		node('linked_parent', { jid: 'abc@newsletter' }),
		node('linked_parent', { jid: '999@g.us' })
	])
	assert.equal(link.linkedParent, '999@g.us')
	assert.equal((await meta([node('linked_parent', { jid: 'abc@newsletter' })])).linkedParent, undefined)

	const keyChild = node('group_encryption_key', { key_id: '7' }, new Uint8Array([1, 2, 3, 4]))
	const keys = await meta([
		node('encryption_keys', {}, []),
		node('encryption_keys', {}, [keyChild])
	])
	assert.equal(keys.encryptionKeys?.groupEncryptionKey.keyId, 7)
	// An unusable first key child inside one container.
	const keysInner = await meta([
		node('encryption_keys', {}, [node('group_encryption_key', { key_id: 'x' }, new Uint8Array([1])), keyChild])
	])
	assert.equal(keysInner.encryptionKeys?.groupEncryptionKey.keyId, 7)
	assert.equal((await meta([node('encryption_keys', {}, [])])).encryptionKeys, undefined)

	for (const svc of services) {
		svc.dispose()
	}
})

test('HB-609 addendum 63: community parse picks the first usable field candidate', async () => {
	const commNode = (extra) =>
		node('community', { id: '888@g.us', subject: 'Kom' }, [
			node('participant', { jid: '628111@s.whatsapp.net' }),
			...extra
		])
	const meta = async (extra) =>
		new CommunitiesService(new FakeQueryPort(() => iq([commNode(extra)])), new TypedBus()).communityMetadata('888@g.us')

	const mode = await meta([node('addressing_mode', {}, 'bogus'), node('addressing_mode', {}, 'lid')])
	assert.equal(mode.addressingMode, 'lid')
	assert.equal((await meta([node('addressing_mode', {}, 'bogus')])).addressingMode, undefined)

	const desc = await meta([descChild('D1', '   '), descChild('D2', 'Baru')])
	assert.equal(desc.description, 'Baru')
	assert.equal(desc.descriptionId, 'D2')

	const eph = await meta([node('ephemeral', { expiration: 'bogus' }), node('ephemeral', { expiration: '86400' })])
	assert.equal(eph.ephemeralDuration, 86400)

	const member = await meta([
		node('member_add_mode', {}, 'bogus'),
		node('member_add_mode', {}, 'all_member_add')
	])
	assert.equal(member.memberAddMode, 'all_member')

	const link = await meta([
		node('linked_parent', { jid: 'abc@newsletter' }),
		node('linked_parent', { jid: '999@g.us' })
	])
	assert.equal(link.linkedParent, '999@g.us')
})

test('HB-609 addendum 63: community response containers try candidates until one yields content', async () => {
	// Linked groups: an empty <sub_groups> first.
	const linkedHandler = (subs) => (queried) => (childTag(queried) === 'query' ? iq([groupNode('111@g.us')]) : iq(subs))
	const subNode = (groups) => node('sub_groups', {}, groups)
	const c1 = new CommunitiesService(
		new FakeQueryPort(linkedHandler([subNode([]), subNode([groupNode('222@g.us', 'Sub')])])),
		new TypedBus()
	)
	assert.deepEqual(
		(await c1.communityFetchLinkedGroups('111@g.us')).linkedGroups.map((g) => g.id),
		['222@g.us']
	)
	// Control: a single empty container is a genuine empty
	// listing; no container at all keeps the refusal.
	const c1c = new CommunitiesService(new FakeQueryPort(linkedHandler([subNode([])])), new TypedBus())
	assert.deepEqual((await c1c.communityFetchLinkedGroups('111@g.us')).linkedGroups, [])
	const c1n = new CommunitiesService(new FakeQueryPort(linkedHandler([])), new TypedBus())
	await assert.rejects(() => c1n.communityFetchLinkedGroups('111@g.us'), hasCode('communities/invalid-response'))

	// Approval requests list.
	const reqNode = (entries) => node('membership_approval_requests', {}, entries)
	const reqEntry = node('membership_approval_request', { jid: '628111@s.whatsapp.net' })
	const c2 = new CommunitiesService(new FakeQueryPort(() => iq([reqNode([]), reqNode([reqEntry])])), new TypedBus())
	assert.equal((await c2.communityRequestParticipantsList('888@g.us')).length, 1)
	const c2c = new CommunitiesService(new FakeQueryPort(() => iq([reqNode([])])), new TypedBus())
	assert.deepEqual(await c2c.communityRequestParticipantsList('888@g.us'), [])
	const c2n = new CommunitiesService(new FakeQueryPort(() => iq([])), new TypedBus())
	await assert.rejects(() => c2n.communityRequestParticipantsList('888@g.us'), hasCode('communities/invalid-response'))

	// Approval requests update: an empty action container
	// inside the first wrapper.
	const mra = (entries) => node('membership_requests_action', {}, [node('approve', {}, entries)])
	const pEntry = node('participant', { jid: '628111@s.whatsapp.net' })
	const c3 = new CommunitiesService(new FakeQueryPort(() => iq([mra([]), mra([pEntry])])), new TypedBus())
	assert.equal((await c3.communityRequestParticipantsUpdate('888@g.us', ['628111@s.whatsapp.net'], 'approve')).length, 1)
	const c3c = new CommunitiesService(new FakeQueryPort(() => iq([mra([])])), new TypedBus())
	// HB-852 add. 3: the unanswered participant earns an explicit
	// 'missing' outcome instead of an empty result.
	assert.deepEqual(await c3c.communityRequestParticipantsUpdate('888@g.us', ['628111@s.whatsapp.net'], 'approve'), [
		{ jid: '628111@s.whatsapp.net', status: 'missing' }
	])
	const c3n = new CommunitiesService(new FakeQueryPort(() => iq([])), new TypedBus())
	await assert.rejects(
		() => c3n.communityRequestParticipantsUpdate('888@g.us', ['628111@s.whatsapp.net'], 'approve'),
		hasCode('communities/invalid-response')
	)

	// Participants update: an empty <add> first.
	const c4 = new CommunitiesService(
		new FakeQueryPort(() => iq([node('add', {}, []), node('add', {}, [pEntry])])),
		new TypedBus()
	)
	assert.equal((await c4.communityParticipantsUpdate('888@g.us', ['628111@s.whatsapp.net'], 'add')).length, 1)
	const c4c = new CommunitiesService(new FakeQueryPort(() => iq([node('add', {}, [])])), new TypedBus())
	assert.deepEqual(await c4c.communityParticipantsUpdate('888@g.us', ['628111@s.whatsapp.net'], 'add'), [
		{ jid: '628111@s.whatsapp.net', status: 'missing' }
	])

	// Accept invite: a jid-less <community> first.
	const c5 = new CommunitiesService(
		new FakeQueryPort(() => iq([node('community', {}), node('community', { jid: '999@g.us' })])),
		new TypedBus()
	)
	assert.equal(await c5.communityAcceptInvite('KODE123'), '999@g.us')
	const c5c = new CommunitiesService(new FakeQueryPort(() => iq([node('community', {})])), new TypedBus())
	await assert.rejects(() => c5c.communityAcceptInvite('KODE123'), hasCode('communities/invalid-response'))
})

test('HB-609 addendum 63: notification branches read past an unusable first child', async () => {
	const bus = new TypedBus()
	const ev = { groupsUpdate: [], contactsUpdate: [], reaction: [], settings: [], joinReq: [], memberTag: [] }
	bus.on('groups.update', (e) => ev.groupsUpdate.push(e))
	bus.on('contacts.update', (e) => ev.contactsUpdate.push(e))
	bus.on('newsletter.reaction', (e) => ev.reaction.push(e))
	bus.on('newsletter-settings.update', (e) => ev.settings.push(e))
	bus.on('group.join-request', (e) => ev.joinReq.push(e))
	bus.on('group.member-tag.update', (e) => ev.memberTag.push(e))
	const port = new FakeNotifPort()
	const svc = new NotificationsService(port, bus, {})
	svc.start()

	// Picture: a <set> without an id first.
	port.inject(notif({ from: '111@g.us', id: 'N1', type: 'picture' }, [node('set', {}), node('set', { id: 'PIC2' })]))
	await tick()
	assert.equal(ev.groupsUpdate.length, 1)
	assert.equal(ev.groupsUpdate[0].groups[0].pictureId, 'PIC2')
	assert.equal(ev.contactsUpdate[0].contacts[0].imgUrl, 'changed')
	// Control: an id-less set alone changes the contact
	// picture but states no group picture id.
	port.inject(notif({ from: '111@g.us', id: 'N1C', type: 'picture' }, [node('set', {})]))
	await tick()
	assert.equal(ev.groupsUpdate.length, 1)
	assert.equal(ev.contactsUpdate.length, 2)

	// Newsletter reaction: an empty inner <reaction> first.
	port.inject(
		notif({ from: '123@newsletter', id: 'N2', type: 'newsletter' }, [
			node('reaction', { message_id: 'M1' }, [node('reaction', {}), node('reaction', { code: 'FIRE' })])
		])
	)
	await tick()
	assert.deepEqual(ev.reaction[0], { jid: '123@newsletter', messageId: 'M1', reaction: 'FIRE' })

	// Newsletter settings: an empty <settings> first, and a
	// blank <name> first inside one settings node.
	port.inject(
		notif({ from: '123@newsletter', id: 'N3', type: 'newsletter' }, [
			node('update', {}, [node('settings', {}, []), node('settings', {}, [node('name', {}, 'Kanal')])])
		])
	)
	await tick()
	assert.equal(ev.settings.length, 1)
	assert.equal(ev.settings[0].settings.name, 'Kanal')
	port.inject(
		notif({ from: '123@newsletter', id: 'N3B', type: 'newsletter' }, [
			node('update', {}, [node('settings', {}, [node('name', {}, ' '), node('name', {}, 'Kanal2')])])
		])
	)
	await tick()
	assert.equal(ev.settings.length, 2)
	assert.equal(ev.settings[1].settings.name, 'Kanal2')
	// Control: blank-only settings state no change.
	port.inject(
		notif({ from: '123@newsletter', id: 'N3C', type: 'newsletter' }, [
			node('update', {}, [node('settings', {}, [node('name', {}, ' ')])])
		])
	)
	await tick()
	assert.equal(ev.settings.length, 2)

	// Group description: a blank body first, then the
	// desc-attribute fallback behind a blank body.
	port.inject(
		notif({ from: '111@g.us', id: 'N4', type: 'w:gp2' }, [
			node('description', { id: 'D2' }, [node('body', {}, '   '), node('body', {}, 'Baru')])
		])
	)
	await tick()
	assert.equal(ev.groupsUpdate.at(-1).groups[0].description, 'Baru')
	port.inject(
		notif({ from: '111@g.us', id: 'N4B', type: 'w:gp2' }, [
			node('description', { id: 'D3', desc: 'DariAttr' }, [node('body', {}, '   ')])
		])
	)
	await tick()
	assert.equal(ev.groupsUpdate.at(-1).groups[0].description, 'DariAttr')

	// Membership approval mode: an unrecorded state first.
	port.inject(
		notif({ from: '111@g.us', id: 'N5', type: 'w:gp2' }, [
			node('membership_approval_mode', {}, [node('group_join', { state: 'bogus' }), node('group_join', { state: 'on' })])
		])
	)
	await tick()
	assert.equal(ev.groupsUpdate.at(-1).groups[0].joinApprovalMode, true)

	// Join request: a wrong-domain participant first; the
	// member_tag mirror behaves the same.
	port.inject(
		notif({ from: '111@g.us', id: 'N6', type: 'w:gp2' }, [
			node('request', {}, [node('participant', { jid: '123@g.us' }), node('participant', { jid: '628111@s.whatsapp.net' })])
		])
	)
	await tick()
	assert.equal(ev.joinReq.length, 1)
	assert.equal(ev.joinReq[0].participant, '628111@s.whatsapp.net')
	port.inject(
		notif({ from: '111@g.us', id: 'N6B', type: 'w:gp2' }, [
			node('member_tag', {}, [node('participant', { jid: '123@g.us' }), node('participant', { jid: '628222@s.whatsapp.net' })])
		])
	)
	await tick()
	assert.equal(ev.memberTag.length, 1)
	assert.equal(ev.memberTag[0].participant, '628222@s.whatsapp.net')
	svc.dispose()
})

// ---- HB-849 addendum 12: 32-digit user cap -----------------------------

const makePresence = (meId = '628111:5@s.whatsapp.net') => {
	const bus = new TypedBus()
	const pres = []
	bus.on('presence.update', (e) => pres.push(e))
	const handlers = new Map()
	const port = {
		onNode(tag, h) {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(h)
			return () => handlers.get(tag).delete(h)
		},
		sent: [],
		sendNode(n) {
			this.sent.push(n)
		},
		creds() {
			return { me: { id: meId } }
		}
	}
	const svc = new PresenceService(port, bus)
	svc.start()
	const inject = (n) => {
		for (const h of [...(handlers.get(n.tag) ?? [])]) {
			h(n)
		}
	}

	return { svc, pres, inject, port }
}

test('HB-849 addendum 12: presence refuses a userpart past 32 significant digits', () => {
	const { svc, pres, inject } = makePresence()
	inject(node('presence', { from: `${LONG}@s.whatsapp.net` }))
	assert.equal(pres.length, 0)
	inject(node('presence', { from: `${'9'.repeat(33)}@s.whatsapp.net` }))
	assert.equal(pres.length, 0)
	inject(node('chatstate', { from: '111@g.us', participant: `${LONG}@s.whatsapp.net` }, [node('composing', {})]))
	assert.equal(pres.length, 0)
	// Controls: a 32-digit userpart emits; a leading-zero
	// spelling canonicalises and emits (the cap counts
	// significant digits, like the outbound target binding).
	inject(node('presence', { from: `${'9'.repeat(32)}@s.whatsapp.net` }))
	assert.equal(pres.length, 1)
	assert.equal(pres[0].id, `${'9'.repeat(32)}@s.whatsapp.net`)
	inject(node('presence', { from: '00628111@s.whatsapp.net' }))
	assert.equal(pres.length, 2)
	assert.equal(pres[1].id, '628111@s.whatsapp.net')
	inject(node('presence', { from: 'abc@s.whatsapp.net' }))
	assert.equal(pres.length, 2)
	svc.dispose()
})

test('HB-849 addendum 12: blocklist entries bind to the canonical capped user address', async () => {
	const bus = new TypedBus()
	const blocklist = []
	bus.on('blocklist.update', (e) => blocklist.push(e))
	const port = new FakeNotifPort()
	const svc = new NotificationsService(port, bus, {})
	svc.start()
	port.inject(
		notif({ from: '@s.whatsapp.net', id: 'B1', type: 'account_sync' }, [
			node('blocklist', {}, [
				node('item', { jid: 'abc@s.whatsapp.net', action: 'block' }),
				node('item', { jid: `${LONG}@s.whatsapp.net`, action: 'block' }),
				node('item', { jid: '00628222@s.whatsapp.net', action: 'block' }),
				node('item', { jid: '628111@s.whatsapp.net', action: 'block' }),
				node('item', { jid: '628111:5@s.whatsapp.net', action: 'block' }),
				node('item', { jid: '123@g.us', action: 'block' })
			])
		])
	)
	await tick()
	// Only the canonical user survives; its device spelling
	// is the same delta and dedupes.
	assert.deepEqual(blocklist, [{ blocklist: ['628111@s.whatsapp.net'], action: 'block' }])
	svc.dispose()
})

const stubSignal = {
	async encryptForPeer() {
		return new Uint8Array()
	},
	async encryptForGroup() {
		return new Uint8Array()
	},
	async createGroupSession() {
		return { distributionMessage: new Uint8Array(), keyId: 1 }
	},
	async processPeerBundle() {},
	async decryptFromPeer() {
		throw new Error('unused')
	},
	async decryptFromGroup() {
		throw new Error('unused')
	},
	async processGroupDistribution() {},
	async resetPeer() {},
	async ownPreKeyBundle() {
		return undefined
	},
	async identityKeyPair() {
		return undefined
	},
	async registrationId() {
		return 1
	}
}

const makeMessages = (store = new MemoryMessageStore()) => {
	const handlers = new Map()
	const sent = []
	const port = {
		signal: stubSignal,
		identity: new IdentityMap(),
		onNode(tag, h) {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(h)
			return () => handlers.get(tag).delete(h)
		},
		sendNode(n) {
			sent.push(n)
		},
		async query() {
			throw new Error('unused')
		},
		creds() {
			return { me: { id: '628999@s.whatsapp.net' } }
		}
	}
	const bus = new TypedBus()
	const receipts = []
	bus.on('message-receipt.update', (e) => receipts.push(e))
	const svc = new MessagesService(port, bus, { store, sleep: async () => {} })
	svc.start()
	const inject = (n) => {
		for (const h of [...(handlers.get(n.tag) ?? [])]) {
			h(n)
		}
	}

	return { svc, sent, receipts, inject, store }
}

test('HB-849 addendum 12: receipt bindings refuse a userpart past 32 significant digits', async () => {
	const { svc, receipts, inject } = makeMessages()
	// A 200-digit participant earns no participant stamp.
	inject(
		node('receipt', { from: '111@g.us', to: '628999@s.whatsapp.net', id: 'M1', type: 'read', participant: `${LONG}@s.whatsapp.net` })
	)
	await tick()
	assert.equal(receipts.length, 1)
	assert.equal(receipts[0].receipts[0].participant, undefined)
	// A 200-digit group chat states no receipt at all.
	inject(node('receipt', { from: `${LONG}@g.us`, to: '628999@s.whatsapp.net', id: 'M2', type: 'read' }))
	await tick()
	assert.equal(receipts.length, 1)
	// Control: a leading-zero participant canonicalises and
	// stamps (the cap counts significant digits).
	inject(
		node('receipt', { from: '00111@g.us', to: '628999@s.whatsapp.net', id: 'M3', type: 'read', participant: '00628111:5@s.whatsapp.net' })
	)
	await tick()
	assert.equal(receipts.length, 2)
	assert.equal(receipts[1].receipts[0].chatId, '111@g.us')
	assert.equal(receipts[1].receipts[0].participant, '628111@s.whatsapp.net')
	svc.dispose()
})

// ---- HB-795 addendum 37: readMessages canonical chat -------------------

test('HB-795 addendum 37: readMessages canonicalises and binds the chat id', async () => {
	const store = new MemoryMessageStore()
	store.upsert('123@g.us', {
		id: 'G-1',
		chatId: '123@g.us',
		from: '628111@s.whatsapp.net',
		fromMe: false,
		content: { text: 'halo' },
		timestamp: 1700000000
	})
	store.upsert('628111@s.whatsapp.net', {
		id: 'D-1',
		chatId: '628111@s.whatsapp.net',
		from: '628111@s.whatsapp.net',
		fromMe: false,
		content: { text: 'halo' },
		timestamp: 1700000000
	})
	const { svc, sent } = makeMessages(store)

	assert.equal(await svc.readMessages('00123@g.us', ['G-1']), 1)
	assert.equal(sent.at(-1).attrs.to, '123@g.us')
	assert.equal(sent.at(-1).attrs.participant, '628111@s.whatsapp.net')
	assert.equal(sent.at(-1).attrs.type, 'read')

	assert.equal(await svc.readMessages('123:5@g.us', ['G-1']), 1)
	assert.equal(sent.at(-1).attrs.to, '123@g.us')

	// A device-form direct chat finds its canonical record
	// and carries no participant stamp.
	assert.equal(await svc.readMessages('628111:5@s.whatsapp.net', ['D-1']), 1)
	assert.equal(sent.at(-1).attrs.to, '628111@s.whatsapp.net')
	assert.equal(sent.at(-1).attrs.participant, undefined)

	// A bare digit string keys as its phone-number chat.
	assert.equal(await svc.readMessages('628111', ['D-1']), 1)
	assert.equal(sent.at(-1).attrs.to, '628111@s.whatsapp.net')

	// A ghost domain or non-digit userpart refuses at the
	// boundary instead of resolving as a silent 0.
	for (const ghost of ['abc@evil.example', 'abc@s.whatsapp.net', `${LONG}@g.us`, 'xyz', '@g.us']) {
		assert.throws(() => svc.readMessages(ghost, ['G-1']), hasCode('messages/invalid-input'))
	}

	// Control: the canonical spelling is unchanged, and an
	// unknown id in a bound chat still resolves as 0.
	assert.equal(await svc.readMessages('123@g.us', ['G-1']), 1)
	assert.equal(await svc.readMessages('123@g.us', ['NOPE']), 0)
	svc.dispose()

	// The async-store path canonicalises the same way.
	class AsyncStore extends MemoryMessageStore {
		async getInbound(chatId, id) {
			return super.getInbound(chatId, id)
		}
	}

	const asyncStore = new AsyncStore()
	asyncStore.upsert('123@g.us', {
		id: 'G-1',
		chatId: '123@g.us',
		from: '628111@s.whatsapp.net',
		fromMe: false,
		content: { text: 'halo' },
		timestamp: 1700000000
	})
	const asyncSvc = makeMessages(asyncStore)
	assert.equal(await asyncSvc.svc.readMessages('00123@g.us', ['G-1']), 1)
	assert.equal(asyncSvc.sent.at(-1).attrs.to, '123@g.us')
	asyncSvc.svc.dispose()
})

// ---- HB-729 addendum 13: star unknown key ------------------------------

test('HB-729 addendum 13: an unknown star key refuses before any patch', async () => {
	const specs = []
	const chats = new ChatsService(new FakeQueryPort(() => iq([])), new TypedBus(), {
		applyPatch: async (spec) => {
			specs.push(spec)
		}
	})
	await assert.rejects(
		() => chats.chatModify('628111@s.whatsapp.net', { star: { messageId: 'M1', starred: true, fromme: true } }),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		() => chats.chatModify('628111@s.whatsapp.net', { star: { messageId: 'M1', starred: true, particpant: '628222@s.whatsapp.net' } }),
		hasCode('service/invalid-request')
	)
	// The refusal lands during validation: a recognised
	// sibling key in the same call applies nothing either.
	await assert.rejects(
		() => chats.chatModify('628111@s.whatsapp.net', { archive: true, star: { messageId: 'M1', starred: true, fromme: true } }),
		hasCode('service/invalid-request')
	)
	assert.equal(specs.length, 0)
	// Control: the recorded keys patch the fromMe '1' key.
	await chats.chatModify('628111@s.whatsapp.net', { star: { messageId: 'M1', starred: true, fromMe: true } })
	assert.deepEqual(specs[0].index, ['star', '628111@s.whatsapp.net', 'M1', '1', '0'])
})

// ---- HB-851 addendum 5: communityCreate body ---------------------------

test('HB-851 addendum 5: communityCreate refuses a blank body and omits the node for an empty one', async () => {
	const port = new FakeQueryPort(() => iq([groupNode('888@g.us', 'Kom')]))
	const comm = new CommunitiesService(port, new TypedBus())
	await assert.rejects(() => comm.communityCreate('Kom', '   '), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)

	const createChildren = () => port.queries.at(-1).content[0].content
	await comm.communityCreate('Kom', '')
	assert.deepEqual(
		createChildren().map((c) => c.tag),
		['parent', 'allow_non_admin_sub_group_creation', 'create_general_chat']
	)
	await comm.communityCreate('Kom')
	assert.deepEqual(
		createChildren().map((c) => c.tag),
		['parent', 'allow_non_admin_sub_group_creation', 'create_general_chat']
	)
	// Control: a stated body rides its description node.
	await comm.communityCreate('Kom', 'Halo')
	const desc = createChildren().find((c) => c.tag === 'description')
	assert.equal(new TextDecoder().decode(desc.content[0].content), 'Halo')
	assert.match(desc.attrs.id, /^[0-9a-f]{12}$/)
})

// ---- HB-912 addendum 7: descriptionId emit -----------------------------

test('HB-912 addendum 7: the groups description emit carries the id its wire write issued', async () => {
	const bus = new TypedBus()
	const updates = []
	bus.on('groups.update', (e) => updates.push(e))
	let descAttrs
	const port = new FakeQueryPort((queried) => {
		if (childTag(queried) === 'query') {
			return iq([groupNode('111@g.us', 'Grup', [descChild('D1', 'Lama')])])
		}

		if (childTag(queried) === 'description') {
			descAttrs = queried.content[0].attrs
			return iq([])
		}

		return iq([])
	})
	const groups = new GroupsService(port, bus)
	await groups.getGroupMetadata('111@g.us')
	updates.length = 0
	await groups.updateDescription('111@g.us', 'Baru')
	assert.equal(typeof descAttrs.id, 'string')
	assert.equal(descAttrs.prev, 'D1')
	const setEmit = updates.at(-1).groups[0]
	assert.equal(setEmit.description, 'Baru')
	assert.equal(setEmit.descriptionId, descAttrs.id)

	// The delete forms state no id; since HB-912 addendum 11
	// (batch 3.0.23) they state description: null, the merge's
	// delete form, instead of naming no description at all.
	await groups.updateDescription('111@g.us')
	assert.equal(descAttrs.delete, 'true')
	assert.equal('id' in descAttrs, false)
	const deleteEmit = updates.at(-1).groups[0]
	assert.equal(deleteEmit.description, null)
	assert.equal('descriptionId' in deleteEmit, false)
	await groups.updateDescription('111@g.us', '')
	const emptyEmit = updates.at(-1).groups[0]
	assert.equal(emptyEmit.description, null)
	assert.equal('descriptionId' in emptyEmit, false)
	groups.dispose()

	// Control: the community emit already paired body and
	// id; it still does.
	const busC = new TypedBus()
	const updatesC = []
	busC.on('groups.update', (e) => updatesC.push(e))
	const portC = new FakeQueryPort((queried) => {
		if (childTag(queried) === 'query') {
			return iq([
				node('community', { id: '888@g.us', subject: 'Kom' }, [
					node('participant', { jid: '628111@s.whatsapp.net' }),
					descChild('D1', 'Lama')
				])
			])
		}

		return iq([])
	})
	const comm = new CommunitiesService(portC, busC)
	const returnedId = await comm.communityUpdateDescription('888@g.us', 'Baru')
	assert.equal(updatesC.at(-1).groups[0].descriptionId, returnedId)
})

// ---- HB-795 addendum 38: presence self-echo ----------------------------

test('HB-795 addendum 38: the presence self-echo is canonical and carries its state', async () => {
	const { svc, pres, inject } = makePresence('628111:5@s.whatsapp.net')
	await svc.sendPresenceUpdate('available')
	assert.equal(pres.length, 1)
	assert.equal(pres[0].id, '628111@s.whatsapp.net')
	assert.equal(pres[0].presences['628111@s.whatsapp.net'].lastKnownPresence, 'available')
	assert.equal(typeof pres[0].presences['628111@s.whatsapp.net'].lastSeen, 'number')
	await svc.sendPresenceUpdate('unavailable')
	assert.equal(pres[1].presences['628111@s.whatsapp.net'].lastKnownPresence, 'unavailable')
	// Control: the inbound shape the self-echo now mirrors.
	inject(node('presence', { from: '628222:7@s.whatsapp.net' }))
	assert.equal(pres.at(-1).id, '628222@s.whatsapp.net')
	assert.equal(pres.at(-1).presences['628222@s.whatsapp.net'].lastKnownPresence, 'available')
	svc.dispose()
})

// ---- HB-795 addendum 39: bus refcount ----------------------------------

test('HB-795 addendum 39: a shared bus registration survives until its last handle unsubscribes', () => {
	const bus = new TypedBus()
	let calls = 0
	const handler = () => {
		calls += 1
	}

	const h1 = bus.on('x', handler)
	const h2 = bus.on('x', handler)
	bus.emit('x', {})
	assert.equal(calls, 1)
	assert.equal(bus.listenerCount('x'), 1)
	h1()
	bus.emit('x', {})
	assert.equal(calls, 2)
	assert.equal(bus.listenerCount('x'), 1)
	// A repeated call on the spent handle changes nothing.
	h1()
	bus.emit('x', {})
	assert.equal(calls, 3)
	h2()
	bus.emit('x', {})
	assert.equal(calls, 3)
	assert.equal(bus.listenerCount('x'), 0)

	// HB-795 addendum 50 (batch 3.0.23): off() by handler removes
	// ONE shared instance (removeListener semantics), not the
	// whole registration; spent handles cannot delete a newer one.
	const h3 = bus.on('x', handler)
	const h4 = bus.on('x', handler)
	bus.off('x', handler)
	bus.emit('x', {})
	assert.equal(calls, 4)
	assert.equal(bus.listenerCount('x'), 1)
	const h5 = bus.on('x', handler)
	h3()
	h4()
	bus.emit('x', {})
	// off() spent one instance anonymously; h3+h4 spend the two
	// remaining refs (h4's and h5's), so the record is gone.
	assert.equal(calls, 4)
	assert.equal(bus.listenerCount('x'), 0)
	h5()

	// Control: distinct handlers stay independent.
	const busC = new TypedBus()
	let c1 = 0
	let c2 = 0
	const off1 = busC.on('x', () => {
		c1 += 1
	})
	busC.on('x', () => {
		c2 += 1
	})
	off1()
	busC.emit('x', {})
	assert.equal(c1, 0)
	assert.equal(c2, 1)
	assert.equal(busC.listenerCount('x'), 1)
})
