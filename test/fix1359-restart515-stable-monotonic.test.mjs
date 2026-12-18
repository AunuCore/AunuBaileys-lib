// fix1359-restart515-stable-monotonic.test.mjs — HB-1053
// addendum 7 (batch 3.0.29 item 92): the 515 stability
// window measured session age on the wall clock. A forward
// wall jump aged a just-opened session past the window, so
// every 515 reset the burst and the burst cap never bit
// (bursts 1,1,1,1,1 instead of 1,2,3,4,5); a backward jump
// kept a stable session unstable. Session age is a
// duration and is now measured on the monotonic clock
// (the same site fix1301 closed for the forward jump).
// Fully offline against the fake-server rig; wall jumps
// move Date.now only, real timers are untouched.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const realNow = Date.now
const realPerfNow = performance.now.bind(performance)
let wallOffset = 0
let monoOffset = 0

const waitFor = async (predicate, label, timeoutMs = 8000) => {
	const deadline = realNow() + timeoutMs
	while (realNow() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const registeredCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' },
	content
})

const pushNode = async (rig, node) => {
	const deadline = realNow() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode(node)
			return
		} catch (err) {
			if (realNow() > deadline) {
				throw err
			}

			await sleep(20)
		}
	}
}

const run515Cycles = async ({ wallJumpPerCycle = 0, monoJumpPerCycle = 0 } = {}) => {
	const rig = await startFakeServer({ script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined) })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	const bursts = []
	try {
		for (let cycle = 0; cycle < 5; cycle++) {
			const closed = new Promise((resolve) => client.events.on('close', resolve))
			await client.connect()
			await waitFor(() => client['isOpen'] === true, 'session open')
			wallOffset += wallJumpPerCycle
			monoOffset += monoJumpPerCycle
			await pushNode(rig, {
				tag: 'stream:error',
				attrs: { code: '515' },
				content: [{ tag: 'restart-required', attrs: {} }]
			})
			await Promise.race([closed, sleep(5000)])
			bursts.push(client['restart515Burst'])
		}
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}

	return bursts
}

test('fix1359: a forward wall jump no longer ages a fresh session past the stable window', async () => {
	Date.now = () => realNow() + wallOffset
	try {
		wallOffset = 0
		assert.deepEqual(await run515Cycles(), [1, 2, 3, 4, 5], 'control: unstable sessions accumulate the burst')
		wallOffset = 0
		assert.deepEqual(
			await run515Cycles({ wallJumpPerCycle: 120000 }),
			[1, 2, 3, 4, 5],
			'a +120s wall jump per cycle changes nothing: the burst still accumulates'
		)
	} finally {
		Date.now = realNow
		wallOffset = 0
	}
})

test('fix1359: monotonic age past the window resets the burst even under a backward wall jump', async () => {
	Date.now = () => realNow() + wallOffset
	performance.now = () => realPerfNow() + monoOffset
	try {
		wallOffset = 0
		monoOffset = 0
		assert.deepEqual(
			await run515Cycles({ wallJumpPerCycle: -120000, monoJumpPerCycle: 31000 }),
			[1, 1, 1, 1, 1],
			'a session 31 monotonic seconds old is stable, so each 515 starts a fresh burst'
		)
	} finally {
		Date.now = realNow
		performance.now = realPerfNow
		wallOffset = 0
		monoOffset = 0
	}
})
