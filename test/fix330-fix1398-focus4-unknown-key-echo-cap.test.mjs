// fix1398 (HB-982 addendum 179): unknown-key and
// rejected-value refusals on the focus-4 surfaces (groups,
// chats, notifications, communities, contacts, newsletter
// batch, presence) echoed the refused key or value whole.
// The echoes are now capped at 512 well-formed code units.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { ChatsService, TcTokenManager } from '../dist/esm/services/chats.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const LONG = 'k'.repeat(100_000)
const GROUP = '120363000000000111@g.us'
const CHANNEL = '120363999999999999@newsletter'

const capture = (fn) => {
	try {
		fn()
	} catch (err) {
		return err
	}
	throw new Error('expected a throw')
}
const captureAsync = async (fn) => {
	try {
		await fn()
	} catch (err) {
		return err
	}
	throw new Error('expected a throw')
}

const assertCapped = (err, label) => {
	assert.ok(err.message.length <= 800, `${label}: message capped (got ${err.message.length})`)
	assert.ok(!err.message.includes(LONG), `${label}: the whole value does not ride into the message`)
	const ctxKey = err.context?.key
	if (ctxKey !== undefined) {
		assert.ok(ctxKey.length <= 512, `${label}: context key capped at 512 (got ${ctxKey.length})`)
	}
	for (const [name, value] of Object.entries(err.context ?? {})) {
		if (typeof value === 'string') {
			assert.ok(value.length <= 512, `${label}: context ${name} capped at 512 (got ${value.length})`)
		}
	}
}

const makePort = () => ({
	sendNode() {},
	onNode: () => () => {},
	async query() {
		return { tag: 'iq', attrs: { type: 'result' }, content: [] }
	},
	state: () => 'open',
	creds: () => ({ me: { id: '628111@s.whatsapp.net', name: 'Tester' }, registrationId: 42 })
})

test('fix1398: GroupsService refusals cap key and value echoes', async () => {
	assertCapped(capture(() => new GroupsService(makePort(), new TypedBus(), { [LONG]: 1 })), 'groups options')
	assertCapped(capture(() => new GroupsService(makePort(), new TypedBus(), { metadataCacheSize: LONG })), 'groups size value')
	const groups = new GroupsService(makePort(), new TypedBus())
	groups.start()
	try {
		assertCapped(await captureAsync(() => groups.settingUpdate(GROUP, { [LONG]: true })), 'group settingUpdate')
	} finally {
		groups.dispose()
	}
})

test('fix1398: ChatsService refusals cap key echoes', async () => {
	const port = makePort()
	const chats = new ChatsService(port, new TypedBus(), new AppStatePatcher(port, { keys: () => ({ keyId: new Uint8Array([1, 2, 3]), indexKey: new Uint8Array(32).fill(1), valueEncryptionKey: new Uint8Array(32).fill(2), valueMacKey: new Uint8Array(32).fill(3), snapshotMacKey: new Uint8Array(32).fill(4), patchMacKey: new Uint8Array(32).fill(5) }) }))
	chats.start()
	try {
		assertCapped(await captureAsync(() => chats.chatModify('628222@s.whatsapp.net', { [LONG]: true })), 'chatModify key')
		assertCapped(
			await captureAsync(() => chats.chatModify('628222@s.whatsapp.net', { star: { messageId: 'M1', starred: true, [LONG]: 1 } })),
			'chatModify star key'
		)
	} finally {
		chats.dispose()
	}
	assertCapped(capture(() => new TcTokenManager({ [LONG]: 1 })), 'tc-token deps key')
})

test('fix1398: NotificationsService options refusal caps the key echo', () => {
	assertCapped(capture(() => new NotificationsService(makePort(), new TypedBus(), { [LONG]: 1 })), 'notifications options')
})

test('fix1398: CommunitiesService invite-key refusal caps the key echo', async () => {
	const communities = new CommunitiesService(makePort(), new TypedBus())
	communities.start()
	try {
		const err = await captureAsync(() =>
			communities.communityAcceptInviteV4(
				{ chat: '628111@s.whatsapp.net' },
				{ groupJid: GROUP, inviteCode: 'code', inviteExpiration: 1_800_000_000, [LONG]: 1 }
			)
		)
		assertCapped(err, 'community invite key')
	} finally {
		communities.dispose()
	}
})

test('fix1398: ContactsService contact-key refusal caps the key echo', async () => {
	const contacts = new ContactsService(makePort(), new TypedBus(), { applyPatch: async () => {} })
	contacts.start()
	try {
		assertCapped(await captureAsync(() => contacts.addOrEditContact('628222@s.whatsapp.net', { fullName: 'X', [LONG]: 1 })), 'contact key')
	} finally {
		contacts.dispose()
	}
})

test('fix1398: newsletter batch refusals cap action and option echoes', async () => {
	const newsletter = new NewsletterService(makePort())
	newsletter.start()
	try {
		assertCapped(await captureAsync(() => newsletter.newsletterBatchAction(LONG, [CHANNEL])), 'batch action')
		assertCapped(await captureAsync(() => newsletter.newsletterBatchAction('follow', [CHANNEL], { [LONG]: 1 })), 'batch option')
	} finally {
		newsletter.dispose()
	}
})

test('fix1398: PresenceService type refusal caps the value echo', async () => {
	const presence = new PresenceService(makePort(), new TypedBus())
	presence.start()
	try {
		assertCapped(await captureAsync(() => presence.sendPresenceUpdate(LONG, '628222@s.whatsapp.net')), 'presence type')
	} finally {
		presence.dispose()
	}
})

test('fix1398 control: a short unknown key still echoes verbatim', () => {
	const err = capture(() => new GroupsService(makePort(), new TypedBus(), { metadataCacheSise: 5 }))
	assert.ok(err.message.includes('metadataCacheSise'))
	assert.equal(err.context?.key, 'metadataCacheSise')
})
