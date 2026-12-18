// fix328-fix1196 — HB-1048 addendum 5: once the current
// and fallback copies of one sender-key chain diverge by
// more than MAX_CHAIN_JUMP + 1 iterations (duplicate-slot
// sync saves failing during a store fault), the
// consistency check answered false forever, so the
// fallback copy never re-synchronised; after the current
// slot was lost, the frozen fallback resurrected consumed
// message keys and a replay decrypted a second time. The
// lagging copy now advances toward the live chain in
// bounded chunks until the consistency check can prove
// the copy and the full sync lands.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { engine } from '../dist/esm/signal/engine-api.js'

const GROUP = '120207000000000001@g.us'
const SENDER = '628100000001'

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

const wrapStore = (inner, control) =>
	new Proxy(inner, {
		get(target, prop) {
			if (prop === 'saveSenderKeyState') {
				return async (stateKey, state) => {
					if (control.failPrevious && typeof stateKey === 'string' && stateKey.startsWith('peer-previous:')) {
						throw new Error('injected previous-slot save failure')
					}

					return target.saveSenderKeyState(stateKey, state)
				}
			}

			const value = target[prop]
			return typeof value === 'function' ? value.bind(target) : value
		}
	})

const scenario = async (targetIteration) => {
	const senderStore = new InMemorySignalStore()
	const sender = new EngineSignalProvider(senderStore)
	const created = await sender.createGroupSession(GROUP)
	const own = await senderStore.loadSenderKeyState(`own:${GROUP}`)
	const chainKey0 = Buffer.from(own.chainKey)
	const signingPriv = Buffer.from(own.signingPrivateKey)

	const stepTo = (iteration) => {
		let chainKey = chainKey0
		for (let i = 0; i < iteration; i += 1) {
			chainKey = engine.crypto.calculateMAC(chainKey, Buffer.from([0x02]))
		}

		return chainKey
	}
	const makeBody = (iteration, text) => {
		const chainKey = stepTo(iteration)
		const messageKey = engine.crypto.calculateMAC(chainKey, Buffer.from([0x01]))
		const derived = engine.crypto.deriveSecrets(messageKey, Buffer.alloc(32), Buffer.from('WhisperMessageKeys'))
		const ciphertext = engine.crypto.encrypt(derived[0], Buffer.from(text), Buffer.from(derived[2].subarray(0, 16)))
		const header = Buffer.alloc(8)
		header.writeUInt32BE(own.keyId, 0)
		header.writeUInt32BE(iteration, 4)
		const signature = engine.curve.calculateSignature(signingPriv, Buffer.concat([header, ciphertext]))
		return new TextEncoder().encode(
			JSON.stringify({
				v: 1,
				keyId: own.keyId,
				iteration,
				ciphertext: ciphertext.toString('base64'),
				signature: Buffer.from(signature).toString('base64')
			})
		)
	}

	const inner = new InMemorySignalStore()
	const control = { failPrevious: false }
	const receiver = new EngineSignalProvider(wrapStore(inner, control))
	await receiver.processGroupDistribution(GROUP, SENDER, created.distributionMessage)

	const currentKey = [...inner.senderKeyStates.keys()].find((key) => key.startsWith('peer:'))
	assert.ok(currentKey !== undefined, 'the distribution stored a current sender-key slot')
	const previousKey = `peer-previous:${currentKey.slice('peer:'.length)}`
	const stateA = await inner.loadSenderKeyState(currentKey)
	await inner.saveSenderKeyState(previousKey, structuredClone(stateA))

	control.failPrevious = true
	const body5 = makeBody(5, 'm5')
	await receiver.decryptFromGroup(GROUP, SENDER, body5)
	let at = 5
	while (at < targetIteration) {
		at = Math.min(at + 1000, targetIteration)
		await receiver.decryptFromGroup(GROUP, SENDER, makeBody(at, `m${at}`))
	}

	control.failPrevious = false
	await receiver.decryptFromGroup(GROUP, SENDER, makeBody(targetIteration + 1, 'heal'))
	const currentAfterHeal = await inner.loadSenderKeyState(currentKey)
	const previousAfterHeal = await inner.loadSenderKeyState(previousKey)

	const replayIntact = await codeOf(() => receiver.decryptFromGroup(GROUP, SENDER, body5))

	// Current slot lost (store-cap eviction): only the
	// fallback copy remains to answer for this chain.
	inner.senderKeyStates.delete(currentKey)
	const replayAfterLoss = await codeOf(() => receiver.decryptFromGroup(GROUP, SENDER, body5))

	return { currentAfterHeal, previousAfterHeal, replayIntact, replayAfterLoss }
}

test('HB-1048 add. 5: a copy diverged past 1001 re-synchronises on the heal decrypt', async () => {
	const { currentAfterHeal, previousAfterHeal, replayIntact, replayAfterLoss } = await scenario(1500)
	assert.equal(previousAfterHeal.iteration, currentAfterHeal.iteration, 'the fallback copy caught up with the live chain')
	assert.equal(replayIntact, 'signal/replayed-message')
	assert.equal(replayAfterLoss, 'signal/replayed-message', 'the healed fallback does not resurrect the consumed key')
})

test('HB-1048 add. 5 control: a copy diverged within 1001 synchronises as before', async () => {
	const { currentAfterHeal, previousAfterHeal, replayAfterLoss } = await scenario(500)
	assert.equal(previousAfterHeal.iteration, currentAfterHeal.iteration)
	assert.equal(replayAfterLoss, 'signal/replayed-message')
})
