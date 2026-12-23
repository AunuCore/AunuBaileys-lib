// fix311-1761 — HB-729 addendum 56: a typo'd ChatsService hook
// key constructed cleanly and the secret purge silently never
// ran. Unknown hook keys refuse at construction, like the
// sibling closed-key surfaces. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ChatsService } from '../dist/esm/services/chats.js'

const port = {
	query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
	sendNode: () => {},
	onNode: () => () => {},
	creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
}
const invalid = (err) => err instanceof KernelError && err.code === 'service/invalid-request'

test('fix1761: a typo hook key refuses at construction', () => {
	assert.throws(() => new ChatsService(port, undefined, undefined, { purgeChatSecret: async () => {} }), invalid)
	assert.throws(
		() => new ChatsService(port, undefined, undefined, { purgeChatSecrets: async () => {}, extra: 1 }),
		invalid
	)
})

test('fix1761 control: the correct hook constructs', () => {
	const chats = new ChatsService(port, undefined, undefined, { purgeChatSecrets: async () => {} })
	chats.dispose()
	const bare = new ChatsService(port)
	bare.dispose()
})
