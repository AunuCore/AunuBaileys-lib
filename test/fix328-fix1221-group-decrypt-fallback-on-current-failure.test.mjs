// fix328-fix1221 — HB-1048 addendum 6: after a same-keyId
// fork resync demoted the genuine sender-key chain to the
// fallback slot, group decryption never tried that slot
// when the current (fork) slot failed — genuine traffic
// acked away while the chain that could open it sat
// retained. The decrypt path now tries the fallback on a
// healable verdict and promotes it on success. Trials
// fail without the fix; controls pin the clean receiver.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/client.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider } from '../dist/esm/signal/engine-provider.js'

console.log = () => {}
console.info = () => {}
console.warn = () => {}

const enc = new TextEncoder()
const dec = new TextDecoder()
const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363123456789012@g.us'
const SENDER_ID = '628222'
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))

const forkDistribution = (distBytes) => {
	const parsed = JSON.parse(dec.decode(distBytes))
	const forkChainKey = new Uint8Array(32)
	for (let i = 0; i < 32; i++) forkChainKey[i] = (i * 37 + 11) % 256
	parsed.chainKey = Buffer.from(forkChainKey).toString('base64')
	parsed.iteration += 100_002
	return enc.encode(JSON.stringify(parsed))
}

test('fix1221: genuine traffic decrypts through the fallback slot after a fork resync', async () => {
	const sender = new EngineSignalProvider()
	const receiver = new EngineSignalProvider()
	const dist0 = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER_ID, dist0.distributionMessage)
	const m0 = await sender.encryptForGroup(GROUP, enc.encode('asli-0'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER_ID, m0)), 'asli-0')

	await receiver.processGroupDistribution(GROUP, SENDER_ID, forkDistribution(dist0.distributionMessage))
	const m1 = await sender.encryptForGroup(GROUP, enc.encode('asli-1'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER_ID, m1)), 'asli-1')
	const m2 = await sender.encryptForGroup(GROUP, enc.encode('asli-2'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER_ID, m2)), 'asli-2')
})

test('fix1221 control: a clean receiver decrypts the same messages', async () => {
	const sender = new EngineSignalProvider()
	const clean = new EngineSignalProvider()
	const dist0 = await sender.createGroupSession(GROUP)
	await clean.processGroupDistribution(GROUP, SENDER_ID, dist0.distributionMessage)
	await sender.encryptForGroup(GROUP, enc.encode('asli-0'))
	const m1 = await sender.encryptForGroup(GROUP, enc.encode('asli-1'))
	assert.equal(dec.decode(await clean.decryptFromGroup(GROUP, SENDER_ID, m1)), 'asli-1')
})

class FakePort {
	constructor(signal, identity) {
		this.signal = signal
		this.identity = identity
		this.meJid = SELF
		this.sent = []
		this.handlers = new Map()
	}
	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) { set = new Set(); this.handlers.set(tag, set) }
		set.add(handler)
		return () => set.delete(handler)
	}
	state() { return 'registered' }
	creds() { return { me: { id: this.meJid } } }
	async query() { throw new Error('query is not used') }
	sendNode(node) { this.sent.push(node) }
	async inject(node) {
		const results = []
		for (const h of [...(this.handlers.get(node.tag) ?? [])]) results.push(await h(node))
		return results.some((r) => r === ACK_DECLINED) ? 'ACK_DECLINED' : 'ACKED'
	}
}

const makeService = (signal) => {
	const port = new FakePort(signal, new IdentityMap())
	const bus = new TypedBus()
	const events = { failures: [], escalations: [], upserts: [] }
	bus.on('messages.decrypt-failure', (e) => events.failures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	const service = new MessagesService(port, bus, { sleep: () => Promise.resolve(), store: new MemoryMessageStore() })
	service.start()
	return { port, events, service }
}
const groupNode = (id, body) => ({
	tag: 'message',
	attrs: { from: GROUP, participant: PEER, id, type: 'text', t: '1700000000' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: body }]
})

test('fix1221: the service commits genuine group traffic after a fork resync', async () => {
	const sender = new EngineSignalProvider()
	const receiver = new EngineSignalProvider()
	const dist0 = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER_ID, dist0.distributionMessage)
	await receiver.processGroupDistribution(GROUP, SENDER_ID, forkDistribution(dist0.distributionMessage))
	const s = makeService(receiver)
	try {
		for (let i = 1; i <= 3; i++) {
			const body = await sender.encryptForGroup(GROUP, buildOutgoing({ text: `grup-asli-${i}` }).protoBytes)
			await s.port.inject(groupNode(`F1221G${i}`, body))
			await settle()
		}
		assert.equal(s.events.upserts.length, 3)
		assert.equal(s.events.failures.length, 0)
		assert.equal(s.events.escalations.length, 0)
	} finally {
		s.service.dispose?.()
	}
})
