// fix1927 (HB-676 addendum 195): NotificationsService
// discarded the unsubscribe ack, so a false/null release
// dropped the entry and a restart stacked a second handler
// at the port. The entry is now retained like a throw and
// restart refuses until it releases. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NotificationsService } from '../dist/esm/services/notifications.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const makeService = (ackRef) => {
	const handlers = new Set()
	const port = {
		onNode: (_tag, handler) => {
			handlers.add(handler)
			return () => {
				const ack = ackRef.current
				if (ack === undefined) handlers.delete(handler)
				return ack
			}
		}
	}
	return { service: new NotificationsService(port), handlers }
}

for (const ack of [false, null]) {
	test(`fix1927: an unsubscribe ack of ${String(ack)} retains the entry, restart refuses`, () => {
		const ackRef = { current: ack }
		const { service, handlers } = makeService(ackRef)
		service.start()
		service.dispose()
		assert.throws(() => service.start(), (err) => err.code === 'service/invalid-request')
		assert.equal(handlers.size, 1, 'no second handler stacked')
		ackRef.current = undefined
		service.start()
		assert.equal(handlers.size, 1, 'the retained entry released and one fresh handler stands')
		service.dispose()
		assert.equal(handlers.size, 0)
	})
}

test('fix1927: an async false ack retains the entry after settlement', async () => {
	const ackRef = { current: Promise.resolve(false) }
	const { service, handlers } = makeService(ackRef)
	service.start()
	service.dispose()
	await tick()
	assert.throws(() => service.start(), (err) => err.code === 'service/invalid-request')
	assert.equal(handlers.size, 1)
	await tick()
	ackRef.current = undefined
	service.start()
	service.dispose()
})

test('fix1927 control: a void ack releases and restart is clean', () => {
	const ackRef = { current: undefined }
	const { service, handlers } = makeService(ackRef)
	service.start()
	service.dispose()
	assert.equal(handlers.size, 0)
	service.start()
	assert.equal(handlers.size, 1)
	service.dispose()
})
