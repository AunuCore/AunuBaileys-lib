// fix323-presence-epoch-ceiling-alignment.test.mjs — batch
// 3.0.23 item 96 (HB-974 addendum 44): the disappearing-mode t
// and the newsletter creationTime surfaced stamps past the
// tree's 2100-01-01 epoch ceiling verbatim. Both now take the
// shared ceiling. Trials fail without the fix; controls pin the
// ceiling value itself.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseNewsletterMetadata } from '../dist/esm/services/newsletter.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const CEILING = 4_102_444_800
const hasCode = (code) => (err) => err && err.code === code

const disappearingCallsFor = async (t) => {
	const handlers = new Map()
	const calls = []
	const port = {
		onNode(tag, fn) {
			handlers.set(tag, fn)
			return () => handlers.delete(tag)
		}
	}
	const service = new NotificationsService(port, { emit() {} }, {
		onDisappearingMode: (duration, stamp) => calls.push([duration, stamp])
	})
	service.start()
	handlers.get('notification')({
		tag: 'notification',
		attrs: { from: '@s.whatsapp.net', id: 'n1', type: 'account_sync' },
		content: [{ tag: 'disappearing_mode', attrs: { duration: '60', t: String(t) } }]
	})
	await new Promise((resolve) => setTimeout(resolve, 10))
	service.dispose()
	return calls
}

test('item 96: a disappearing-mode t past the ceiling announces nothing', async () => {
	assert.deepEqual(await disappearingCallsFor(CEILING + 1), [])
	assert.deepEqual(await disappearingCallsFor(Number.MAX_SAFE_INTEGER), [])
})

test('item 96 control: a t at the ceiling still announces', async () => {
	assert.deepEqual(await disappearingCallsFor(CEILING), [[60, CEILING]])
	assert.deepEqual(await disappearingCallsFor(1_700_000_000), [[60, 1_700_000_000]])
})

test('item 96: a newsletter creationTime past the ceiling refuses the payload', () => {
	const base = { id: '120363000000000001@newsletter', name: 'Channel' }
	assert.throws(() => parseNewsletterMetadata({ ...base, creation_time: CEILING + 1 }), hasCode('service/invalid-response'))
	assert.throws(() => parseNewsletterMetadata({ ...base, creation_time: String(Number.MAX_SAFE_INTEGER) }), hasCode('service/invalid-response'))
})

test('item 96 control: a creationTime at the ceiling surfaces', () => {
	const metadata = parseNewsletterMetadata({ id: '120363000000000001@newsletter', name: 'Channel', creation_time: CEILING })
	assert.equal(metadata.creationTime, CEILING)
})
