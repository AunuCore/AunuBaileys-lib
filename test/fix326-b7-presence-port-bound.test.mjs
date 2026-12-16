// fix326-b7-presence-port-bound — batch 3.0.26 item 4
// (HB-1043 addendum 29): the presence port send was
// awaited without a bound and dispose did not settle
// it. A host sendNode that never settles now meets the
// send bound (may-still-deliver timeout) or the
// disposed verdict at dispose. Trials fail without the
// fix (the send hangs); controls pin healthy sends.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { PRESENCE_SEND_TIMEOUT_MS, PresenceService } from '../dist/esm/services/presence.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

class FakePort {
	constructor(sendNode) {
		this.sent = []
		this.handlers = new Map()
		this.sendNodeImpl = sendNode
	}

	sendNode(node) {
		this.sent.push(node)
		return this.sendNodeImpl?.(node)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net', name: 'Tester' } }
	}
}

const settleWithin = async (promise, ms) =>
	Promise.race([promise.then(() => 'resolved', (err) => err), new Promise((resolve) => setTimeout(() => resolve('pending'), ms))])

test('item 4: dispose settles a presence send parked on a never-settling port', async () => {
	const port = new FakePort(() => new Promise(() => {}))
	const presence = new PresenceService(port, new TypedBus())
	const pending = presence.sendPresenceUpdate('available')
	assert.equal(await settleWithin(pending, 50), 'pending', 'trial setup: the send is parked on the port')
	presence.dispose()
	const outcome = await settleWithin(pending, 500)
	assert.ok(outcome instanceof KernelError && outcome.code === 'service/disposed', `dispose settles the parked send, got ${outcome}`)
})

test('item 4: the port send bound expires with a may-still-deliver timeout', async () => {
	const port = new FakePort(() => new Promise(() => {}))
	const presence = new PresenceService(port, new TypedBus())
	const pending = presence.presenceSubscribe('628222@s.whatsapp.net')
	const outcome = await settleWithin(pending, PRESENCE_SEND_TIMEOUT_MS + 5000)
	assert.ok(outcome instanceof KernelError && outcome.code === 'service/send-timeout', `bound verdict, got ${outcome}`)
	assert.equal(outcome.context?.mayStillDeliver, true)
	presence.dispose()
})

test('item 4: control — a settling port sends normally', async () => {
	const port = new FakePort(() => undefined)
	const presence = new PresenceService(port, new TypedBus())
	await presence.sendPresenceUpdate('available')
	assert.equal(port.sent.length, 1)
	assert.equal(port.sent[0].tag, 'presence')
	presence.dispose()
})
