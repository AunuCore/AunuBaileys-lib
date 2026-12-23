// fix311-1790 — HB-775 addendum 2: options callbacks were
// snapshotted without binding, so a host method using
// `this` received undefined, threw, and was swallowed.
// Callbacks now bind to the options object at construction.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}

test('fix1790: a method callback receives the options object as this', async () => {
	let handler
	const port = {
		sendNode() {},
		async query() { throw new Error('no responder') },
		onNode(tag, fn) {
			handler = fn
			return () => {}
		},
		state() { return 'registered' },
		creds() { return { me: { id: '628111@s.whatsapp.net' } } }
	}
	let seenThis
	let seenName
	const options = {
		onAppStateDirty(name) {
			seenThis = this
			seenName = name
		}
	}
	const service = new NotificationsService(port, new TypedBus(), options)
	service.start()
	handler(node('notification', { from: 's.whatsapp.net', id: 'N1', t: '1700000000', type: 'server_sync' }, [
		node('collection', { name: 'regular_low' })
	]))
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(seenThis, options, 'the method ran with the options object as receiver')
	assert.equal(seenName, 'regular_low')
	service.dispose()
})
