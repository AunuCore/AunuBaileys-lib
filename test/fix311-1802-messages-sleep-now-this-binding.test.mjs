// fix311-1802 — HB-775 addendum 6: MessagesService snapshotted
// the host sleep/now callbacks without binding, so method-style
// options ran with the service as `this` and their state
// accumulated where the host could never read it. The callbacks
// now bind to the options object. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

test('fix1802: method-style sleep/now run with the options object as this', async () => {
	let encryptAttempts = 0
	const signal = {
		encryptForPeer: async (_slot, pt) => {
			encryptAttempts += 1
			if (encryptAttempts === 1) throw new SignalError('encrypt-failed', 'transient stall')
			return { kind: 'msg', body: pt }
		},
		encryptForGroup: async (_g, pt) => pt,
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => { throw new SignalError('no-session', 'unused') },
		decryptFromGroup: async () => { throw new SignalError('no-sender-key', 'unused') },
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const handlers = new Map()
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const options = {
		now() {
			this.nows = (this.nows ?? 0) + 1
			return 1700000000000
		},
		async sleep() {
			this.sleeps = (this.sleeps ?? 0) + 1
		}
	}
	const service = new MessagesService(port, new TypedBus(), options)
	service.start()
	try {
		const sent = await service.send(PEER, { text: 'halo' })
		assert.ok(sent.id, 'the send recovers through the retry backoff')
		assert.ok(options.sleeps >= 1, `the backoff sleep state landed on options, saw ${options.sleeps}`)
		assert.ok(options.nows >= 1, `the clock state landed on options, saw ${options.nows}`)
	} finally {
		service.dispose()
	}
})
