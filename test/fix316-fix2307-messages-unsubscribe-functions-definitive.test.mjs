// fix2307 (HB-899 addendum 22): a lawful unsubscribe
// function returned by onNode or bus.on carrying a
// definitive refusal field was accepted by install()
// and used at dispose. Each now refuses
// messages/invalid-input at start, before the
// subscription commits, so the atomic rollback unwinds
// whatever already installed; empty refusal fields stay
// lawful and an error-only unsubscribe keeps the same
// verdict. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const refused = (value, refusal) => Object.assign(value, refusal)
const invalidInput = (err) => err && err.code === 'messages/invalid-input'
const REFUSALS = [{ error: 'unsubscribe failed' }, { acknowledged: false }, { errors: [{ message: 'unsubscribe failed' }] }]
const EMPTY_REFUSALS = [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }, { error: [] }]

const makeParts = () => {
	const handlers = new Map()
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
		peerSessionInfo: async () => undefined
	}
	const identity = { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false }
	const port = {
		signal,
		identity,
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => {
				handlers.get(tag).delete(handler)
			}
		},
		creds: () => ({ me: { id: ME } }),
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const bus = { on: () => () => {}, emit: () => {} }
	const options = { sleep: async () => {}, now: () => 1700000000000 }
	const handlerCount = () => [...handlers.values()].reduce((sum, set) => sum + set.size, 0)
	return { handlers, signal, identity, port, bus, options, handlerCount }
}

const build = (parts) => new MessagesService(parts.port, parts.bus, parts.options)

test('fix2307 control: clean and empty-refusal unsubscribes start and dispose', () => {
	for (const refusal of EMPTY_REFUSALS) {
		const parts = makeParts()
		const onNode = parts.port.onNode
		parts.port.onNode = (tag, handler) => refused(onNode(tag, handler), refusal)
		parts.bus.on = () => refused(() => {}, refusal)
		const svc = build(parts)
		svc.start()
		assert.ok(parts.handlerCount() > 0)
		svc.dispose()
		assert.equal(parts.handlerCount(), 0)
	}
})

test('fix2307: a definitive onNode unsubscribe refuses start and rolls back', () => {
	for (const refusal of REFUSALS) {
		const parts = makeParts()
		const onNode = parts.port.onNode
		parts.port.onNode = (tag, handler) => refused(onNode(tag, handler), refusal)
		const svc = build(parts)
		assert.throws(() => svc.start(), invalidInput)
		assert.equal(parts.handlerCount(), 1, 'only the refused first subscription handler stands uncommitted')
		svc.dispose()
	}
})

test('fix2307: a definitive bus.on unsubscribe refuses start and rolls back the port subscriptions', () => {
	for (const refusal of REFUSALS) {
		const parts = makeParts()
		parts.bus.on = () => refused(() => {}, refusal)
		const svc = build(parts)
		assert.throws(() => svc.start(), invalidInput)
		assert.equal(parts.handlerCount(), 0, 'the atomic rollback released every installed port handler')
		svc.dispose()
	}
})

test('fix2307 contrast: an error-only unsubscribe keeps the invalid-input verdict', () => {
	const parts = makeParts()
	parts.port.onNode = () => ({ error: 'unsubscribe failed' })
	const svc = build(parts)
	assert.throws(() => svc.start(), invalidInput)
	svc.dispose()
})
