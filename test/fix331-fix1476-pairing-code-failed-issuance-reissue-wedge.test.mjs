// fix1476 — HB-1028 addendum 4: a failed pairing-code
// issuance spent the attempt's reissue budget with no
// refund, so four failed issuances wedged the attempt
// (every later request refused challenge-reissue-
// exhausted with no query, and no reset edge reachable
// because the machine never charged). Post-gate
// failures that born no pending record now refund the
// issuance; the exhausted refusal itself charges the
// machine like the QR 408 edge; a window shift clears
// the reissue count with the attempts.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { PairingMachine } from '../dist/esm/kernel/session/index.js'
import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const PHONE = '6281234567890'

const isHello = (node) =>
	node.tag === 'iq' &&
	Array.isArray(node.content) &&
	node.content.some((child) => child.tag === 'link_code_companion_reg' && child.attrs?.stage === 'companion_hello')

const helloResult = (node, withRef = true) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' },
	content: [
		{
			tag: 'link_code_companion_reg',
			attrs: { stage: 'companion_hello' },
			content: withRef ? [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-pairing-01', 'utf-8') }] : []
		}
	]
})

const replyIq = (node) => ({ tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('no-ref refusals do not wedge the attempt: the fifth issuance still queries', async () => {
	let hellos = 0
	const rig = await startFakeServer({
		script: (node) => {
			if (isHello(node)) {
				hellos += 1
				return helloResult(node, hellos >= 5)
			}

			return node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined
		}
	})
	const client = createClient({ url: rig.url, certRootPublicKey: rig.rootPublicKey, certRootSerial: 0, reconnect: { enabled: false } })
	try {
		await client.connect()
		for (let i = 0; i < 4; i += 1) {
			await assert.rejects(() => client.requestPairingCode(PHONE), (err) => err?.code === 'session/pairing-no-ref')
		}

		const code = await client.requestPairingCode(PHONE)
		assert.equal(code.length, 8)
		assert.equal(hellos, 5)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('timed-out issuances refund: the fifth request still leaves the client', async () => {
	let hellos = 0
	const rig = await startFakeServer({
		script: (node) => {
			if (isHello(node)) {
				hellos += 1
				return hellos >= 5 ? helloResult(node) : undefined
			}

			return node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined
		}
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		reconnect: { enabled: false },
		pairingCodeTimeoutMs: 400
	})
	try {
		await client.connect()
		for (let i = 0; i < 4; i += 1) {
			await assert.rejects(() => client.requestPairingCode(PHONE))
		}

		const code = await client.requestPairingCode(PHONE)
		assert.equal(code.length, 8)
		assert.equal(hellos, 5)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('the exhausted refusal charges the machine attempt', async () => {
	let hellos = 0
	const rig = await startFakeServer({
		script: (node) => {
			if (isHello(node)) {
				hellos += 1
				return helloResult(node)
			}

			return node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined
		}
	})
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore(), { namespace: 'f1476' })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		reconnect: { enabled: false },
		credsStore: auth.credsStore
	})
	try {
		await client.connect()
		for (let i = 0; i < 4; i += 1) {
			await client.requestPairingCode(PHONE)
			assert.equal(await client.cancelPairingCode(), true)
		}

		await assert.rejects(
			() => client.requestPairingCode(PHONE),
			(err) => err?.code === 'session/challenge-reissue-exhausted'
		)
		assert.equal(hellos, 4, 'the exhausted refusal sent no query')
		await sleep(50)
		const window = await auth.credsStore.loadPairingWindow()
		assert.equal(window?.attempts, 1, 'the exhausted refusal charged one machine attempt')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
		auth.dispose()
	}
})

test('a window shift clears the reissue count with the attempts', () => {
	let nowMs = 1700000000000
	const machine = new PairingMachine({ now: () => nowMs, maxAttempts: 5 })
	machine.dispatch('begin')
	machine.dispatch('transport-open')
	machine.dispatch('handshake-done-code')
	machine.chargeAttempt()
	for (let i = 0; i < 4; i += 1) {
		machine.chargeChallengeReissue('code')
	}

	assert.throws(() => machine.chargeChallengeReissue('code'), (err) => err?.code === 'session/challenge-reissue-exhausted')
	nowMs += 600001
	assert.equal(machine.attempts, 0)
	assert.equal(machine.codeReissues, 0)
	for (let i = 0; i < 4; i += 1) {
		machine.chargeChallengeReissue('code')
	}

	assert.throws(() => machine.chargeChallengeReissue('code'), (err) => err?.code === 'session/challenge-reissue-exhausted')
})
