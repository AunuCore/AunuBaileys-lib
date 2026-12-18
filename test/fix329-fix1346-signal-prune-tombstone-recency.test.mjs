// fix329-fix1346 — HB-1050 addendum 20: the prune
// tombstone map cache evicted strictly FIFO — a hot
// address read on every decrypt aged out behind
// filler addresses, and empty per-address maps
// spent the same budget — so on a slotless store
// the tombstone memory silently vanished and a
// pruned skipped key read as a replay instead of a
// corrupt skip. Reads now refresh recency and
// empty maps no longer spend the budget.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? String(err.code) : String(err))

async function pair(aId, bId, storeA, storeB) {
	const a = new EngineSignalProvider(storeA ?? new InMemorySignalStore())
	const b = new EngineSignalProvider(storeB ?? new InMemorySignalStore())
	const bundleA = await a.ownPreKeyBundle({ oneTimeCount: 1 })
	const identityA = await a.identityKeyPair()
	const registrationA = await a.registrationId()
	const oneTime = bundleA.preKeys[0]
	await b.processPeerBundle(aId, {
		registrationId: registrationA,
		identityKey: identityA.publicKey,
		signedPreKey: { keyId: bundleA.signedPreKey.keyId, publicKey: bundleA.signedPreKey.keyPair.publicKey, signature: bundleA.signedPreKey.signature },
		oneTimePreKey: { keyId: oneTime.keyId, publicKey: oneTime.keyPair.publicKey }
	})
	return { a, b }
}

test('HB-1050 add. 20: filler addresses cannot evict a hot tombstone map on a slotless store', async () => {
	const R_ID = '6285001'
	const S_ID = '6285002'
	const storeR = new InMemorySignalStore()
	storeR.loadSessionPruneTombstones = undefined
	storeR.saveSessionPruneTombstones = undefined
	const { a: receiver, b: sender } = await pair(R_ID, S_ID, storeR, undefined)
	const pk = await sender.encryptForPeer(R_ID, enc.encode('m-pk'))
	await receiver.decryptFromPeer(S_ID, pk.kind, pk.body)
	const reply = await receiver.encryptForPeer(S_ID, enc.encode('reply'))
	await sender.decryptFromPeer(R_ID, reply.kind, reply.body)
	const msgs = []
	for (let i = 0; i <= 400; i += 1) msgs.push(await sender.encryptForPeer(R_ID, enc.encode(`m${i}`)))
	await receiver.decryptFromPeer(S_ID, msgs[200].kind, msgs[200].body)
	await receiver.decryptFromPeer(S_ID, msgs[400].kind, msgs[400].body)
	const verdict = async () => {
		try { await receiver.decryptFromPeer(S_ID, msgs[5].kind, msgs[5].body); return 'ok' } catch (err) { return codeOf(err) }
	}
	assert.equal(await verdict(), 'signal/corrupt-skipped-key', 'the pruned skip reads as corrupt before the fillers')
	for (let i = 0; i < 1005; i += 1) {
		try { await receiver.decryptFromPeer(`peer${i}`, 'msg', msgs[400].body) } catch { /* no-session expected */ }
	}
	assert.equal(await verdict(), 'signal/corrupt-skipped-key', 'the hot tombstone memory survives 1005 filler addresses')
})
