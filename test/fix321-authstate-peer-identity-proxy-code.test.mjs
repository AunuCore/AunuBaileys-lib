// Fix 3.0.21 regression tests — HB-1004 addendum 184: the
// auth-state adapter's savePeerIdentity measured the key through
// the signal layer's intrinsic-length helper without wrapping, so
// a Proxy-wrapped view leaked a `signal/*` code from an
// `auth-state/*` surface while the sibling saveIdentity answered
// auth-state/invalid-record for the same input.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const proxyView = () => {
	const view = new Uint8Array(33)
	view[0] = 0x05
	view[1] = 1
	return new Proxy(view, {})
}

test('HB-1004 add. 184: savePeerIdentity refuses a Proxy view with an auth-state code', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await assert.rejects(auth.signalStore.savePeerIdentity('peer.1', proxyView()), (err) => {
		assert.equal(err.code, 'auth-state/invalid-record')
		return true
	})
})

test('HB-1004 add. 184 control: saveIdentity answers the same code family for the same view', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await assert.rejects(
		auth.signalStore.saveIdentity({ publicKey: proxyView(), privateKey: new Uint8Array(32).fill(2) }),
		(err) => err.code === 'auth-state/invalid-record'
	)
})

test('HB-1004 add. 184 control: a genuine pin still saves and loads', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const pin = new Uint8Array(33)
	pin[0] = 0x05
	pin[1] = 7
	await auth.signalStore.savePeerIdentity('peer.1', pin)
	assert.deepEqual([...(await auth.signalStore.loadPeerIdentity('peer.1'))], [...pin])
})
