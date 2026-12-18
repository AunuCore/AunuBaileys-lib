// fix329-bundle-fetch-session-transient.test.mjs —
// batch 3.0.29 item 50 (HB-1056 addendum 5, fix1317): a
// bundle fetch failing with the client's own session codes
// (query-timeout / not-open / send-failed) was classified
// permanent and dead-lettered as messages/no-session on
// attempt 1, while the same timeout answering through the
// fetch bound (or a transport failure) retried inside the
// send budget. The enumerated session codes now take the
// transient verdict; a server iq/error answer stays
// permanent.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SessionError, SignalError, TransportError } from '../dist/esm/kernel/errors.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'

const noSessionSignal = () => ({
	encryptForPeer: async () => {
		throw new SignalError('encrypt-failed', 'No session record for peer')
	},
	encryptForGroup: async () => new Uint8Array([1]),
	createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
	processPeerBundle: async () => {},
	decryptFromPeer: async () => new Uint8Array([1]),
	decryptFromGroup: async () => new Uint8Array([1]),
	processGroupDistribution: async () => {},
	resetPeer: async () => {},
	ownPreKeyBundle: async () => ({}),
	identityKeyPair: async () => ({}),
	registrationId: async () => 1,
	peerSessionInfo: async () => undefined
})

const run = async (queryImpl) => {
	const bus = new TypedBus()
	const handlers = new Map()
	const port = {
		signal: noSessionSignal(),
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: () => {},
		query: queryImpl,
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	try {
		await svc.send(PEER, { text: 'halo' })
	} catch {
		// the dead letter carries the verdict
	}
	const dl = svc.deadLetters()
	const outcome = { attempts: dl[0]?.attempts ?? 0, code: dl[0]?.errorCode ?? 'none', count: dl.length }
	svc.dispose()
	return outcome
}

test('fix1317: session/query-timeout bundle failures retry inside the send budget', async () => {
	const outcome = await run(async () => {
		throw new SessionError('query-timeout', 'query received no response')
	})
	assert.equal(outcome.count, 1)
	assert.ok(outcome.attempts > 1, `a session query timeout must retry, not dead-letter on attempt 1 (attempts=${outcome.attempts})`)
})

test('fix1317: session/not-open and session/send-failed bundle failures retry the same way', async () => {
	for (const code of ['not-open', 'send-failed']) {
		const outcome = await run(async () => {
			throw new SessionError(code, `session ${code}`)
		})
		assert.ok(outcome.attempts > 1, `session/${code} must retry (attempts=${outcome.attempts})`)
	}
})

test('fix1317 control: a transport failure keeps the transient verdict', async () => {
	const outcome = await run(async () => {
		throw new TransportError('closed', 'transport closed')
	})
	assert.ok(outcome.attempts > 1)
})

test('fix1317 control: a permanent server iq/error answer stays permanent on attempt 1', async () => {
	const outcome = await run(async () => ({
		tag: 'iq',
		attrs: { type: 'error' },
		content: [{ tag: 'error', attrs: { code: '404', text: 'item-not-found' } }]
	}))
	assert.equal(outcome.attempts, 1, 'a permanent server answer with no usable bundle is permanent')
})
