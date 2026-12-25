// fix2584 (HB-676 addendum 289): a lawful connect ack
// inside a Promise carrying a definitive field was read as
// connected and the handshake flight went out, because only
// the settled ack was judged, never the Promise container
// adoption discards. The container now takes the same
// connect-failed verdict as the error-only ack, with no
// frame sent. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'

const withKeepalive = async (body) => {
	const keepalive = setInterval(() => {}, 500)
	try {
		await body()
	} finally {
		clearInterval(keepalive)
	}
}

const registeredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const makeClient = (connectAck) => {
	const rootPair = generateX25519KeyPair()
	const rig = { connects: 0, sends: 0 }
	const transport = {
		state: 'idle',
		connect() {
			rig.connects += 1
			this.state = 'open'
			return connectAck()
		},
		send() {
			rig.sends += 1
			throw new Error('handshake flight reached the transport')
		},
		close() {
			this.state = 'closed'
		},
		dispose() {
			this.state = 'closed'
		},
		onData() {
			return () => {}
		},
		onClose() {
			return () => {}
		},
		onError() {
			return () => {}
		}
	}
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: () => transport,
		reconnect: { enabled: false },
		initialCreds: registeredRaw()
	})
	return { client, rig }
}

const SPELLINGS = [
	['error', { error: 'not connected' }],
	['errors', { errors: [{ message: 'not connected' }] }],
	['acknowledged-false', { acknowledged: false }]
]
const definitivePromise = (value, fields) => Object.assign(Promise.resolve(value), fields)

for (const [label, fields] of SPELLINGS) {
	test(`fix2584: a connect ack in a definitive ${label} Promise refuses connect-failed, no frame sent`, async () => {
		await withKeepalive(async () => {
			const { client, rig } = makeClient(() => definitivePromise({}, fields))
			try {
				await assert.rejects(client.connect(), (err) => err?.code === 'session/connect-failed')
				assert.equal(rig.connects, 1)
				assert.equal(rig.sends, 0, 'no handshake flight was sent')
			} finally {
				await client.end().catch(() => {})
			}
		})
	})
}

test('fix2584 control: a plain Promise connect ack proceeds to the handshake flight', async () => {
	await withKeepalive(async () => {
		const { client, rig } = makeClient(async () => ({}))
		try {
			await assert.rejects(client.connect(), (err) => err?.code === 'session/handshake-send-failed')
			assert.equal(rig.sends, 1, 'the handshake flight was attempted')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix2584 control: empty definitive fields on the Promise stay lawful', async () => {
	await withKeepalive(async () => {
		const { client, rig } = makeClient(() =>
			definitivePromise({}, { error: 0, errors: [], acknowledged: true })
		)
		try {
			await assert.rejects(client.connect(), (err) => err?.code === 'session/handshake-send-failed')
			assert.equal(rig.sends, 1, 'the handshake flight was attempted')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix2584 control: an empty-string error on the Promise stays lawful', async () => {
	await withKeepalive(async () => {
		const { client, rig } = makeClient(() => definitivePromise({}, { error: '' }))
		try {
			await assert.rejects(client.connect(), (err) => err?.code === 'session/handshake-send-failed')
			assert.equal(rig.sends, 1, 'the handshake flight was attempted')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix2584 contrast: an error-only ack keeps connect-failed, no frame sent', async () => {
	await withKeepalive(async () => {
		const { client, rig } = makeClient(async () => ({ error: 'not connected' }))
		try {
			await assert.rejects(client.connect(), (err) => err?.code === 'session/connect-failed')
			assert.equal(rig.sends, 0, 'no handshake flight was sent')
		} finally {
			await client.end().catch(() => {})
		}
	})
})
