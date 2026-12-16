// fix323-presence-notification-participant-dedupe.test.mjs —
// batch 3.0.23 item 26 (HB-795 addendum 48): the notification
// participant dedupe keyed on the single participantIdOf form,
// so one person named by LID (with phone number alongside) and
// again by phone number emitted twice. Dedupe is now cross-form,
// like the roster. Trials fail without the fix; controls pin
// distinct people and the ghost-pairing guard.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NotificationsService } from '../dist/esm/services/notifications.js'

const GROUP = '120363000000000002@g.us'

const makeHarness = () => {
	const handlers = new Map()
	const events = []
	const port = {
		onNode(tag, fn) {
			handlers.set(tag, fn)
			return () => handlers.delete(tag)
		}
	}
	const bus = {
		emit(name, payload) {
			events.push([name, payload])
		}
	}
	const service = new NotificationsService(port, bus)
	service.start()
	const dispatch = async (action, entries) => {
		handlers.get('notification')({
			tag: 'notification',
			attrs: { from: GROUP, id: 'n1', type: 'w:gp2' },
			content: [{ tag: action, attrs: {}, content: entries.map((attrs) => ({ tag: 'participant', attrs })) }]
		})
		await new Promise((resolve) => setTimeout(resolve, 10))
	}
	const participants = () => events.filter(([name]) => name === 'group-participants.update').map(([, payload]) => payload.participants)
	return { service, dispatch, participants }
}

test('item 26: one person named by LID+phone and again by phone emits once', async () => {
	const { service, dispatch, participants } = makeHarness()
	await dispatch('add', [{ jid: '628555@lid', phone_number: '628111' }, { jid: '628111@s.whatsapp.net' }])
	assert.deepEqual(participants(), [['628555@lid']])
	service.dispose()
})

test('item 26: the modify branch dedupes cross-form too, including a lid-only restatement', async () => {
	const { service, dispatch, participants } = makeHarness()
	await dispatch('modify', [
		{ jid: '628222@s.whatsapp.net', lid: '628777@lid' },
		{ lid: '628777@lid' },
		{ jid: '628333@s.whatsapp.net' }
	])
	assert.deepEqual(participants(), [['628222@s.whatsapp.net', '628333@s.whatsapp.net']])
	service.dispose()
})

test('item 26 control: distinct people all emit, and a same-domain mismatched phone field locks onto nobody', async () => {
	const { service, dispatch, participants } = makeHarness()
	await dispatch('add', [{ jid: '628111@s.whatsapp.net', phone_number: '628999' }, { jid: '628999@s.whatsapp.net' }])
	assert.deepEqual(participants(), [['628111@s.whatsapp.net', '628999@s.whatsapp.net']], 'the mismatched phone field names someone else, so both people stand')
	service.dispose()
})
