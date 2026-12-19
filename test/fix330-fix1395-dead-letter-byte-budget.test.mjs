// fix1395 (HB-795 addendum 82): the dead-letter list
// bounded only its entry count (500) — each entry snapshots
// its content, so 500 maximal snapshots retained far past
// any sane aggregate. The list now carries a 16 MiB
// aggregate byte budget: oldest entries evict (through the
// existing dead-letter-evicted event) until both bounds
// hold, the newest always retained.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'

const makeService = () => {
	const signal = {
		encryptForPeer: async () => {
			throw new SignalError('corrupt-session', 'stub: session record is corrupt')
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
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: () => () => {},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const bus = new TypedBus()
	const evicted = []
	bus.on('messages.dead-letter-evicted', (payload) => evicted.push(payload))
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1_700_000_000_000 })
	svc.start()
	return { svc, evicted }
}

test('fix1395: maximal dead letters evict oldest-first past the 16 MiB aggregate budget', async () => {
	const { svc, evicted } = makeService()
	try {
		const big = 'x'.repeat(262_144)
		for (let i = 0; i < 70; i += 1) {
			await assert.rejects(svc.send(PEER, { text: big }))
		}
		const retained = svc.deadLetters()
		assert.ok(retained.length < 70, `the byte budget evicted entries the count cap alone would keep (retained ${retained.length})`)
		assert.ok(evicted.length >= 6, 'evictions are observable through the existing event')
		const retainedChars = retained.reduce((sum, entry) => sum + (entry.content.text?.length ?? 0), 0)
		assert.ok(retainedChars <= 16 * 1024 * 1024, `retained snapshot text stays within the budget (${retainedChars})`)
		assert.equal(retained.at(-1).content.text.length, 262_144, 'the newest entry is always retained whole')
	} finally {
		svc.dispose()
	}
})

test('fix1395 control: small dead letters are retained by count alone', async () => {
	const { svc, evicted } = makeService()
	try {
		for (let i = 0; i < 5; i += 1) {
			await assert.rejects(svc.send(PEER, { text: 'halo' }))
		}
		assert.equal(svc.deadLetters().length, 5)
		assert.equal(evicted.length, 0)
	} finally {
		svc.dispose()
	}
})
