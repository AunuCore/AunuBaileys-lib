// fix1393 (HB-1027 addendum 11): a throwing identity-map
// pnFor was misdiagnosed twice over. In assertAddressable it
// took the options-read catch and surfaced as
// content/invalid-options; in the send widening lock (and
// addressFormsOf) it aborted the shared try around both
// lookups, so lidFor never ran and one peer took two locks.
// Each map call is now isolated: a failing call reads as
// "no known form" and the sibling call still runs.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { assertAddressable } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PN = '628222@s.whatsapp.net'
const LID = '628222@lid'

test('fix1393: a throwing pnFor degrades to no known alternate, not invalid-options', () => {
	const identity = {
		pnFor: () => {
			throw new Error('map boom')
		},
		lidFor: () => undefined
	}
	assert.throws(
		() => assertAddressable('interactive', LID, { identity }),
		(err) => err.code === 'content/address-held',
		'the address decision judges on what is known instead of blaming the options'
	)
})

test('fix1393 control: a working pnFor still rewrites, and a throwing options getter still refuses as invalid-options', () => {
	const identity = { pnFor: (jid) => (jid === LID ? PN : undefined), lidFor: () => undefined }
	const decision = assertAddressable('interactive', LID, { identity })
	assert.equal(decision.address, PN)

	const badOptions = {}
	Object.defineProperty(badOptions, 'identity', {
		get() {
			throw new Error('getter boom')
		}
	})
	assert.throws(() => assertAddressable('interactive', LID, badOptions), (err) => err.code === 'content/invalid-options')
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 40))

test('fix1393: a throwing pnFor does not split the widening lock — the LID send waits for the PN send', async () => {
	let releaseEncrypt
	const encryptGate = new Promise((resolve) => {
		releaseEncrypt = resolve
	})
	let encryptCalls = 0
	const signal = {
		encryptForPeer: async () => {
			encryptCalls += 1
			if (encryptCalls === 1) {
				await encryptGate
			}
			return { kind: 'msg', body: new Uint8Array([1]) }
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
		registrationId: async () => 4242,
		peerSessionInfo: async () => ({ baseKey: 'AAAA' })
	}
	const port = {
		signal,
		identity: {
			pnFor: () => {
				throw new Error('map boom')
			},
			lidFor: (jid) => (jid === PN ? LID : undefined),
			linkAltClaim: () => false
		},
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: () => () => {},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const svc = new MessagesService(port, new TypedBus(), { sleep: async () => {}, now: () => 1_700_000_000_000 })
	svc.start()
	try {
		const first = svc.send(PN, { text: 'one' })
		await settle()
		let secondSettled = false
		const second = svc.send(LID, { text: 'two' }).then(
			() => {
				secondSettled = true
			},
			() => {
				secondSettled = true
			}
		)
		await settle()
		assert.equal(secondSettled, false, 'the LID send waits on the lock the PN send holds (lidFor widened it despite the pnFor throw)')
		releaseEncrypt()
		await first
		await second
		assert.equal(secondSettled, true)
	} finally {
		svc.dispose()
	}
})
