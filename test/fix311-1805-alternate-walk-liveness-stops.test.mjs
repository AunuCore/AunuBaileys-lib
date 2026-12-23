// fix311-1805 — HB-549 addendum 24: a liveness failure
// (signal/lock-timeout) on an alternate-form candidate was
// recorded and the walk continued, so a later legacy success
// committed the stanza and swallowed the verdict — while the
// timed-out operation may still consume that slot's material.
// Liveness now stops the walk, mirroring the raw-form arms.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const LID = '999888@lid'
const err = (suffix) => new SignalError(suffix, suffix, {})

const run = async (alternateVerdict) => {
	const tried = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async (slot) => {
			tried.push(slot)
			if (slot === '628222.1') return buildMessageProto({ text: 'halo' })
			if (slot === 'lid-999888.0') throw err(alternateVerdict)
			throw err('no-session')
		},
		decryptFromGroup: async () => { throw err('no-sender-key') },
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	const handlers = new Map()
	const port = {
		signal,
		identity: {
			pnFor: (jid) => (jid.endsWith('@lid') ? PEER : undefined),
			lidFor: (jid) => (jid === PEER ? LID : undefined),
			linkAltClaim: () => false
		},
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const service = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	service.start()
	try {
		const stanza = {
			tag: 'message',
			attrs: { from: PEER, id: `F1805-${alternateVerdict}`, type: 'text' },
			content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([3]) }]
		}
		for (const handler of [...(handlers.get('message') ?? [])]) await handler(stanza)
		return { upserts: events.upserts.length, tried, failures: events.decryptFailure.map((e) => e.code) }
	} finally {
		service.dispose()
	}
}

test('fix1805: alternate liveness stops the walk before the legacy slot', async () => {
	const treatment = await run('lock-timeout')
	assert.equal(treatment.upserts, 0, 'the stanza is not committed over a liveness verdict')
	assert.ok(!treatment.tried.includes('628222.1'), `the legacy slot is never tried, saw ${treatment.tried.join('|')}`)
	assert.deepEqual(treatment.failures, ['signal/lock-timeout'], 'the liveness verdict surfaces')
})

test('fix1805 control: a non-liveness alternate failure still recovers via legacy', async () => {
	const control = await run('no-session')
	assert.equal(control.upserts, 1, 'the legacy slot still recovers the message')
	assert.ok(control.tried.includes('628222.1'))
	assert.deepEqual(control.failures, [])
})
