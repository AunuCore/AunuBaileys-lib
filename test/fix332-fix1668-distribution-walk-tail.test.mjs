// fix332-fix1668-distribution-walk-tail — HB-1048
// addendum 12 (batch 3.0.32 item 100):
// distributionWalkResume returned a cached walk as
// hasTail:true without judging its derived tail —
// verification walks (heal, ancestor promotion)
// cache chain keys with an empty tail under keys
// whose tail segments match the merge resume
// selection, so a merge resuming from one derived
// nothing: the buffered window's keys were never
// buffered and a late message inside it read
// signal/replayed-message instead of decrypting. A
// walk is now eligible only when the window stays
// covered (resume at/below the window start, or a
// real tail reaching it), entries record hasTail,
// and the merge's direct cache hit serves only
// tail-carrying entries.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363001@g.us'
const SENDER = '628222'
const enc = new TextEncoder()
const dec = new TextDecoder()

const buildScenario = async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const receiverStore = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(receiverStore)
	const first = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, first.distributionMessage)
	const ciphertexts = []
	for (let i = 0; i < 300; i += 1) {
		ciphertexts.push(await sender.encryptForGroup(GROUP, enc.encode(`msg-${i}`)))
	}
	const current = await sender.createGroupSession(GROUP)
	return { sender, receiver, receiverStore, ciphertexts, dist300: current.distributionMessage }
}

const decryptOutcome = async (receiver, ciphertext) => {
	try {
		const plain = await receiver.decryptFromGroup(GROUP, SENDER, ciphertext)
		return `ok:${dec.decode(plain)}`
	} catch (err) {
		return `err:${err?.code ?? err?.message}`
	}
}

test('control: a direct merge of the iteration-300 distribution buffers the tail window', async () => {
	const { receiver, ciphertexts, dist300 } = await buildScenario()
	await receiver.processGroupDistribution(GROUP, SENDER, dist300)
	assert.equal(await decryptOutcome(receiver, ciphertexts[250]), 'ok:msg-250')
})

test('a heal-arm walk cached first does not starve the merge tail window', async () => {
	const { receiver, receiverStore, ciphertexts, dist300 } = await buildScenario()
	// Diverge the stored signing key so the genuine
	// distribution takes the heal arm first: its
	// verification walk caches the iteration-300 chain
	// key with no derived tail, and the heal keeps the
	// stored chain at iteration 0.
	const keys = await receiverStore.senderKeyStateKeys()
	const stateKey = keys.find((key) => key.startsWith('peer:'))
	const stored = await receiverStore.loadSenderKeyState(stateKey)
	const diverged = { ...stored, signingPublicKey: new Uint8Array(stored.signingPublicKey) }
	diverged.signingPublicKey[10] ^= 0xff
	await receiverStore.saveSenderKeyState(stateKey, diverged)

	await receiver.processGroupDistribution(GROUP, SENDER, dist300)
	// Signing healed: the same distribution now takes
	// the merge arm, resuming over the cached heal
	// walk — the buffered window [100, 300) must
	// still be derived.
	await receiver.processGroupDistribution(GROUP, SENDER, dist300)

	assert.equal(await decryptOutcome(receiver, ciphertexts[250]), 'ok:msg-250')
	// A message inside the evicted range still reads
	// as the evicted class, proving the merge ran.
	assert.equal(await decryptOutcome(receiver, ciphertexts[50]), 'err:signal/no-sender-key')
})
