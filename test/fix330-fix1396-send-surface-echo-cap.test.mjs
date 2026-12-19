// fix1396 (HB-982 addendum 178): send-surface refusals
// echoed refused values whole — the SendQueue option
// sanitizers carried an uncapped safeStringify in their
// contexts, and fetchPeerBundle echoed the refused chatId
// whole. The echoes are now capped at 512 well-formed
// code units.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'

const LONG = 'k'.repeat(100_000)
const LONG_JID = `${'1'.repeat(100_000)}@s.whatsapp.net`

const capture = (fn) => {
	try {
		fn()
	} catch (err) {
		return err
	}
	throw new Error('expected a throw')
}
const captureAsync = async (fn) => {
	try {
		await fn()
	} catch (err) {
		return err
	}
	throw new Error('expected a throw')
}

const assertContextCapped = (err, label) => {
	assert.ok(err.message.length <= 800, `${label}: message capped (got ${err.message.length})`)
	for (const [name, value] of Object.entries(err.context ?? {})) {
		if (typeof value === 'string') {
			assert.ok(value.length <= 512, `${label}: context ${name} capped at 512 (got ${value.length})`)
		}
	}
}

test('fix1396: SendQueue option refusals cap their context echoes', () => {
	const port = async () => ({})
	assertContextCapped(capture(() => new SendQueue(port, { minDelayMs: LONG })), 'minDelayMs')
	assertContextCapped(capture(() => new SendQueue(port, { maxPerMinute: LONG })), 'maxPerMinute')
	assertContextCapped(capture(() => new SendQueue(port, { portTimeoutMs: LONG })), 'portTimeoutMs')
	assertContextCapped(capture(() => new SendQueue(port, { maxQueueSize: LONG })), 'maxQueueSize')
	assertContextCapped(capture(() => new SendQueue(port, { maxQueueBytes: LONG })), 'maxQueueBytes')
})

test('fix1396: fetchPeerBundle caps the refused chatId echo', async () => {
	const port = {
		signal: {
			encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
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
		},
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: () => {},
		onNode: () => () => {},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const svc = new MessagesService(port, new TypedBus(), { sleep: async () => {}, now: () => 1_700_000_000_000 })
	svc.start()
	try {
		const err = await captureAsync(() => svc.fetchPeerBundle(LONG_JID))
		assertContextCapped(err, 'fetchPeerBundle')
		assert.ok(!err.message.includes(LONG_JID), 'the whole chatId does not ride into the message')
	} finally {
		svc.dispose()
	}
})

test('fix1396 control: a short refused value still echoes verbatim', () => {
	const err = capture(() => new SendQueue(async () => ({}), { maxPerMinute: 'many' }))
	assert.equal(err.context?.maxPerMinute, 'many')
})
