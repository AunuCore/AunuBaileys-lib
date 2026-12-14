// fix323-presence-focus4-arrayisarray-revoked.test.mjs — batch
// 3.0.23 item 70 (HB-1004 addendum 216): Array.isArray probes on
// the focus-4 host surfaces threw a raw TypeError on a revoked
// proxy. Every listed site now answers its structured refusal.
// Trials fail without the fix; controls pin the plain-array and
// healthy verdicts.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChatsService } from '../dist/esm/services/chats.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const GROUP = '120363000000000002@g.us'
const PEER = '628222@s.whatsapp.net'

const revokedObject = () => {
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	return proxy
}
const revokedArray = () => {
	const { proxy, revoke } = Proxy.revocable([], {})
	revoke()
	return proxy
}

const codeOf = (fn) => {
	try {
		fn()
	} catch (err) {
		return err.code
	}
	return undefined
}
const rejectsWithCode = async (promise) => {
	try {
		await promise
	} catch (err) {
		return err.code
	}
	return undefined
}

const makePort = () => ({
	onNode() {
		return () => {}
	},
	sendNode() {},
	async query() {
		return { tag: 'iq', attrs: { type: 'result' }, content: [] }
	},
	creds() {
		return { me: { id: '628111@s.whatsapp.net', name: 'Tester' } }
	}
})
const makeBus = () => ({
	emit() {},
	on() {
		return () => {}
	}
})

test('item 70: revoked constructor values take the structured refusal on all three services', () => {
	assert.equal(codeOf(() => new ChatsService(revokedObject())), 'service/invalid-request')
	assert.equal(codeOf(() => new ChatsService(makePort(), revokedObject())), 'service/invalid-request')
	assert.equal(codeOf(() => new ChatsService(makePort(), makeBus(), revokedObject())), 'service/invalid-request')
	assert.equal(codeOf(() => new GroupsService(revokedObject())), 'service/invalid-request')
	assert.equal(codeOf(() => new GroupsService(makePort(), revokedObject())), 'service/invalid-request')
	assert.equal(codeOf(() => new GroupsService(makePort(), makeBus(), revokedObject())), 'service/invalid-request')
	assert.equal(codeOf(() => new NotificationsService(revokedObject())), 'service/invalid-request')
	assert.equal(codeOf(() => new NotificationsService(makePort(), revokedObject())), 'service/invalid-request')
	assert.equal(codeOf(() => new NotificationsService(makePort(), makeBus(), revokedObject())), 'service/invalid-request')
})

test('item 70: revoked method values take the structured refusal', async () => {
	const chats = new ChatsService(makePort(), makeBus())
	assert.equal(await rejectsWithCode(chats.chatModify(PEER, revokedObject())), 'service/invalid-request')
	assert.equal(await rejectsWithCode(chats.chatModify(PEER, { star: revokedObject() })), 'service/invalid-request')
	assert.equal(codeOf(() => chats.buildDirectChatThemeContent(revokedObject())), 'service/invalid-request')
	const wallpaperCode = codeOf(() => chats.buildDirectChatThemeContent({ wallpaper: revokedObject() }))
	assert.equal(typeof wallpaperCode, 'string', 'a revoked wallpaper refuses with a coded verdict, never a raw TypeError')

	const groups = new GroupsService(makePort(), makeBus())
	assert.equal(await rejectsWithCode(groups.getGroupMetadata(GROUP, revokedObject())), 'service/invalid-request')
	assert.equal(await rejectsWithCode(groups.createGroup('Subject', revokedArray())), 'service/invalid-request')
	assert.equal(await rejectsWithCode(groups.participantsUpdate(GROUP, revokedArray(), 'add')), 'service/invalid-request')
	assert.equal(await rejectsWithCode(groups.settingUpdate(GROUP, revokedObject())), 'service/invalid-request')
	groups.dispose()
})

test('item 70 control: plain arrays and healthy values keep their verdicts', () => {
	assert.equal(codeOf(() => new ChatsService([])), 'service/invalid-request')
	assert.equal(codeOf(() => new GroupsService(makePort(), makeBus(), [])), 'service/invalid-request')
	assert.equal(codeOf(() => new NotificationsService(makePort(), makeBus(), [])), 'service/invalid-request')
	const groups = new GroupsService(makePort(), makeBus(), { metadataCacheSize: 8 })
	groups.dispose()
})
