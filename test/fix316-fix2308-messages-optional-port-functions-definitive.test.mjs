// fix2308 (HB-975 addendum 104): a lawful optional port
// function (query, sendNodeTracked,
// noteAppStateSyncKeyShare, noteHistorySyncCommitted,
// onAppStateKeyRequest, buildTcTokenNode or
// issueTcTokenIfNeeded) carrying a definitive refusal
// field was accepted and used. Each now refuses
// messages/invalid-input at construction, the error-only
// verdict; empty refusal fields stay lawful. Fully
// offline.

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
	['port query', (p, refusal) => { p.port.query = refused(p.port.query, refusal) }],
	['port sendNodeTracked', (p, refusal) => { p.port.sendNodeTracked = refused(p.port.sendNodeTracked, refusal) }],
	['port noteAppStateSyncKeyShare', (p, refusal) => { p.port.noteAppStateSyncKeyShare = refused(p.port.noteAppStateSyncKeyShare, refusal) }],
	['port noteHistorySyncCommitted', (p, refusal) => { p.port.noteHistorySyncCommitted = refused(p.port.noteHistorySyncCommitted, refusal) }],
	['port onAppStateKeyRequest', (p, refusal) => { p.port.onAppStateKeyRequest = refused(p.port.onAppStateKeyRequest, refusal) }],
	['port buildTcTokenNode', (p, refusal) => { p.port.buildTcTokenNode = refused(p.port.buildTcTokenNode, refusal) }],
	['port issueTcTokenIfNeeded', (p, refusal) => { p.port.issueTcTokenIfNeeded = refused(p.port.issueTcTokenIfNeeded, refusal) }]
]

test('fix2308 control: clean and empty-refusal slots construct', () => {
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
	test(`fix2308: a definitive ${label} refuses construction`, () => {
		const parts = makeParts()
		mutate(parts, REFUSALS[index % REFUSALS.length])
		assert.throws(() => build(parts), invalidInput)
	})
}

test('fix2308 contrast: an error-only port query keeps the invalid-input verdict', () => {
	const a = makeParts()
	a.port.query = { error: 'query failed' }
	assert.throws(() => build(a), invalidInput)
})
