// fix1723 (HB-1059 addendum 17): the retired sender-key id persist
// registered no abandon rollback — a persist in flight at caller
// timeout landed while the state saves around it rolled back, so the
// revived fallback chain stayed retired forever and its resync
// distribution was refused distribution-stale. The persist now
// registers a rollback restoring the prior list, and re-checkpoints
// after hydration.
import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = (s) => new TextEncoder().encode(s)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const codeOf = (err) => (err && typeof err.code === 'string' ? err.code : `NONE:${err?.constructor?.name ?? typeof err}`)
const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: codeOf(err) }
	}
}

const GROUP = '120207000000000001@g.us'
const SENDER = '628222'

const buildChains = async (storeR) => {
	const s = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 30000 })
	const r = new EngineSignalProvider(storeR, { operationTimeoutMs: 30000 })
	const d1 = await s.createGroupSession(GROUP)
	await r.processGroupDistribution(GROUP, SENDER, d1.distributionMessage)
	const d2 = await s.rotateGroupSession(GROUP)
	await r.processGroupDistribution(GROUP, SENDER, d2.distributionMessage)
	const c2msg = await s.encryptForGroup(GROUP, enc('c2-hello'))
	const d3 = await s.rotateGroupSession(GROUP)
	await r.processGroupDistribution(GROUP, SENDER, d3.distributionMessage)
	const d4 = await s.rotateGroupSession(GROUP)
	return { d2, d4, c2msg }
}

const runCase = async (abandon) => {
	const storeR = new InMemorySignalStore()
	const { d2, d4, c2msg } = await buildChains(storeR)
	let callerCode = 'ok'
	if (abandon) {
		const originalSave = storeR.saveRetiredSenderKeyIds.bind(storeR)
		storeR.saveRetiredSenderKeyIds = async (stateKey, ids) => {
			await sleep(250)
			return originalSave(stateKey, ids)
		}

		const rFast = new EngineSignalProvider(storeR, { operationTimeoutMs: 100 })
		const verdict = await settle(rFast.processGroupDistribution(GROUP, SENDER, d4.distributionMessage))
		callerCode = verdict.ok ? 'ok' : verdict.code
		await sleep(900)
		storeR.saveRetiredSenderKeyIds = originalSave
	} else {
		const r = new EngineSignalProvider(storeR, { operationTimeoutMs: 30000 })
		await r.processGroupDistribution(GROUP, SENDER, d4.distributionMessage)
	}

	const r2 = new EngineSignalProvider(storeR, { operationTimeoutMs: 30000 })
	const retired = await storeR.loadRetiredSenderKeyIds(`peer:${GROUP}:${SENDER}.0`)
	const c2Retired = Array.isArray(retired) && retired.includes(d2.keyId)
	// Redeliver the C2 distribution before decrypting under it: after
	// a successful decrypt the stored iteration has moved past the
	// distribution's, and a stale verdict would be legitimate either
	// way. Before the decrypt, only the retired list can refuse it.
	const redeliver = await settle(r2.processGroupDistribution(GROUP, SENDER, d2.distributionMessage))
	const c2Decrypt = await settle(r2.decryptFromGroup(GROUP, SENDER, c2msg))
	return {
		callerCode,
		c2Retired,
		c2Code: c2Decrypt.ok ? 'ok' : c2Decrypt.code,
		redeliverCode: redeliver.ok ? 'ok' : redeliver.code
	}
}

test('fix1723 control: a completed rotation retires C2 and refuses its stale distribution', async () => {
	const control = await runCase(false)
	assert.equal(control.callerCode, 'ok')
	assert.equal(control.c2Retired, true)
	assert.equal(control.c2Code, 'signal/no-sender-key')
	assert.equal(control.redeliverCode, 'signal/distribution-stale')
})

test('fix1723: an abandoned rotation leaves slot and retired list in agreement', async () => {
	const treatment = await runCase(true)
	assert.equal(treatment.callerCode, 'signal/lock-timeout')
	// The rollback revived the C2 fallback chain; its id must not
	// stay retired, or the live chain could never resync.
	assert.equal(treatment.c2Retired, false, 'the in-flight retired persist is rolled back with the state')
	assert.equal(treatment.c2Code, 'ok')
	assert.notEqual(treatment.redeliverCode, 'signal/distribution-stale', 'the revived chain accepts its resync distribution')
})
