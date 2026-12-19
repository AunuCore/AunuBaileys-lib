// fix1408 (HB-1018 addendum 119): two receive-path
// error-text caps were raw slices — messages
// safeErrorMessage at 512 and iq sanitizeErrorText at 256 —
// an astral character straddling the cap halved into a lone
// surrogate the KernelError sanitizer echoed as U+FFFD.
// Both caps now use the kernel well-formed renderer.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { assertIqOk, stanzaErrorOf } from '../dist/esm/services/iq.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ASTRAL = '\u{1F600}'

const signal = {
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
	registrationId: async () => 4242,
	peerSessionInfo: async () => ({ baseKey: 'AAAA' })
}

test('fix1408: the messages error-text cap drops a straddling astral character whole', async () => {
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: () => {
			throw new Error(`${'a'.repeat(511)}${ASTRAL}${'b'.repeat(32)}`)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: () => () => {},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const svc = new MessagesService(port, new TypedBus(), { sleep: async () => {}, now: () => 1_700_000_000_000 })
	svc.start()
	try {
		await assert.rejects(svc.send('628222@s.whatsapp.net', { text: 'hi' }), (err) => {
			assert.equal(err.code, 'transport/send-failed')
			assert.equal(err.context?.cause, 'a'.repeat(511), 'the dangling high surrogate is dropped, not replaced')
			assert.ok(!err.message.includes('�'))
			return true
		})
	} finally {
		svc.dispose()
	}
})

test('fix1408: the iq stanza error-text cap drops a straddling astral character whole', () => {
	const stanza = {
		tag: 'iq',
		attrs: { type: 'error' },
		content: [{ tag: 'error', attrs: { code: '500', text: `${'a'.repeat(255)}${ASTRAL}${'b'.repeat(16)}` } }]
	}
	const info = stanzaErrorOf(stanza)
	assert.equal(info?.text, 'a'.repeat(255), 'the dangling high surrogate is dropped, not replaced')
	assert.throws(
		() => assertIqOk(stanza, 'probe'),
		(err) => {
			assert.equal(err.context?.stanzaText, 'a'.repeat(255))
			assert.ok(!err.message.includes('�'))
			return true
		}
	)
})

test('fix1408 control: pairs fully inside the caps survive', () => {
	const stanza = {
		tag: 'iq',
		attrs: { type: 'error' },
		content: [{ tag: 'error', attrs: { code: '500', text: `${'a'.repeat(254)}${ASTRAL}${'b'.repeat(16)}` } }]
	}
	assert.equal(stanzaErrorOf(stanza)?.text, `${'a'.repeat(254)}${ASTRAL}`)
})
