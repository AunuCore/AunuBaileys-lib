// fix1504 (HB-657 addendum 12): the devices-update callback named
// the user verbatim, so a host keying its device cache on the
// callback's `user` split one user's roster across the hosted and
// plain spellings depending on which form the stanza arrived in.
// The callback user is now the identity-folded user; the device list
// keeps the spelling the stanza stated (addendum 11).
import assert from 'node:assert/strict'
import test from 'node:test'
import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const flush = async (rounds = 8) => {
	for (let i = 0; i < rounds; i += 1) {
		await new Promise((r) => setImmediate(r))
	}
}
class FakePort {
	constructor() {
		this.sent = []
		this.handlers = new Map()
		this.me = { id: '628999@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(n) {
		this.sent.push(n)
	}

	async query() {
		return node('iq', { type: 'result' }, [])
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	emitNode(tag, incoming) {
		for (const h of [...(this.handlers.get(tag) ?? [])]) {
			h(incoming)
		}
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

test('hosted and plain device stanzas report the same callback user', async () => {
	const port = new FakePort()
	const calls = []
	const service = new NotificationsService(port, new TypedBus(), {
		onDevicesUpdate: (u) => calls.push(`${u.user}:${u.action}:${u.devices.join(',')}`)
	})
	service.start()
	port.emitNode('notification', node('notification', { from: '628111@hosted', id: 'N1', t: '1700000000', type: 'devices' }, [
		node('add', {}, [node('device', { jid: '628111:5@hosted' })])
	]))
	port.emitNode('notification', node('notification', { from: '628111@s.whatsapp.net', id: 'N2', t: '1700000000', type: 'devices' }, [
		node('add', {}, [node('device', { jid: '628111:5@s.whatsapp.net' })])
	]))
	await flush()
	assert.deepEqual(calls, [
		'628111@s.whatsapp.net:add:628111:5@hosted',
		'628111@s.whatsapp.net:add:628111:5@s.whatsapp.net'
	])
	service.dispose()
})
