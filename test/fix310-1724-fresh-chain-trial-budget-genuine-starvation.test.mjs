// fix1724 (HB-1090 addendum 5): the cross-session fresh-chain trial
// budget was allocated first-come in scan order (open, then youngest
// archives) — three counter-1999 trials spent it, the genuine oldest
// archive's trial was skipped, read as failed provenance, and the
// genuine message drew a decrypt-failed strike. The budget is now
// allocated by naming strength (smallest previousCounter gap first);
// the total spend bound is unchanged.
import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const PEER_B = '628222'
const PEER_A = '628111'
const enc = (s) => new TextEncoder().encode(s)
const dec = (b) => new TextDecoder().decode(b)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const codeOf = (err) => (err && typeof err.code === 'string' ? err.code : `NONE:${err?.constructor?.name ?? typeof err}`)
const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: codeOf(err) }
	}
}

const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const pairUp = async (a, b) => {
	await b.processPeerBundle(PEER_A, await bundleFor(a))
	await a.processPeerBundle(PEER_B, await bundleFor(b))
}

const buildS1 = async (a, b1) => {
	await pairUp(a, b1)
	const chain1 = []
	for (let i = 0; i < 5; i += 1) {
		chain1.push(await b1.encryptForPeer(PEER_A, enc(`c1-${i}`)))
	}

	await a.decryptFromPeer(PEER_B, chain1[0].kind, chain1[0].body)
	await a.decryptFromPeer(PEER_B, chain1[1].kind, chain1[1].body)
	const r0 = await a.encryptForPeer(PEER_B, enc('r0'))
	await b1.decryptFromPeer(PEER_A, r0.kind, r0.body)
	let genuine
	for (let i = 0; i < 2000; i += 1) {
		const m = await b1.encryptForPeer(PEER_A, enc(`c2-${i}`))
		if (i === 1999) genuine = m
	}

	return genuine
}

const reinstall = async (a, bIdentity, preKeyStart, tag) => {
	const b = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 30000 })
	await b.reseedIdentity(bIdentity)
	await b.processPeerBundle(PEER_A, await bundleFor(a, preKeyStart))
	const t0 = await b.encryptForPeer(PEER_A, enc(`${tag}-t0`))
	await a.decryptFromPeer(PEER_B, t0.kind, t0.body)
	const r0 = await a.encryptForPeer(PEER_B, enc(`${tag}-r0`))
	await b.decryptFromPeer(PEER_A, r0.kind, r0.body)
	const t1 = await b.encryptForPeer(PEER_A, enc(`${tag}-t1`))
	await a.decryptFromPeer(PEER_B, t1.kind, t1.body)
	const r1 = await a.encryptForPeer(PEER_B, enc(`${tag}-r1`))
	await b.decryptFromPeer(PEER_A, r1.kind, r1.body)
	return b
}

const runCase = async (extraReinstalls) => {
	const a = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 30000 })
	const b1 = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 30000 })
	const genuine = await buildS1(a, b1)
	const pair = await b1.identityKeyPair()
	const registrationId = await b1.registrationId()
	const bIdentity = {
		identity: { publicKey: pair.publicKey, privateKey: pair.privateKey },
		registrationId
	}
	for (let i = 0; i < extraReinstalls; i += 1) {
		await sleep(15)
		await reinstall(a, bIdentity, 10 + i * 10, `s${i + 2}`)
	}

	const verdict = await settle(a.decryptFromPeer(PEER_B, genuine.kind, genuine.body))
	return {
		verdictCode: verdict.ok ? 'ok' : verdict.code,
		plaintext: verdict.ok ? dec(verdict.value) : '-'
	}
}

test('fix1724 control: one reinstall — the genuine archived message decrypts', async () => {
	const control = await runCase(1)
	assert.equal(control.verdictCode, 'ok')
	assert.equal(control.plaintext, 'c2-1999')
})

test('fix1724: three reinstalls — the budget reaches the genuine oldest archive', async () => {
	const treatment = await runCase(3)
	assert.equal(treatment.verdictCode, 'ok', 'the genuine message must not draw a decrypt-failed strike')
	assert.equal(treatment.plaintext, 'c2-1999')
})
