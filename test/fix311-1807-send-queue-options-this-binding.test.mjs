// fix311-1807 — HB-775 addendum 9: SendQueue snapshotted its
// canonicalizeChatId/now/sleep callbacks without binding, so
// method-style options ran with the queue as `this` and their
// state accumulated where the host could never read it. The
// callbacks now bind to the options object. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createSendQueue } from '../dist/esm/services/send-queue.js'

const PEER = '628222@s.whatsapp.net'

test('fix1807: method-style queue callbacks run with the options object as this', async () => {
	const options = {
		perChatDelayMs: 1000,
		canonicalizeChatId(chatId) {
			this.canon = (this.canon ?? 0) + 1
			return chatId
		},
		now() {
			this.nows = (this.nows ?? 0) + 1
			return this.t ?? 0
		},
		async sleep(ms) {
			this.sleeps = (this.sleeps ?? 0) + 1
			this.t = (this.t ?? 0) + ms
		}
	}
	const queue = createSendQueue(async () => 'ok', options)
	try {
		assert.equal(await queue.send(PEER, { text: 'one' }), 'ok')
		assert.equal(await queue.send(PEER, { text: 'two' }), 'ok')
		assert.ok(options.canon >= 1, `the canonicalizer state landed on options, saw ${options.canon}`)
		assert.ok(options.nows >= 1, `the clock state landed on options, saw ${options.nows}`)
		assert.ok(options.sleeps >= 1, `the pacing sleep state landed on options, saw ${options.sleeps}`)
	} finally {
		queue.dispose()
	}
})
