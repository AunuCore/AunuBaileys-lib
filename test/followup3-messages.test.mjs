// Follow-up 3 regression tests for the messages service: the
// per-sender receive queue (HB-540). Same rig as test/messages.test.mjs
// and the run-1449 probe — real EngineSignalProvider instances, A
// sends, B receives over a scriptable fake SessionPort. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const A_ID = '628111'
const B_ID = '628222'
const instantSleep = async () => {}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => set.delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	receipts() {
		return this.sent.filter((node) => node.tag === 'receipt')
	}

	messages() {
		return this.sent.filter((node) => node.tag === 'message')
	}
}

const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const pairedProviders = async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 100))
	return { a, b }
}

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i++) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('HB-540: back-to-back distribution + group ciphertext upserts the group message, 10/10 trials', async () => {
	for (let i = 0; i < 10; i++) {
		const groupId = `12036309${i}@g.us`
		const { a, b } = await pairedProviders()
		const portA = new FakePort(a, A_JID)
		const serviceA = new MessagesService(portA, new TypedBus(), { sleep: instantSleep })
		serviceA.start()
		const sent = await serviceA.send(groupId, { text: `grup race-${i}` }, { groupMembers: [B_JID] })
		assert.ok(sent.id)
		const toB = portA.messages().filter((node) => node.attrs.to === B_JID)
		const toGroup = portA.messages().filter((node) => node.attrs.to === groupId)
		assert.equal(toB.length, 1, 'one distribution stanza expected')
		assert.equal(toGroup.length, 1, 'one group stanza expected')

		const portB = new FakePort(b, B_JID)
		const busB = new TypedBus()
		const upsertsB = []
		const failuresB = []
		busB.on('messages.upsert', ({ message }) => upsertsB.push(message))
		busB.on('messages.decrypt-failure', (event) => failuresB.push(event))
		const serviceB = new MessagesService(portB, busB, { sleep: instantSleep })
		serviceB.start()

		const stampFrom = (node) => {
			const attrs = { ...node.attrs }
			if (node.attrs.to === groupId) {
				attrs.from = groupId
				attrs.participant = A_JID
			} else {
				attrs.from = A_JID
			}

			return { ...node, attrs }
		}

		// Back-to-back: no wait between the distribution and the group
		// stanza — the exact interleaving that lost the group message.
		portB.inject(stampFrom(toB[0]))
		portB.inject(stampFrom(toGroup[0]))
		await waitFor(() => upsertsB.length === 2, `trial ${i}: distribution + group upserts`)
		assert.equal(
			failuresB.filter((failure) => failure.code === 'signal/no-sender-key').length,
			0,
			`trial ${i}: no no-sender-key failure expected`
		)
		const groupUpsert = upsertsB.find((message) => message.chatId === groupId)
		assert.ok(groupUpsert, `trial ${i}: the group message itself upserted`)
		assert.equal(groupUpsert.content.text, `grup race-${i}`)
		serviceA.dispose()
		serviceB.dispose()
	}
})

test('HB-540: stanzas queued at dispose time are dropped, never processed afterwards', async () => {
	const { a, b } = await pairedProviders()
	const portA = new FakePort(a, A_JID)
	const serviceA = new MessagesService(portA, new TypedBus(), { sleep: instantSleep })
	serviceA.start()
	const groupId = '1203630999@g.us'
	await serviceA.send(groupId, { text: 'grup dispose' }, { groupMembers: [B_JID] })
	const toB = portA.messages().filter((node) => node.attrs.to === B_JID)

	const portB = new FakePort(b, B_JID)
	const busB = new TypedBus()
	const eventsB = []
	busB.on('messages.upsert', ({ message }) => eventsB.push(message))
	busB.on('messages.decrypt-failure', (event) => eventsB.push(event))
	const serviceB = new MessagesService(portB, busB, { sleep: instantSleep })
	serviceB.start()

	const stanza = { ...toB[0], attrs: { ...toB[0].attrs, from: A_JID } }
	portB.inject(stanza)
	// Dispose synchronously, before the queued task can run: the stanza
	// must be dropped silently — no upsert, no failure event, no receipt.
	serviceB.dispose()
	await sleep(50)
	assert.equal(eventsB.length, 0)
	assert.equal(portB.receipts().length, 0)
	serviceA.dispose()
})
