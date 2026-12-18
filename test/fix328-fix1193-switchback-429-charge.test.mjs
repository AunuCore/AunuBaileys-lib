// fix328-fix1193 — HB-609 addendum 120: a pairingState
// listener switching the channel back to scan during
// requestPairingCode left every 429 uncharged (attempts
// stayed 0, the machine never reached failed), while the
// no-listener control charged each failure. The failure
// originated from a code-channel attempt that was spent
// against the server, so it charges whichever awaiting
// channel the machine sits in when it lands.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const unregisteredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242
	}
}

const makeStore = () => {
	const store = {
		saved: undefined,
		load: async () => store.saved,
		save: async (creds) => {
			store.saved = creds
		},
		clear: async () => {
			store.saved = undefined
		}
	}
	return store
}

const rateLimitedScript = (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id) {
		return undefined
	}

	const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
	if (child === 'link_code_companion_reg') {
		return {
			tag: 'iq',
			attrs: { id: node.attrs.id, type: 'error', from: '@s.whatsapp.net' },
			content: [{ tag: 'error', attrs: { code: '429', text: 'rate-overlimit' } }]
		}
	}

	return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
}

const isCode = (code) => (err) => err !== null && typeof err === 'object' && err.code === code

const run429Loop = async (withSwitchBack) => {
	const rig = await startFakeServer({ script: rateLimitedScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: makeStore(),
		initialCreds: unregisteredRaw(),
		reconnect: { enabled: false }
	})
	try {
		if (withSwitchBack) {
			client.events.on('pairingState', (payload) => {
				if (payload.to === 'awaiting-code') {
					client.switchPairingChannel('scan')
				}
			})
		}

		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		for (let attempt = 0; attempt < 8 && client.session.state() !== 'failed'; attempt += 1) {
			await assert.rejects(() => client.requestPairingCode('628123456789'), isCode('session/rate-limited'))
			await sleep(10)
		}

		return client.session.state()
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
}

test('HB-609 add. 120: switch-back 429 failures charge the attempt budget to failed', async () => {
	const state = await run429Loop(true)
	assert.equal(state, 'failed', 'repeated switch-back 429s exhausted the budget instead of charging nothing')
})

test('HB-609 add. 120 control: plain 429 failures charge the attempt budget to failed', async () => {
	const state = await run429Loop(false)
	assert.equal(state, 'failed')
})
