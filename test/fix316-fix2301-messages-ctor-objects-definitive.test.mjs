// fix2301 (HB-975 addendum 102): a lawful constructor
// object (port, bus, identity, signal, store or
// historySyncProcessor) carrying a definitive refusal
// field was accepted and used by the receive path. Each
// now refuses messages/invalid-input at construction, the
// error-only verdict; empty refusal fields stay lawful.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const refused = (value, refusal) => Object.assign(value, refusal)
const invalidInput = (err) => err && err.code === 'messages/invalid-input'
const REFUSALS = [{ error: 'slot failed' }, { acknowledged: false }, { errors: [{ message: 'slot failed' }] }]
const EMPTY_REFUSALS = [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }, { error: [] }]

const makeParts = () => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([0x0a, 0]),
		decryptFromGroup: async () => new Uint8Array([0x0a, 0]),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined,
		loadMessageSecret: async () => undefined,
		rememberMessageSecret: async () => {},
		forgetMessageSecret: async () => {}
	}
	const identity = { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false }
	const store = { upsert: async () => {}, get: async () => undefined, getInbound: async () => undefined }
	const history = { handleNotification: async () => {} }
	const port = {
		signal,
		identity,
		onNode: () => () => {},
		creds: () => ({ me: { id: ME } }),
		sendNode: () => {},
		sendNodeTracked: async () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		noteAppStateSyncKeyShare: async () => {},
		noteHistorySyncCommitted: () => {},
		onAppStateKeyRequest: () => () => {},
		buildTcTokenNode: async () => undefined,
		issueTcTokenIfNeeded: async () => {}
	}
	const bus = { on: () => () => {}, emit: () => {} }
	const options = {
		store,
		historySyncProcessor: history,
		now: () => 1700000000000,
		sleep: async () => {},
		botMessageSecret: async () => undefined,
		deviceRoster: async () => [],
		groupParticipants: async () => []
	}
	return { signal, identity, store, history, port, bus, options }
}

const build = (parts) => new MessagesService(parts.port, parts.bus, parts.options)

const SLOTS = [
	['port object', (p, refusal) => { p.port = refused(p.port, refusal) }],
	['bus object', (p, refusal) => { p.bus = refused(p.bus, refusal) }],
	['identity object', (p, refusal) => { p.identity = refused(p.identity, refusal)
		p.port.identity = p.identity }],
	['signal object', (p, refusal) => { p.signal = refused(p.signal, refusal)
		p.port.signal = p.signal }],
	['store object', (p, refusal) => { p.store = refused(p.store, refusal)
		p.options.store = p.store }],
	['historySyncProcessor object', (p, refusal) => { p.history = refused(p.history, refusal)
		p.options.historySyncProcessor = p.history }]
]

test('fix2301 control: clean and empty-refusal slots construct', () => {
	for (const refusal of EMPTY_REFUSALS) {
		const parts = makeParts()
		for (const [, mutate] of SLOTS) {
			mutate(parts, refusal)
		}

		const svc = build(parts)
		assert.ok(svc)
		svc.dispose()
	}
})

for (const [index, [label, mutate]] of SLOTS.entries()) {
	test(`fix2301: a definitive ${label} refuses construction`, () => {
		const parts = makeParts()
		mutate(parts, REFUSALS[index % REFUSALS.length])
		assert.throws(() => build(parts), invalidInput)
	})
}

test('fix2301 contrast: an error-only port or store keeps the invalid-input verdict', () => {
	const a = makeParts()
	a.port = { error: 'port failed' }
	assert.throws(() => build(a), invalidInput)
	const b = makeParts()
	b.options.store = { error: 'store failed' }
	assert.throws(() => build(b), invalidInput)
})
