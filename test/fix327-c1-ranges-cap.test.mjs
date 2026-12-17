// fix327-c1-ranges-cap.test.mjs — batch 3.0.27 C1
// item 2 (HB-982 add.155, fix1068): evicted-range
// lists arriving from a host store were iterated
// behind a length check only — a hostile array whose
// length claims a handful while its iterator yields
// 200.000 ranges burned ~100-198s of CPU per group
// decrypt. Every ranges iteration now counts while
// iterating and stops at the written cap.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { assertSenderKeyStateConsistent, evictedRangesContain, MAX_EVICTED_RANGES } from '../dist/esm/signal/signal-store.js'

const GROUP = '120363001@g.us'
const SENDER = '628111'
const enc = new TextEncoder()

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

const hostileRanges = (counter) => {
	const ranges = [{ from: 0, through: 0 }]
	ranges[Symbol.iterator] = function* () {
		for (let index = 0; index < 200_000; index += 1) {
			counter.pulls += 1
			yield { from: index * 2, through: index * 2 }
		}
	}
	return ranges
}

test('item 2: evictedRangesContain bounds its pulls on an over-cap ranges list', () => {
	const counter = { pulls: 0 }
	const backing = []
	for (let index = 0; index < 200_000; index += 1) {
		backing.push({ from: index * 2, through: index * 2 })
	}
	const ranges = new Proxy(backing, {
		get(target, prop, receiver) {
			if (typeof prop === 'string' && /^\d+$/.test(prop)) {
				counter.pulls += 1
			}
			return Reflect.get(target, prop, receiver)
		}
	})
	evictedRangesContain(ranges, 399_998)
	assert.ok(
		counter.pulls <= MAX_EVICTED_RANGES + 1,
		`membership scan pulled ${counter.pulls} ranges, past the written cap`
	)
})

test('item 2: the sender-key consistency assert counts while iterating ranges', () => {
	const counter = { pulls: 0 }
	const signing = new Uint8Array(33)
	signing[0] = 0x05
	signing[1] = 9
	const state = {
		keyId: 4242,
		chainKey: new Uint8Array(32).fill(1),
		iteration: 500_000,
		skippedMessageKeys: [],
		skippedEvictedRanges: hostileRanges(counter),
		signingPublicKey: signing
	}
	let failure
	try {
		assertSenderKeyStateConsistent(state, (reason) => {
			failure = reason
			throw new Error(reason)
		})
	} catch {
		// The fail callback above throws; the pull count
		// is what this test measures.
	}
	assert.ok(failure !== undefined, 'over-cap ranges must be refused')
	assert.ok(
		counter.pulls <= MAX_EVICTED_RANGES + 1,
		`consistency assert pulled ${counter.pulls} ranges, past the written cap`
	)
})

test('item 2: a group decrypt against hostile stored ranges stays bounded', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const recvBase = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(recvBase)
	const dist = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, dist.distributionMessage)
	const msg = await sender.encryptForGroup(GROUP, enc.encode('hello'))

	const counter = { pulls: 0 }
	const wrap = new Proxy(recvBase, {
		get(target, prop) {
			if (prop === 'loadSenderKeyState') {
				return async (key) => {
					const state = await target.loadSenderKeyState(key)
					if (state) {
						state.iteration = 500_000
						state.skippedEvictedRanges = hostileRanges(counter)
					}
					return state
				}
			}
			const value = target[prop]
			return typeof value === 'function' ? value.bind(target) : value
		}
	})
	const hostileReceiver = new EngineSignalProvider(wrap)
	assert.equal(await codeOf(() => hostileReceiver.decryptFromGroup(GROUP, SENDER, msg)), 'signal/corrupt-sender-key-state')
	assert.ok(
		counter.pulls <= MAX_EVICTED_RANGES + 1,
		`group decrypt pulled ${counter.pulls} ranges, past the written cap`
	)
})

test('item 2 control: honest ranges still classify membership', () => {
	assert.equal(evictedRangesContain([{ from: 2, through: 4 }, { from: 9, through: 9 }], 3), true)
	assert.equal(evictedRangesContain([{ from: 2, through: 4 }, { from: 9, through: 9 }], 5), false)
	assert.equal(evictedRangesContain([], 0), false)
})
