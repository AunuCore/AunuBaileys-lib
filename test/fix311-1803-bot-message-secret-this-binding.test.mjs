// fix311-1803 — HB-775 addendum 7: the botMessageSecret resolver
// was snapshotted without binding, so a method-style resolver ran
// with the service as `this` and its rotation/cache state on the
// options object never moved. It now binds to options. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const BOT = '628999@s.whatsapp.net'
const SECRET = new Uint8Array(32).fill(7)

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i += 1) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}

test('fix1803: a method-style botMessageSecret resolver runs with options as this', async () => {
	const signal = {
		encryptForPeer: async () => { throw new SignalError('unexpected', 'unused') },
		encryptForGroup: async () => { throw new SignalError('unexpected', 'unused') },
		createGroupSession: async () => { throw new SignalError('unexpected', 'unused') },
		processPeerBundle: async () => {},
		decryptFromPeer: async () => { throw new SignalError('unexpected', 'unused') },
		decryptFromGroup: async () => { throw new SignalError('unexpected', 'unused') },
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
	const bus = new TypedBus()
	const seen = []
	bus.on('messages.meta-ai', (payload) => seen.push(payload))
	const options = {
		sleep: async () => {},
		botMessageSecret() {
			this.calls = (this.calls ?? 0) + 1
			return SECRET
		}
	}
	const service = new MessagesService(port, bus, options)
	service.start()
	try {
		const encrypted = encryptMsmsgBotMessage({
			plaintext: buildMessageProto({ text: 'halo dari bot' }),
			secret: SECRET,
			iv: new Uint8Array(12).fill(3),
			messageId: 'BOT1803',
			targetJid: ME
		})
		for (const handler of [...(handlers.get('message') ?? [])]) {
			handler({ tag: 'message', attrs: { from: BOT, id: 'BOT1803' }, content: [{ tag: 'msmsg', attrs: {}, content: encrypted }] })
		}
		await waitFor(() => seen.length === 1, 'messages.meta-ai event')
		assert.ok(options.calls >= 1, `the resolver state landed on options, saw ${options.calls}`)
	} finally {
		service.dispose()
	}
})
