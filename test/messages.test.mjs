// MessagesService tests over a scriptable fake SessionPort and real
// EngineSignalProvider instances (A sends, B receives). They prove the
// locked receive order, dedup, decrypt-failure behaviour, session
// bootstrap, retry/dead-letter classification, and the poll flow.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, TransportError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { PollManager, sha256HexOf } from '../dist/esm/services/poll.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const A_ID = '628111'
const B_ID = '628222'
const GROUP = '120363001@g.us'
const instantSleep = async () => {}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.failNextSends = 0
		this.meJid = meJid
	}

	sendNode(node) {
		if (this.failNextSends > 0) {
			this.failNextSends -= 1
			throw new TransportError('fake-down', 'scripted transport failure')
		}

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

/** Encrypt a proto with provider A for peer B and wrap it as an incoming stanza for B's port. */
const incomingNodeFor = async (providerA, protoBytes, id) => {
	const encrypted = await providerA.encryptForPeer(B_ID, protoBytes)
	return {
		tag: 'message',
		attrs: { from: A_JID, id },
		content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
	}
}

/**
 * Stamp a stanza A sent with the routing attributes the server would add
 * on delivery: `from` the sender (or the group, with `participant` the
 * sender, for group stanzas). Sent stanzas carry no `from` of their own.
 */
const stampFrom = (node) => {
	const attrs = { ...node.attrs }
	if (node.attrs.to === GROUP) {
		attrs.from = GROUP
		attrs.participant = A_JID
	} else {
		attrs.from = A_JID
	}

	return { ...node, attrs }
}

test('(a) receive order is decrypt -> commit -> receipt: the receipt leaves only after the store holds the message', async () => {
	const { a, b } = await pairedProviders()
	const order = []
	const store = new MemoryMessageStore()
	const baseUpsert = store.upsert.bind(store)
	store.upsert = (chatId, message) => {
		order.push('commit')
		baseUpsert(chatId, message)
	}
	const portB = new FakePort(b, B_JID)
	const baseSend = portB.sendNode.bind(portB)
	portB.sendNode = (node) => {
		if (node.tag === 'receipt') {
			// The store must already hold the message at receipt time.
			assert.ok(store.get(A_JID, 'IN-1'), 'receipt attempted before commit')
			order.push('receipt')
		}

		baseSend(node)
	}
	const bus = new TypedBus()
	const upserts = []
	bus.on('messages.upsert', ({ message }) => upserts.push(message))
	const service = new MessagesService(portB, bus, { store, sleep: instantSleep })
	service.start()

	const built = buildOutgoing({ text: 'Halo B' })
	portB.inject(await incomingNodeFor(a, built.protoBytes, 'IN-1'))
	await waitFor(() => upserts.length === 1 && order.length === 3, 'upsert event and marker clear')
	// Batch 3.0.25 amendment (HB-698 add. 47): the commit
	// carries the durable announcePending marker; after the
	// announce the marker clears in a second commit. The
	// receipt still leaves only after the first commit.
	assert.deepEqual(order, ['commit', 'receipt', 'commit'])
	assert.equal(upserts[0].content.text, 'Halo B')
	assert.equal(portB.receipts().length, 1)
	assert.equal(portB.receipts()[0].attrs.id, 'IN-1')
	service.dispose()
})

test('(b) dedup: the same node twice yields one upsert, one store entry, and one delivery receipt (HB-561 add. 1: a redelivery of a receipted id is never re-decrypted and draws no second receipt)', async () => {
	const { a, b } = await pairedProviders()
	const portB = new FakePort(b, B_JID)
	const bus = new TypedBus()
	const upserts = []
	bus.on('messages.upsert', ({ message }) => upserts.push(message))
	const service = new MessagesService(portB, bus, { sleep: instantSleep })
	service.start()

	const node = await incomingNodeFor(a, buildOutgoing({ text: 'Sekali saja' }).protoBytes, 'IN-DUP')
	portB.inject(node)
	await waitFor(() => upserts.length === 1, 'first upsert')
	portB.inject(node)
	await new Promise((resolve) => setTimeout(resolve, 30))
	assert.equal(upserts.length, 1)
	assert.ok(service.messageStore.get(A_JID, 'IN-DUP'))
	// Batch 3.0.25 amendment (HB-561 add. 1): the second
	// delivery hits the dedup branch and, the id already
	// receipted, sends no second receipt — 1 receipt total.
	assert.equal(portB.receipts().length, 1)
	service.dispose()
})

test('(c) decrypt failure: random ciphertext emits decrypt-failure with no receipt and no store write', async () => {
	const { b } = await pairedProviders()
	const portB = new FakePort(b, B_JID)
	const bus = new TypedBus()
	const failures = []
	const upserts = []
	bus.on('messages.decrypt-failure', (event) => failures.push(event))
	bus.on('messages.upsert', ({ message }) => upserts.push(message))
	const service = new MessagesService(portB, bus, { sleep: instantSleep })
	service.start()

	portB.inject({
		tag: 'message',
		attrs: { from: A_JID, id: 'IN-BAD' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]) }]
	})
	await waitFor(() => failures.length === 1, 'decrypt-failure event')
	assert.equal(failures[0].chatId, A_JID)
	assert.equal(failures[0].id, 'IN-BAD')
	assert.equal(typeof failures[0].code, 'string')
	assert.equal(upserts.length, 0)
	assert.equal(portB.receipts().length, 0)
	assert.equal(service.messageStore.get(A_JID, 'IN-BAD'), undefined)
	service.dispose()
})

test('(d) send to a peer without a session: messages/no-session without a bundle, pkmsg with one', async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	const portA = new FakePort(a, A_JID)
	const service = new MessagesService(portA, new TypedBus(), { sleep: instantSleep })
	service.start()

	await assert.rejects(
		() => service.send(B_JID, { text: 'halo' }),
		(err) => err instanceof KernelError && err.code === 'messages/no-session'
	)
	const sent = await service.send(B_JID, { text: 'halo dengan bundle' }, { peerBundle: await bundleFor(b) })
	assert.equal(sent.fromMe, true)
	const stanza = portA.messages().at(-1)
	assert.ok(stanza)
	assert.equal(stanza.attrs.to, B_JID)
	assert.equal(stanza.content[0].attrs.type, 'pkmsg')
	// Outbound commit happened (Bagian 6.5).
	assert.ok(service.messageStore.get(B_JID, sent.id))
	service.dispose()
})

test('(e) transient failures retry with injected sleep; permanent content errors reject without retry or dead letter (HB-809 add. 3)', async () => {
	const { a } = await pairedProviders()
	const portA = new FakePort(a, A_JID)
	const bus = new TypedBus()
	const deadLetters = []
	bus.on('messages.dead-letter', ({ entry }) => deadLetters.push(entry))
	const service = new MessagesService(portA, bus, { sleep: instantSleep })
	service.start()

	// Establish the session first so only the transport fails below.
	await service.send(B_JID, { text: 'pemanasan' }, { peerBundle: undefined }).catch(() => {})
	portA.failNextSends = 2
	const sent = await service.send(B_JID, { text: 'tetap terkirim' })
	assert.ok(sent.id)
	assert.ok(portA.messages().some((node) => node.attrs.id === sent.id))

	const before = service.deadLetters().length
	await assert.rejects(
		() => service.send(B_JID, { text: '' }),
		(err) => err instanceof KernelError && err.code.startsWith('content/')
	)
	// HB-809 addendum 3 (3.0.10): a value-level content refusal is
	// caller input raised before any frame exists — it still
	// rejects permanently on the first attempt (no retry), but it
	// is no longer filed as a dead letter. This assertion used to
	// pin the dead letter; add. 3 reclassified the behaviour.
	assert.equal(service.deadLetters().length, before)
	assert.equal(deadLetters.length, 0)
	service.dispose()
})

test('(f) poll: creation is recorded, decoded votes aggregate, re-votes replace, foreign hashes land in unknown', async () => {
	const { a } = await pairedProviders()
	const portA = new FakePort(a, A_JID)
	const service = new MessagesService(portA, new TypedBus(), { sleep: instantSleep })
	service.start()
	const polls = new PollManager(service)

	const poll = await polls.createPoll(GROUP, 'Makan apa?', ['Nasi', 'Mie'], { creatorJid: A_JID, groupMembers: [B_JID] })
	assert.equal(poll.options.length, 2)
	assert.equal(poll.optionHashes[0], sha256HexOf('Nasi'))
	// The group send distributed the sender key to B first (one
	// encrypted 1:1 stanza to B), then sent the poll stanza to the group.
	const toB = portA.messages().filter((node) => node.attrs.to === B_JID)
	const toGroup = portA.messages().filter((node) => node.attrs.to === GROUP)
	assert.equal(toB.length, 1)
	assert.equal(toGroup.length, 1)
	assert.equal(toGroup[0].content[0].attrs.type, 'skmsg')
	assert.ok(portA.messages().length >= 2)
	assert.equal(service.messageStore.get(GROUP, poll.id)?.content.pollCreation?.name, 'Makan apa?')

	const voter1 = '628555@s.whatsapp.net'
	const voter2 = '628666@s.whatsapp.net'
	polls.ingestDecodedVote({ pollId: poll.id, voter: voter1, selectedHashes: [sha256HexOf('Nasi')] })
	polls.ingestDecodedVote({ pollId: poll.id, voter: voter2, selectedHashes: [sha256HexOf('Nasi')] })
	let results = polls.getResults(poll.id)
	assert.deepEqual(results.counts, { Nasi: 2, Mie: 0 })
	assert.equal(results.totalVoters, 2)
	assert.equal(results.unknown, 0)

	// Re-vote replaces the previous selection.
	polls.ingestDecodedVote({ pollId: poll.id, voter: voter1, selectedHashes: [sha256HexOf('Mie')] })
	results = polls.getResults(poll.id)
	assert.deepEqual(results.counts, { Nasi: 1, Mie: 1 })

	// A foreign hash is observable in the unknown bucket.
	polls.ingestDecodedVote({ pollId: poll.id, voter: voter2, selectedHashes: ['f'.repeat(64)] })
	results = polls.getResults(poll.id)
	assert.deepEqual(results.counts, { Nasi: 0, Mie: 1 })
	assert.equal(results.unknown, 1)
	service.dispose()
})

test('poll vote encryption round-trips through decryptVote, and the receive path ingests encrypted votes', async () => {
	const { a, b } = await pairedProviders()
	const portA = new FakePort(a, A_JID)
	const portB = new FakePort(b, B_JID)
	const busA = new TypedBus()
	const serviceA = new MessagesService(portA, busA, { sleep: instantSleep })
	const serviceB = new MessagesService(portB, new TypedBus(), { sleep: instantSleep })
	serviceA.start()
	serviceB.start()
	const pollsA = new PollManager(serviceA)

	const poll = await pollsA.createPoll(GROUP, 'Setuju?', ['Ya', 'Tidak'], { creatorJid: A_JID, groupMembers: [B_JID] })
	const voter = B_JID
	const selected = [sha256HexOf('Ya')]
	const encrypted = pollsA.encryptVote(selected, poll.id, voter, A_JID, poll.secret)
	assert.deepEqual(pollsA.decryptVote(encrypted, poll.id, voter, A_JID), selected)

	// B sends the encrypted vote to A as a pollVote content; A's manager
	// must decrypt and aggregate it through the receive hook. (No bundle
	// is passed: the paired setup already established B's session, and
	// regenerating a bundle here would rotate A's signed pre-key under
	// the existing session.)
	await serviceB.send(A_JID, {
		pollVote: {
			// HB-914 addendum 13: a group poll key names its
			// creator as participant.
			pollKey: { chat: GROUP, id: poll.id, participant: A_JID },
			encPayload: encrypted.encPayload,
			encIv: encrypted.encIv
		}
	})
	const stanza = portB.messages().at(-1)
	assert.ok(stanza)
	portA.inject({
		tag: 'message',
		attrs: { from: B_JID, id: stanza.attrs.id },
		content: stanza.content
	})
	await waitFor(() => (pollsA.getResults(poll.id)?.totalVoters ?? 0) === 1, 'vote ingestion')
	const results = pollsA.getResults(poll.id)
	assert.deepEqual(results.counts, { Ya: 1, Tidak: 0 })
	assert.equal(pollsA.failedVoteCount, 0)
	serviceA.dispose()
	serviceB.dispose()
})

test('readMessages only receipts committed messages and reports the count', async () => {
	const { a, b } = await pairedProviders()
	const portB = new FakePort(b, B_JID)
	const bus = new TypedBus()
	const upserts = []
	bus.on('messages.upsert', ({ message }) => upserts.push(message))
	const service = new MessagesService(portB, bus, { sleep: instantSleep })
	service.start()
	portB.inject(await incomingNodeFor(a, buildOutgoing({ text: 'baca aku' }).protoBytes, 'IN-READ'))
	await waitFor(() => upserts.length === 1, 'upsert')
	const sent = service.readMessages(A_JID, ['IN-READ', 'IN-MISSING'])
	assert.equal(sent, 1)
	const reads = portB.receipts().filter((node) => node.attrs.type === 'read')
	assert.equal(reads.length, 1)
	assert.equal(reads[0].attrs.id, 'IN-READ')
	service.dispose()
})

test('fix: a plaintext group distribution stanza is rejected, never processed (HB-517)', async () => {
	const { a, b } = await pairedProviders()
	const portB = new FakePort(b, B_JID)
	const bus = new TypedBus()
	const failures = []
	const upserts = []
	bus.on('messages.decrypt-failure', (event) => failures.push(event))
	bus.on('messages.upsert', ({ message }) => upserts.push(message))
	const serviceB = new MessagesService(portB, bus, { sleep: instantSleep })
	serviceB.start()

	// The old wire shape: a distribution proto in the clear inside a
	// group skmsg stanza. It must be refused, not installed.
	const distribution = await a.createGroupSession(GROUP)
	const { buildSenderKeyDistributionProto } = await import('../dist/esm/services/message-proto.js')
	const distProto = buildSenderKeyDistributionProto(GROUP, distribution.distributionMessage)
	portB.inject({
		tag: 'message',
		attrs: { from: GROUP, id: 'G-DIST-PLAIN', participant: A_JID },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: distProto }]
	})
	await waitFor(() => failures.length === 1, 'plaintext-distribution rejection')
	assert.equal(failures[0].code, 'messages/plaintext-distribution-rejected')
	assert.equal(upserts.length, 0)
	assert.equal(portB.receipts().length, 0)
	// No sender-key state was installed: the group ciphertext that
	// follows still cannot decrypt.
	const groupCipher = await a.encryptForGroup(GROUP, buildOutgoing({ text: 'halo grup' }).protoBytes)
	await assert.rejects(
		() => b.decryptFromGroup(GROUP, A_ID, groupCipher),
		(err) => err instanceof KernelError && err.code === 'signal/no-sender-key'
	)
	serviceB.dispose()
})

test('group receive: an encrypted 1:1 distribution unlocks group decryption, in pipeline order', async () => {
	const { a, b } = await pairedProviders()
	const portB = new FakePort(b, B_JID)
	const bus = new TypedBus()
	const upserts = []
	bus.on('messages.upsert', ({ message }) => upserts.push(message))
	const serviceB = new MessagesService(portB, bus, { sleep: instantSleep })
	serviceB.start()

	// A encrypts the distribution for B over their authenticated 1:1
	// session; B receives it as a 1:1 message, processes it, and only
	// then can the group ciphertext decrypt.
	const distribution = await a.createGroupSession(GROUP)
	const { buildSenderKeyDistributionProto } = await import('../dist/esm/services/message-proto.js')
	const distProto = buildSenderKeyDistributionProto(GROUP, distribution.distributionMessage)
	portB.inject(await incomingNodeFor(a, distProto, 'G-DIST'))
	await waitFor(() => upserts.length === 1, 'distribution upsert')
	assert.ok('senderKeyDistribution' in upserts[0].content)

	const groupCipher = await a.encryptForGroup(GROUP, buildOutgoing({ text: 'halo grup' }).protoBytes)
	portB.inject({
		tag: 'message',
		attrs: { from: GROUP, id: 'G-1', participant: A_JID },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: groupCipher }]
	})
	await waitFor(() => upserts.length === 2, 'group message upsert')
	assert.equal(upserts[1].content.text, 'halo grup')
	assert.equal(portB.receipts().length, 2)
	serviceB.dispose()
})

test('fix: a group send never puts the sender key on the wire in the clear (HB-517)', async () => {
	const { a, b } = await pairedProviders()
	const c = new EngineSignalProvider()
	const portA = new FakePort(a, A_JID)
	const serviceA = new MessagesService(portA, new TypedBus(), { sleep: instantSleep })
	serviceA.start()

	const sent = await serviceA.send(GROUP, { text: 'rahasia grup' }, { groupMembers: [B_JID] })
	assert.ok(sent.id)
	const stanzas = portA.messages()
	// One 1:1 distribution stanza to B, one group ciphertext stanza.
	const toB = stanzas.filter((node) => node.attrs.to === B_JID)
	const toGroup = stanzas.filter((node) => node.attrs.to === GROUP)
	assert.equal(toB.length, 1)
	assert.equal(toGroup.length, 1)
	assert.equal(toGroup[0].content[0].attrs.type, 'skmsg')
	// No stanza on the wire carries a distribution in the clear: every
	// enc body either fails to parse as data or parses without a chain key.
	for (const node of stanzas) {
		for (const child of node.content) {
			if (child.tag !== 'enc' || !(child.content instanceof Uint8Array)) {
				continue
			}

			let parsed
			try {
				parsed = JSON.parse(new TextDecoder().decode(child.content))
			} catch {
				continue
			}

			assert.ok(
				typeof parsed !== 'object' || parsed === null || !('chainKey' in parsed),
				'a wire stanza carries a cleartext chain key'
			)
		}
	}

	// The parent probe, replayed: a foreign provider C holding only the
	// wire stanzas cannot obtain the chain key or read the group.
	for (const node of stanzas) {
		for (const child of node.content) {
			if (child.tag !== 'enc' || !(child.content instanceof Uint8Array)) {
				continue
			}

			await assert.rejects(
				() => c.processGroupDistribution(GROUP, A_ID, child.content),
				(err) => err instanceof KernelError && err.code === 'signal/invalid-distribution'
			)
		}
	}

	const groupCipher = toGroup[0].content[0].content
	await assert.rejects(
		() => c.decryptFromGroup(GROUP, A_ID, groupCipher),
		(err) => err instanceof KernelError && err.code === 'signal/no-sender-key'
	)
	// ...while the intended member B, fed the same wire stanzas in
	// order, decrypts the group message.
	const portB = new FakePort(b, B_JID)
	const busB = new TypedBus()
	const upsertsB = []
	busB.on('messages.upsert', ({ message }) => upsertsB.push(message))
	const serviceB = new MessagesService(portB, busB, { sleep: instantSleep })
	serviceB.start()
	// The distribution must be committed before the group ciphertext is
	// processed: the two stanzas are handled concurrently, so deliver
	// them in order and wait for the distribution upsert in between.
	// (Rapid back-to-back arrival of a distribution and a group message
	// can still race inside handleIncoming — a per-chat receive queue
	// would close that; noted as debt, out of scope for HB-517.)
	const distStanza = stanzas.find((node) => node.attrs.to === B_JID)
	const groupStanza = stanzas.find((node) => node.attrs.to === GROUP)
	assert.ok(distStanza)
	assert.ok(groupStanza)
	portB.inject(stampFrom(distStanza))
	await waitFor(() => upsertsB.length === 1, 'B upserts distribution')
	portB.inject(stampFrom(groupStanza))
	await waitFor(() => upsertsB.length === 2, 'B upserts distribution + group message')
	assert.equal(upsertsB[1].content.text, 'rahasia grup')
	serviceA.dispose()
	serviceB.dispose()
})

test('fix: a group send without members is a structured error, never a cleartext broadcast (HB-517)', async () => {
	const { a } = await pairedProviders()
	const portA = new FakePort(a, A_JID)
	const service = new MessagesService(portA, new TypedBus(), { sleep: instantSleep })
	service.start()
	await assert.rejects(
		() => service.send(GROUP, { text: 'tanpa anggota' }),
		(err) => err instanceof KernelError && err.code === 'messages/group-members-required'
	)
	assert.equal(portA.messages().length, 0)
	service.dispose()
})

test('fix: a failed distribution send is retried and the group message still lands (HB-518)', async () => {
	const { a, b } = await pairedProviders()
	const portA = new FakePort(a, A_JID)
	const serviceA = new MessagesService(portA, new TypedBus(), { sleep: instantSleep })
	serviceA.start()

	// Exactly the first distribution stanza fails in transport.
	portA.failNextSends = 1
	const sent = await serviceA.send(GROUP, { text: 'grup tahan banting' }, { groupMembers: [B_JID] })
	assert.ok(sent.id)
	// The failed attempt was retried inside the distribution budget:
	// one distribution reached B and one group ciphertext followed.
	const toB = portA.messages().filter((node) => node.attrs.to === B_JID)
	const toGroup = portA.messages().filter((node) => node.attrs.to === GROUP)
	assert.equal(toB.length, 1)
	assert.equal(toGroup.length, 1)
	// The next group message reuses the delivered distribution: no
	// second distribution stanza is sent.
	await serviceA.send(GROUP, { text: 'grup kedua' }, { groupMembers: [B_JID] })
	assert.equal(portA.messages().filter((node) => node.attrs.to === B_JID).length, 1)
	assert.equal(portA.messages().filter((node) => node.attrs.to === GROUP).length, 2)

	// And B, fed the wire stanzas, decrypts both group messages.
	const portB = new FakePort(b, B_JID)
	const busB = new TypedBus()
	const upsertsB = []
	busB.on('messages.upsert', ({ message }) => upsertsB.push(message))
	const serviceB = new MessagesService(portB, busB, { sleep: instantSleep })
	serviceB.start()
	// Deliver in order: the distribution must be committed before the
	// group ciphertext is processed (see the HB-517 wire test).
	const distStanza = portA.messages().find((node) => node.attrs.to === B_JID)
	const groupStanza = portA.messages().find((node) => node.attrs.to === GROUP)
	portB.inject(stampFrom(distStanza))
	await waitFor(() => upsertsB.length === 1, 'B upserts distribution')
	portB.inject(stampFrom(groupStanza))
	await waitFor(() => upsertsB.length === 2, 'B upserts distribution + first group message')

	// Second group message: no re-distribution; B still decrypts it.
	await serviceA.send(GROUP, { text: 'grup kedua' }, { groupMembers: [B_JID] })
	assert.equal(portA.messages().filter((node) => node.attrs.to === B_JID).length, 1)
	const secondGroup = portA.messages().filter((node) => node.attrs.to === GROUP).at(-1)
	portB.inject(stampFrom(secondGroup))
	await waitFor(() => upsertsB.length === 3, 'B upserts distribution + two group messages')
	assert.equal(upsertsB[1].content.text, 'grup tahan banting')
	assert.equal(upsertsB[2].content.text, 'grup kedua')
	serviceA.dispose()
	serviceB.dispose()
})

test('fix: a retry receipt from a member re-sends the distribution to that member only (HB-518)', async () => {
	const { a, b } = await pairedProviders()
	const portA = new FakePort(a, A_JID)
	const serviceA = new MessagesService(portA, new TypedBus(), { sleep: instantSleep })
	serviceA.start()

	const sent = await serviceA.send(GROUP, { text: 'untuk B saja' }, { groupMembers: [B_JID] })
	assert.ok(sent.id)
	const firstDistCount = portA.messages().filter((node) => node.attrs.to === B_JID).length
	assert.equal(firstDistCount, 1)
	// A retry receipt from a non-member is ignored: no stanza leaves.
	portA.inject({
		tag: 'receipt',
		attrs: { from: '628999@s.whatsapp.net', to: GROUP, id: sent.id, type: 'retry', participant: '628999@s.whatsapp.net' }
	})
	await new Promise((resolve) => setTimeout(resolve, 30))
	assert.equal(portA.messages().filter((node) => node.attrs.to === '628999@s.whatsapp.net').length, 0)
	assert.equal(portA.messages().filter((node) => node.attrs.to === B_JID).length, 1)
	// A retry receipt from the member re-sends the distribution to B only.
	portA.inject({
		tag: 'receipt',
		attrs: { from: B_JID, to: GROUP, id: sent.id, type: 'retry', participant: B_JID }
	})
	await waitFor(() => portA.messages().filter((node) => node.attrs.to === B_JID).length === 2, 're-sent distribution')
	assert.equal(portA.messages().filter((node) => node.attrs.to === GROUP).length, 1)

	// B missed the first distribution. HB-1044: the re-sent
	// distribution carries the chain at its running iteration, so
	// the group message sent before it stays closed to B (the
	// iteration-0 snapshot used to open it — and every other
	// pre-join message — to anyone handed a distribution late).
	// Recovery is the NEXT group message, decrypted under the
	// re-sent chain.
	const portB = new FakePort(b, B_JID)
	const busB = new TypedBus()
	const upsertsB = []
	busB.on('messages.upsert', ({ message }) => upsertsB.push(message))
	const serviceB = new MessagesService(portB, busB, { sleep: instantSleep })
	serviceB.start()
	const resentDist = portA.messages().filter((node) => node.attrs.to === B_JID).at(-1)
	const groupStanza = portA.messages().filter((node) => node.attrs.to === GROUP).at(-1)
	portB.inject(stampFrom(resentDist))
	await waitFor(() => upsertsB.length === 1, 'B upserts re-sent distribution')
	portB.inject(stampFrom(groupStanza))
	await new Promise((resolve) => setTimeout(resolve, 30))
	assert.equal(upsertsB.length, 1, 'the pre-distribution group message stays closed to B')
	await serviceA.send(GROUP, { text: 'sesudah retry' }, { groupMembers: [B_JID] })
	const nextGroup = portA.messages().filter((node) => node.attrs.to === GROUP).at(-1)
	portB.inject(stampFrom(nextGroup))
	await waitFor(() => upsertsB.length === 2, 'B upserts group message after retry receipt')
	assert.equal(upsertsB[1].content.text, 'sesudah retry')
	assert.equal(portB.receipts().length, 2)
	serviceA.dispose()
	serviceB.dispose()
})
