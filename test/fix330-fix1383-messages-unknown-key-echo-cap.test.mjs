// fix1383 (HB-982 addendum 175): the MessagesService
// unknown-key refusal and the content root-key refusal
// interpolated the refused key whole into the error message
// and its `key:` context — a 100.000-char host key became a
// 100.000-char error. The echo is now capped at 512
// well-formed code units on both surfaces (and the identical
// shape/theme/attribution siblings in message-proto).

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const LONG_KEY = 'k'.repeat(100_000)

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

const assertCapped = (err, label) => {
	assert.ok(err.message.length <= 700, `${label}: message capped (got ${err.message.length})`)
	assert.ok(!err.message.includes(LONG_KEY), `${label}: the whole key does not ride into the message`)
	const ctxKey = err.context?.key
	assert.equal(typeof ctxKey, 'string', `${label}: context carries the key echo`)
	assert.ok(ctxKey.length <= 512, `${label}: context key capped at 512 (got ${ctxKey.length})`)
	assert.ok(err.message.includes(ctxKey), `${label}: message and context echo the same capped key`)
}

const makePort = () => ({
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
})

test('fix1383: MessagesService options refusal caps the key echo', () => {
	const err = capture(() => new MessagesService(makePort(), new TypedBus(), { [LONG_KEY]: true }))
	assertCapped(err, 'service options')
})

test('fix1383: send options refusal caps the key echo', async () => {
	const svc = new MessagesService(makePort(), new TypedBus(), { sleep: async () => {}, now: () => 1_700_000_000_000 })
	svc.start()
	try {
		const err = await captureAsync(() => svc.send('628123@s.whatsapp.net', { text: 'hi' }, { [LONG_KEY]: true }))
		assertCapped(err, 'send options')
	} finally {
		svc.dispose()
	}
})

test('fix1383: content root-key refusal caps the key echo', () => {
	const err = capture(() => buildMessageProto({ text: 'hi', [LONG_KEY]: true }))
	assertCapped(err, 'content root key')
})

test('fix1383: content shape-key refusal caps the key echo', () => {
	const err = capture(() => buildMessageProto({ location: { latitude: 1, longitude: 2, [LONG_KEY]: true } }))
	assertCapped(err, 'content shape key')
})

test('fix1383 control: a short unknown key still echoes verbatim', () => {
	const err = capture(() => buildMessageProto({ text: 'hi', typoKey: true }))
	assert.ok(err.message.includes('typoKey'))
	assert.equal(err.context?.key, 'typoKey')
})
