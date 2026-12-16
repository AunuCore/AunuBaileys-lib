// fix323-client-handler-failure-ack.test.mjs — HB-1035 addendum 17.
//
// A stanza handler that threw or rejected still drew the core ack:
// the rejection was swallowed into a fulfilled settlement and the
// ack verdict only knew ACK_DECLINED, so the server never
// redelivered a stanza nobody had committed, and the failure left
// no trace (invariant C: a receipt must not precede a failed
// commit, and dead-letter paths must be observable). A throw or
// rejection now declines the ack exactly like an ACK_DECLINED
// resolution, and every handler failure is reported on the
// 'stanza-handler-error' event with its structured code.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { ACK_DECLINED, createClient } from '../dist/esm/client/index.js'
import { SessionError } from '../dist/esm/kernel/errors.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const waitFor = async (predicate, label, timeoutMs = 8000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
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
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

const rigScript = (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id) {
		return undefined
	}

	const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
	if (child === 'digest') {
		return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
	}

	if (child === 'count') {
		return replyIq(node, [{ tag: 'count', attrs: { value: '50' } }])
	}

	if (child === 'props') {
		return replyIq(node, [{ tag: 'props', attrs: { hash: 'hash-1' } }])
	}

	return replyIq(node)
}

const startRegistered = async () => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	return { rig, client }
}

const pushMessage = async (rig, id) => {
	await pushNode(rig, {
		tag: 'message',
		attrs: { id, from: '6212345@s.whatsapp.net', type: 'chat' },
		content: []
	})
}


const pushNode = async (rig, node) => {
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode(node)
			return
		} catch (err) {
			if (Date.now() > deadline) {
				throw err
			}

			await sleep(20)
		}
	}
}

const ackFor = (rig, id) => rig.receivedNodes.some((node) => node.tag === 'ack' && node.attrs?.id === id)

test('HB-1035 add. 17: a synchronously throwing handler declines the ack and reports the failure', async () => {
	const { rig, client } = await startRegistered()
	try {
		const errors = []
		client.events.on('stanza-handler-error', (payload) => errors.push(payload))
		client.session.onNode('message', (node) => {
			if (node.attrs?.id === 'M-THROW') {
				throw new Error('handler boom')
			}
		})
		await pushMessage(rig, 'M-THROW')
		await waitFor(() => errors.length >= 1, 'the handler failure is reported')
		await sleep(200)
		assert.equal(ackFor(rig, 'M-THROW'), false, 'a stanza whose handler threw is not acked as committed')
		assert.deepEqual(errors[0], { tag: 'message', code: 'session/handler-failed' })
		// Control: a handler that commits normally still draws its ack.
		await pushMessage(rig, 'M-OK')
		await waitFor(() => ackFor(rig, 'M-OK'), 'the committed stanza is acked')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add. 17: a rejecting handler declines the ack and reports its structured code', async () => {
	const { rig, client } = await startRegistered()
	try {
		const errors = []
		client.events.on('stanza-handler-error', (payload) => errors.push(payload))
		client.session.onNode('message', async (node) => {
			if (node.attrs?.id === 'M-REJECT') {
				throw new SessionError('handler-boom', 'the commit failed')
			}
		})
		await pushMessage(rig, 'M-REJECT')
		await waitFor(() => errors.length >= 1, 'the rejection is reported')
		await sleep(200)
		assert.equal(ackFor(rig, 'M-REJECT'), false, 'a stanza whose handler rejected is not acked as committed')
		assert.deepEqual(errors[0], { tag: 'message', code: 'session/handler-boom' })
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add. 17 control: an ACK_DECLINED resolution declines without an error report', async () => {
	const { rig, client } = await startRegistered()
	try {
		const errors = []
		client.events.on('stanza-handler-error', (payload) => errors.push(payload))
		client.session.onNode('message', async () => ACK_DECLINED)
		await pushMessage(rig, 'M-DECLINED')
		await sleep(300)
		assert.equal(ackFor(rig, 'M-DECLINED'), false)
		assert.deepEqual(errors, [], 'a deliberate decline is not a handler failure')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add. 17: a failure on a non-ackable tag is reported and the receive loop continues', async () => {
	const { rig, client } = await startRegistered()
	try {
		const errors = []
		client.events.on('stanza-handler-error', (payload) => errors.push(payload))
		client.session.onNode('presence', () => {
			throw new Error('presence boom')
		})
		client.session.onNode('message', () => {})
		await pushNode(rig, { tag: 'presence', attrs: { from: '6212345@s.whatsapp.net' } })
		await waitFor(() => errors.length >= 1, 'the presence failure is reported')
		assert.deepEqual(errors[0], { tag: 'presence', code: 'session/handler-failed' })
		await pushMessage(rig, 'M-AFTER')
		await waitFor(() => ackFor(rig, 'M-AFTER'), 'the next stanza still routes and acks')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
