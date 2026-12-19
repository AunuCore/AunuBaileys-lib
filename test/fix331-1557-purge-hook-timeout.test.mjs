// fix331-1557 — HB-795 addendum 114: the purgeChatSecrets
// hook await carried no bound, so a host hook that never
// settles hung clearChat forever after its patch landed.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChatsService } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const port = { query: async () => node('iq', { type: 'result' }, []) }
const patcher = { applyPatch: async () => {} }

const hasCode = (code) => (err) => err && err.code === code

test('fix1557: a hanging purge hook refuses structured within its bound', async () => {
	const chats = new ChatsService(port, undefined, patcher, {
		purgeChatSecrets: () => new Promise(() => {})
	})
	await assert.rejects(chats.clearChat('628111@s.whatsapp.net'), hasCode('service/store-failed'))
})

test('fix1557 control: a settling purge hook clears normally', async () => {
	let purged = 0
	const chats = new ChatsService(port, undefined, patcher, {
		purgeChatSecrets: async () => {
			purged += 1
		}
	})
	await chats.clearChat('628111@s.whatsapp.net')
	assert.equal(purged, 1)
})
