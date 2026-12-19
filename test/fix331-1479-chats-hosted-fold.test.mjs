// fix331-1479 — HB-795 addendum 102: canonicalChatId
// kept the hosted server verbatim, so one chat indexed
// twice in app-state (a hosted mute survived a plain
// unmute), the star participant split into two indexes,
// favorites REMOVE in plain form missed the hosted
// member, and the purge hook received the hosted id.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { ChatsService } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const testKeys = () => {
	const seed = (label) => new Uint8Array(createHash('sha256').update(label).digest())
	return {
		keyId: new Uint8Array(Buffer.from('a2V5LWlk', 'base64')),
		indexKey: seed('index'),
		valueEncryptionKey: seed('enc'),
		valueMacKey: seed('vmac'),
		snapshotMacKey: seed('smac'),
		patchMacKey: seed('pmac')
	}
}

class FakePort {
	constructor() {
		this.sent = []
		this.me = { id: '628999@s.whatsapp.net', name: 'Tester' }
	}
	sendNode(n) {
		this.sent.push(n)
	}
	async query() {
		return node('iq', { type: 'result' }, [])
	}
	onNode() {
		return () => {}
	}
	state() {
		return 'registered'
	}
	creds() {
		return { me: this.me, registrationId: 42 }
	}
	get signal() {
		return undefined
	}
	get identity() {
		return undefined
	}
}

test('fix1479: a hosted mute and a plain unmute share one app-state index entry', async () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const emitted = []
	bus.on('chats.update', (payload) => emitted.push(...payload.chats.map((chat) => chat.id)))
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const chats = new ChatsService(port, bus, patcher)
	await chats.muteChat('628111@hosted', 2000000000)
	await chats.muteChat('628111@s.whatsapp.net', null)
	assert.equal(patcher.collectionState('regular_high').indexValueMap.size, 1, 'one index entry for one chat')
	assert.deepEqual(emitted, ['628111@s.whatsapp.net', '628111@s.whatsapp.net'], 'both emits name the folded id')
})

test('fix1479: favorites, star and purge all name the folded form', async () => {
	const specs = []
	const fakePatcher = {
		applyPatch: async (spec) => {
			specs.push(spec)
		}
	}
	const purged = []
	const chats = new ChatsService(new FakePort(), undefined, fakePatcher, {
		purgeChatSecrets: async (chatId) => {
			purged.push(chatId)
		}
	})
	await chats.addToFavorites(['628222@hosted'])
	await chats.removeFromFavorites(['628222@s.whatsapp.net'])
	const favBytes = specs.map((spec) => Buffer.from(spec.actionInner).toString('latin1'))
	assert.ok(!favBytes[0].includes('628222@hosted'), 'the SET member is folded')
	assert.ok(favBytes[0].includes('628222@s.whatsapp.net'), 'the SET member names the plain form the REMOVE deletes')

	await chats.starMessage('120363000000000002@g.us', 'MSG1', true, false, '628111@hosted')
	await chats.starMessage('120363000000000002@g.us', 'MSG1', false, false, '628111@s.whatsapp.net')
	const starIndexes = specs.filter((spec) => spec.index[0] === 'star').map((spec) => spec.index.join('/'))
	assert.equal(starIndexes.length, 2)
	assert.equal(starIndexes[0], starIndexes[1], 'hosted and plain participants build one star index')

	await chats.deleteChat('628333@hosted')
	assert.deepEqual(purged, ['628333@s.whatsapp.net'], 'the purge hook receives the folded id')
})

test('fix1479 control: device spellings already folded to one entry', async () => {
	const port = new FakePort()
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const chats = new ChatsService(port, undefined, patcher)
	await chats.muteChat('628111:5@s.whatsapp.net', 2000000000)
	await chats.muteChat('628111@s.whatsapp.net', null)
	assert.equal(patcher.collectionState('regular_high').indexValueMap.size, 1)
})
