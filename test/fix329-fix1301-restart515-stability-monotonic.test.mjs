// fix329-fix1301 — batch 3.0.29 item 34 (HB-1053 addendum 6):
// the 515 stability window measured session age with
// Date.now() — a forward wall-clock jump aged a just-opened
// session past the 30 s window, so every 515 reset the burst
// and the burst cap (MAX_RESTART_515_BURST) never bit: a
// server answering 515 to every fresh connection looped
// forever. Session age is a duration and is now measured on
// the monotonic clock; wall jumps change nothing.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const realNow = Date.now
let wallOffset = 0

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

const run515Cycles = async (wallJumpPerCycle) => {
	const rig = await startFakeServer({
		script: (node) =>
			node.tag === 'iq' && node.attrs?.id
				? { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
				: undefined
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	const bursts = []
	try {
		// A cycle whose session genuinely aged past the
		// stability window before the 515 could be pushed
		// (a starved handshake under load) resets the burst
		// legitimately on the monotonic clock too — such a
		// cycle proves nothing about the wall jump, so it is
		// discarded and retried, never counted.
		let attempts = 0
		while (bursts.length < 5 && attempts < 15) {
			attempts += 1
			const closed = new Promise((resolve) => client.events.on('close', resolve))
			await client.connect()
			await waitFor(() => client['isOpen'] === true, 'session open')
			wallOffset += wallJumpPerCycle
			const deadline = realNow() + 5000
			for (;;) {
				try {
					rig.connections.at(-1).sendNode({
						tag: 'stream:error',
						attrs: { code: '515' },
						content: [{ tag: 'restart-required', attrs: {} }]
					})
					break
				} catch (err) {
					if (realNow() > deadline) {
						throw err
					}

					await sleep(20)
				}
			}

			const ageAtPush = performance.now() - client['sessionOpenedAt']
			await Promise.race([closed, sleep(5000)])
			if (ageAtPush >= 25_000) {
				continue
			}

			bursts.push(client['restart515Burst'])
		}
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}

	return bursts
}

test('fix1301: forward wall jumps no longer reset the 515 burst', async () => {
	Date.now = () => realNow() + wallOffset
	try {
		wallOffset = 0
		assert.deepEqual(await run515Cycles(0), [1, 2, 3, 4, 5], 'control: unstable sessions accumulate the burst')
		wallOffset = 0
		const jumped = await run515Cycles(40_000)
		assert.deepEqual(jumped, [1, 2, 3, 4, 5], 'a +40 s wall jump per cycle changes nothing')
		assert.ok(jumped.at(-1) > 3, 'the burst passes MAX_RESTART_515_BURST, so the cap can bite')
	} finally {
		Date.now = realNow
		wallOffset = 0
	}
})
