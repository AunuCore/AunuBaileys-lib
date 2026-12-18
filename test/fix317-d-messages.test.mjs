// fix317-d-messages.test.mjs — HB-975 add. 7, HB-1027, HB-790 add. 5
// regression tests (run-2580/2581/2582 facets).
//
// HB-975 add. 7: applyMigration pre-validation was looser than the
// destination store (pre-key/SPK keyId 0, 33-byte public without the
// 0x05 prefix, sender keyId/iteration/skipped ranges, skipped cap
// and duplicate iterations), so the store refused with
// signal/invalid-record only AFTER creds/identity/registrationId
// (and sessions) had landed. The converter also reported id-0
// records moved. Pre-validation now matches the store and fails
// migration/bad-result before the first write; the converter
// rejects id 0 per component.
//
// HB-1027: a malformed port.identity.pnFor()/lidFor() return (42,
// ' ', '') was trusted on the receive/retry paths — raw TypeError
// out of the handler, or decrypt/commit under a ghost peer with
// fromSelf collapsed onto real peers. Only a non-empty,
// whitespace-free string canonicalises; anything else falls back
// to the JID already held.
//
// HB-790 add. 5: a malformed port.creds().me.id (42, ' ', '', null)
// passed the group-distribution no-credentials gate, defeated the
// self-filter, and landed verbatim in a committed record's `from`.
// Only a non-empty, whitespace-free string is a usable self JID.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError, SignalError } from '../dist/esm/kernel/errors.js'
import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

// ---- HB-975 add. 7: applyMigration pre-validation ---------------------------

// HB-625 addendum 19 / HB-795 addendum 30: migration proves
// pair consistency and identity != noise.
const genuineIdentity = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const pair32 = () => ({ publicKey: genuineIdentity.publicKey.slice(1), privateKey: genuineIdentity.privateKey })
const noisePair32 = () => ({ publicKey: genuineNoise.publicKey.slice(1), privateKey: genuineNoise.privateKey })
const pair33 = (prefix = 0x05) => {
	// Genuine pair in 33-byte form: the pre-validation proves
	// pair consistency (HB-975 addendum 12), and a wrong
	// prefix still trips the shape gate first.
	const publicKey = genuineIdentity.publicKey.slice()
	publicKey[0] = prefix
	return { publicKey, privateKey: genuineIdentity.privateKey }
}
const genuineSessionText = async () => {
	const sa = new InMemorySignalStore()
	const sb = new InMemorySignalStore()
	const a = new EngineSignalProvider(sa)
	const b = new EngineSignalProvider(sb)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('628222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	await a.encryptForPeer('628222', new TextEncoder().encode('seed'))
	return sa.loadSession('628222.0')
}
const SESSION_TEXT = await genuineSessionText()
const baseResult = () => ({
	creds: { identityKey: pair32(), noiseKey: noisePair32(), registrationId: 1234 },
	preKeys: [],
	sessions: [],
	peerIdentities: [],
	senderKeys: [],
	lidMappings: []
})
const senderState = (over = {}) => ({
	keyId: 5,
	iteration: 3,
	chainKey: new Uint8Array(32).fill(3),
	signingPublicKey: pair33().publicKey,
	skippedMessageKeys: [],
	...over
})

const applyMutated = async (mutate) => {
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	const result = baseResult()
	mutate(result)
	let error
	try {
		await applyMigration(result, { credsStore, signalStore })
	} catch (err) {
		error = err
	}
	return { error, credsStore, signalStore }
}

const badResultCases = [
	['pre-key keyId 0', (r) => { r.preKeys = [{ keyId: 0, keyPair: pair32() }] }],
	['pre-key public 33B prefix 0x06', (r) => { r.preKeys = [{ keyId: 4, keyPair: pair33(0x06) }] }],
	['signed pre-key keyId 0', (r) => { r.signedPreKey = { keyId: 0, keyPair: pair32(), signature: new Uint8Array(64).fill(1) } }],
	['signed pre-key public 33B prefix 0x06', (r) => { r.signedPreKey = { keyId: 2, keyPair: pair33(0x06), signature: new Uint8Array(64).fill(1) } }],
	['sender keyId 2^32 (session would land first)', (r) => {
		r.sessions = [{ address: '111.1', serialized: '{"x":1}' }]
		r.senderKeys = [{ stateKey: 'g:111.1', state: senderState({ keyId: 0x100000000 }) }]
	}],
	['sender iteration 2^31', (r) => { r.senderKeys = [{ stateKey: 'g:111.1', state: senderState({ iteration: 0x80000000 }) }] }],
	['skippedMessageKeys 201 entries', (r) => {
		r.senderKeys = [{
			stateKey: 'g:111.1',
			state: senderState({
				skippedMessageKeys: Array.from({ length: 201 }, (_, i) => ({ iteration: i, messageKey: new Uint8Array(32).fill(2) }))
			})
		}]
	}],
	['skippedMessageKeys duplicate iteration', (r) => {
		r.senderKeys = [{
			stateKey: 'g:111.1',
			state: senderState({
				skippedMessageKeys: [
					{ iteration: 1, messageKey: new Uint8Array(32).fill(2) },
					{ iteration: 1, messageKey: new Uint8Array(32).fill(4) }
				]
			})
		}]
	}],
	['skipped iteration 2^31', (r) => {
		r.senderKeys = [{
			stateKey: 'g:111.1',
			state: senderState({ skippedMessageKeys: [{ iteration: 0x80000000, messageKey: new Uint8Array(32).fill(2) }] })
		}]
	}]
]

for (const [label, mutate] of badResultCases) {
	test(`HB-975 add. 7: applyMigration refuses ${label} before any write`, async () => {
		const { error, credsStore, signalStore } = await applyMutated(mutate)
		assert.equal(error?.code, 'migration/bad-result', `expected migration/bad-result, got ${error?.code ?? error}`)
		assert.equal(await credsStore.load(), undefined, 'creds must not land')
		assert.equal(await signalStore.loadRegistrationId(), undefined, 'registrationId must not land')
		assert.equal(await signalStore.loadIdentity(), undefined, 'identity must not land')
		assert.deepEqual(await signalStore.sessionAddresses(), [], 'sessions must not land')
	})
}

test('HB-975 add. 7: a normal result (incl. 33B 0x05 public, sender at range edges) still applies', async () => {
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	const result = baseResult()
	// Genuine bundle material: the save boundary verifies the
	// signed pre-key signature against the stored identity
	// (HB-625 addendum 15), so the fixture signs for real.
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const donorIdentity = await donor.identityKeyPair()
	const donorBundle = await donor.ownPreKeyBundle({ oneTimeCount: 1 })
	result.creds.identityKey = { publicKey: donorIdentity.publicKey.slice(1), privateKey: donorIdentity.privateKey }
	result.preKeys = [{ keyId: donorBundle.preKeys[0].keyId, keyPair: donorBundle.preKeys[0].keyPair }]
	result.signedPreKey = { keyId: donorBundle.signedPreKey.keyId, keyPair: donorBundle.signedPreKey.keyPair, signature: donorBundle.signedPreKey.signature }
	result.sessions = [{ address: '111.1', serialized: SESSION_TEXT }]
	result.senderKeys = [{
		stateKey: 'peer:120363001@g.us:111.1',
		state: senderState({
			keyId: 0xffffffff,
			iteration: 0x7fffffff,
			skippedMessageKeys: Array.from({ length: 200 }, (_, i) => ({ iteration: i, messageKey: new Uint8Array(32).fill(2) }))
		})
	}]
	const summary = await applyMigration(result, { credsStore, signalStore })
	assert.deepEqual(summary, { preKeys: 1, signedPreKey: true, sessions: 1, peerIdentities: 0, senderKeys: 1, lidMappings: 0 })
	assert.ok(await credsStore.load())
})

test('HB-975 add. 7: converter rejects pre-key-0 and signedPreKey keyId 0 as rejected, never moved', async () => {
	const fixtureDir = new URL('./fixtures/migration/legacy-auth/', import.meta.url)
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix317d-migration-'))
	try {
		const creds = JSON.parse(await fs.readFile(new URL('creds.json', fixtureDir), 'utf8'))
		creds.signedPreKey.keyId = 0
		await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(creds))
		await fs.writeFile(path.join(dir, 'pre-key-0.json'), await fs.readFile(new URL('pre-key-1.json', fixtureDir), 'utf8'))
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.report.find((entry) => entry.component === 'pre-key/0')?.status, 'rejected')
		assert.equal(result.report.find((entry) => entry.component === 'creds/signed-pre-key')?.status, 'rejected')
		assert.deepEqual(result.preKeys, [])
		assert.equal(result.signedPreKey, undefined)
		// The converted result is applyable as-is: no id-0 record
		// survives to blow up after partial writes.
		const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })
		assert.equal(summary.preKeys, 0)
		assert.equal(summary.signedPreKey, false)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

// ---- messages harness (HB-1027 + HB-790 add. 5) -----------------------------

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363000@g.us'
const proto = buildOutgoing({ text: 'halo' }).protoBytes
const settle = () => new Promise((resolve) => setTimeout(resolve, 40))

const makeService = (options = {}) => {
	const { identity, decryptImpl = () => proto } = options
	const meId = 'meId' in options ? options.meId : PEER
	const bus = new TypedBus()
	const events = []
	for (const name of ['messages.upsert', 'messages.decrypt-failure', 'messages.retry-not-found', 'messages.decrypt-failure-escalation']) {
		bus.on(name, (p) => events.push(`${name}:${p?.id ?? p?.message?.id ?? p?.messageId ?? ''}:${p?.code ?? p?.reason ?? ''}`))
	}
	const sent = []
	const decryptCalls = []
	const encryptPeer = []
	const resets = []
	const handlers = new Map()
	const signal = {
		encryptForPeer: async (peerId) => {
			encryptPeer.push(String(peerId))
			if (peerId === '628111') {
				throw new SignalError('no-session', 'no session for self')
			}
			return { kind: 'msg', body: new Uint8Array([1]) }
		},
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async (peerId, kind) => {
			decryptCalls.push(`${String(peerId)}:${kind}`)
			return decryptImpl(peerId)
		},
		decryptFromGroup: async () => proto,
		processGroupDistribution: async () => {},
		resetPeer: async (peerId) => { resets.push(String(peerId)) },
		ownPreKeyBundle: async () => {
			const pub = (fill) => {
				const out = new Uint8Array(33)
				out[0] = 5
				out.fill(fill, 1)
				return out
			}
			return {
				signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
				preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
			}
		},
		identityKeyPair: async () => {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(12, 1)
			return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
		},
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: identity ?? { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (node) => { sent.push(node) },
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: meId } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = (node) => {
		let threw
		for (const handler of [...(handlers.get(node.tag) ?? [])]) {
			try {
				handler(node)
			} catch (err) {
				threw = err
			}
		}
		return threw
	}
	return { svc, events, sent, decryptCalls, encryptPeer, resets, inject }
}

const encNode = (id, from = SELF) => ({
	tag: 'message',
	attrs: { from, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9]) }]
})

// ---- HB-1027: malformed pnFor/lidFor returns --------------------------------

for (const bad of [42, ' ', '', '628111 @s.whatsapp.net', null]) {
	test(`HB-1027: pnFor return ${JSON.stringify(bad)} falls back to the sender JID (decrypt + upsert + receipt)`, async () => {
		const h = makeService({ identity: { pnFor: () => bad, lidFor: () => undefined, linkAltClaim: () => false } })
		try {
			assert.equal(h.inject(encNode('M1')), undefined, 'handler must not throw')
			await settle()
			assert.deepEqual(h.decryptCalls, ['628111.0:msg'], 'decrypt under the real sender peer, never a ghost')
			assert.ok(h.events.some((event) => event.startsWith('messages.upsert')), `upsert expected, got ${h.events}`)
			assert.ok(h.sent.some((node) => node.tag === 'receipt'), 'delivery receipt expected (fromSelf must not collapse)')
		} finally {
			h.svc.dispose()
		}
	})
}

test('HB-1027: retry receipt with pnFor=42 is answered like the healthy control', async () => {
	const h = makeService({ identity: { pnFor: () => 42, lidFor: () => undefined, linkAltClaim: () => false } })
	try {
		assert.equal(h.inject({ tag: 'receipt', attrs: { type: 'retry', from: SELF, id: 'RX1' }, content: [] }), undefined)
		await settle()
		assert.ok(h.events.some((event) => event.startsWith('messages.retry-not-found')), `retry-not-found expected, got ${h.events}`)
	} finally {
		h.svc.dispose()
	}
})

test('HB-1027: pnFor=\' \' with decrypt failing 3x still receipts, escalates and resets the real peer', async () => {
	const h = makeService({
		identity: { pnFor: () => ' ', lidFor: () => undefined, linkAltClaim: () => false },
		decryptImpl: () => { throw new KernelError('signal/decrypt-failed', 'bad') }
	})
	try {
		for (const id of ['F1', 'F2', 'F3']) {
			assert.equal(h.inject(encNode(id)), undefined)
			await settle()
		}
		// HB-1045: each decrypt tries the per-device slot, then
		// the legacy .1-slot candidate (HB-1027 add. 10) — both are the real
		// peer, never the ghost.
		assert.deepEqual(h.decryptCalls, ['628111.0:msg', '628111.1:msg', '628111.0:msg', '628111.1:msg', '628111.0:msg', '628111.1:msg'])
		assert.equal(h.events.filter((event) => event.startsWith('messages.decrypt-failure:')).length, 3)
		assert.ok(h.events.some((event) => event.startsWith('messages.decrypt-failure-escalation')), `escalation expected, got ${h.events}`)
		assert.ok(h.resets.includes('628111.0'), `session reset for the real peer expected, got ${h.resets}`)
		assert.ok(h.sent.some((node) => node.tag === 'receipt' && node.attrs?.type === 'retry'), 'retry receipt must leave (no echo treatment for a real peer)')
	} finally {
		h.svc.dispose()
	}
})

test('HB-1027: lidFor=42 does not pollute dedup — redelivery is recognised, decrypt runs once', async () => {
	const h = makeService({ identity: { pnFor: () => undefined, lidFor: () => 42, linkAltClaim: () => false } })
	try {
		assert.equal(h.inject(encNode('D1')), undefined)
		await settle()
		assert.equal(h.inject(encNode('D1')), undefined)
		await settle()
		assert.deepEqual(h.decryptCalls, ['628111.0:msg'])
		assert.equal(h.events.filter((event) => event.startsWith('messages.upsert')).length, 1)
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-790 add. 5: malformed creds().me.id ---------------------------------

test('HB-790 add. 5: valid me still distributes group sender key to the peer only', async () => {
	const h = makeService({ meId: SELF })
	try {
		const stored = await h.svc.send(GROUP, { text: 'halo' }, { groupMembers: [SELF, PEER] })
		assert.deepEqual(h.encryptPeer, ['628222.0'])
		assert.equal(stored.from, SELF)
	} finally {
		h.svc.dispose()
	}
})

for (const bad of [undefined, null, 42, ' ', '', '628111 @s.whatsapp.net']) {
	test(`HB-790 add. 5: me.id ${JSON.stringify(bad)} fails the group gate with messages/no-credentials before any distribution`, async () => {
		const h = makeService({ meId: bad })
		try {
			await assert.rejects(
				h.svc.send(GROUP, { text: 'halo' }, { groupMembers: [SELF, PEER] }),
				(err) => err.code === 'messages/no-credentials'
			)
			assert.deepEqual(h.encryptPeer, [], 'no distribution attempt, least of all to ourselves')
			assert.deepEqual(h.sent, [], 'no frame leaves')
		} finally {
			h.svc.dispose()
		}
	})
}

for (const bad of [42, ' ', null]) {
	test(`HB-790 add. 5: peer send with me.id ${JSON.stringify(bad)} commits from='' , never the malformed value`, async () => {
		const h = makeService({ meId: bad })
		try {
			const stored = await h.svc.send(PEER, { text: 'halo' })
			assert.equal(stored.from, '')
			assert.deepEqual(h.encryptPeer, ['628222.0'])
		} finally {
			h.svc.dispose()
		}
	})
}

test('HB-790 add. 5: valid me self-send is still refused messages/self-send-unsupported', async () => {
	const h = makeService({ meId: SELF })
	try {
		await assert.rejects(
			h.svc.send(SELF, { text: 'halo' }),
			(err) => err.code === 'messages/self-send-unsupported'
		)
		assert.deepEqual(h.encryptPeer, [])
	} finally {
		h.svc.dispose()
	}
})
