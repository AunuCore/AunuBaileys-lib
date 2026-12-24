// fix2304 (HB-789 addendum 5): a lawful signal receive
// or retry function (decryptFromPeer, decryptFromGroup,
// processGroupDistribution, resetPeer, processPeerBundle,
// peerSessionInfo, loadMessageSecret,
// rememberMessageSecret or forgetMessageSecret) carrying
// a definitive refusal field was accepted and decryption
// really ran. Each now refuses messages/invalid-input at
// construction, the error-only verdict; empty refusal
// fields stay lawful. Fully offline.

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
	['signal decryptFromPeer', (p, refusal) => { p.signal.decryptFromPeer = refused(p.signal.decryptFromPeer, refusal) }],
	['signal decryptFromGroup', (p, refusal) => { p.signal.decryptFromGroup = refused(p.signal.decryptFromGroup, refusal) }],
	['signal processGroupDistribution', (p, refusal) => { p.signal.processGroupDistribution = refused(p.signal.processGroupDistribution, refusal) }],
	['signal resetPeer', (p, refusal) => { p.signal.resetPeer = refused(p.signal.resetPeer, refusal) }],
	['signal processPeerBundle', (p, refusal) => { p.signal.processPeerBundle = refused(p.signal.processPeerBundle, refusal) }],
	['signal peerSessionInfo', (p, refusal) => { p.signal.peerSessionInfo = refused(p.signal.peerSessionInfo, refusal) }],
	['signal loadMessageSecret', (p, refusal) => { p.signal.loadMessageSecret = refused(p.signal.loadMessageSecret, refusal) }],
	['signal rememberMessageSecret', (p, refusal) => { p.signal.rememberMessageSecret = refused(p.signal.rememberMessageSecret, refusal) }],
	['signal forgetMessageSecret', (p, refusal) => { p.signal.forgetMessageSecret = refused(p.signal.forgetMessageSecret, refusal) }]
]

test('fix2304 control: clean and empty-refusal slots construct', () => {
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
	test(`fix2304: a definitive ${label} refuses construction`, () => {
		const parts = makeParts()
		mutate(parts, REFUSALS[index % REFUSALS.length])
		assert.throws(() => build(parts), invalidInput)
	})
}

test('fix2304 contrast: an error-only decryptFromPeer keeps the invalid-input verdict', () => {
	const a = makeParts()
	a.signal.decryptFromPeer = { error: 'decrypt failed' }
	assert.throws(() => build(a), invalidInput)
})
