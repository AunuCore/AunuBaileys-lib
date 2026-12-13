// fix321-notifications-picture-order.test.mjs — 3.0.21 regression
// test (item 10, HB-672 addendum 7): parsePicture collapsed its
// set/delete children into booleans, so a stanza stating
// [set id=pic1, delete] reported 'changed' with pictureId pic1 —
// the host kept a picture the stanza itself declared deleted. The
// last statement in the stanza wins. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const notifyPicture = async (children) => {
	const bus = new TypedBus()
	const events = []
	bus.on('contacts.update', (payload) => events.push({ name: 'contacts.update', payload }))
	bus.on('groups.update', (payload) => events.push({ name: 'groups.update', payload }))
	let handler
	const port = {
		onNode: (tag, fn) => {
			handler = fn
			return () => {}
		},
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: {} })
	}
	const service = new NotificationsService(port, bus)
	service.start()
	handler({ tag: 'notification', attrs: { from: '111@g.us', id: '1', type: 'picture' }, content: children })
	await tick()
	service.dispose()
	return events
}

const set = (id) => ({ tag: 'set', attrs: id === undefined ? {} : { id } })
const del = () => ({ tag: 'delete', attrs: {} })

test('HB-672 add. 7: set then delete reports removed and no pictureId', async () => {
	const events = await notifyPicture([set('pic1'), del()])
	assert.deepEqual(events, [
		{ name: 'contacts.update', payload: { contacts: [{ id: '111@g.us', imgUrl: 'removed' }] } }
	])
})

test('HB-672 add. 7: delete then set reports changed with the new pictureId', async () => {
	const events = await notifyPicture([del(), set('pic2')])
	assert.deepEqual(events, [
		{ name: 'contacts.update', payload: { contacts: [{ id: '111@g.us', imgUrl: 'changed' }] } },
		{ name: 'groups.update', payload: { groups: [{ id: '111@g.us', pictureId: 'pic2' }] } }
	])
})

test('HB-672 add. 7 controls: set alone and delete alone keep their verdicts', async () => {
	const setOnly = await notifyPicture([set('pic3')])
	assert.deepEqual(setOnly, [
		{ name: 'contacts.update', payload: { contacts: [{ id: '111@g.us', imgUrl: 'changed' }] } },
		{ name: 'groups.update', payload: { groups: [{ id: '111@g.us', pictureId: 'pic3' }] } }
	])
	const deleteOnly = await notifyPicture([del()])
	assert.deepEqual(deleteOnly, [
		{ name: 'contacts.update', payload: { contacts: [{ id: '111@g.us', imgUrl: 'removed' }] } }
	])
})

test('HB-672 add. 7: a set without id after a delete does not resurrect the deleted pictureId', async () => {
	const events = await notifyPicture([set('pic1'), del(), set()])
	assert.deepEqual(events, [
		{ name: 'contacts.update', payload: { contacts: [{ id: '111@g.us', imgUrl: 'changed' }] } }
	])
})
