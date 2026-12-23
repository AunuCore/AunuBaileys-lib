// fix324-send-dispose-bundle-corrupt.test.mjs — batch 3.0.24
// SEND regressions: HB-698 addendum 38 (fan-out encrypt ran
// after dispose during the roster await), HB-1056 addendum 1
// (a fetched bundle naming another account/device was
// processed for the target slot), and HB-636 addendum 36
// (corrupt-session recovery ignored a supplied bundle, and a
// corrupt legacy distribution slot never reset). Fully
// offline: stub signal providers + fake port.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const ME = '628999@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const PEER_D1 = '628111:1@s.whatsapp.net'
const B = '628222@s.whatsapp.net'
const B0 = '628222:0@s.whatsapp.net'
const GROUP = '120363091111111111@g.us'
const instantSleep = async () => {}
const bundle = { registrationId: 4242 }

class FakePort {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.queryHandler = undefined
	}
	sendNode(node) {
		this.sent.push(node)
		return undefined
	}
	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}
		set.add(handler)
		return () => set.delete(handler)
	}
	state() {
		return 'registered'
	}
	creds() {
		return { me: { id: ME } }
	}
	async query(node) {
		if (this.queryHandler !== undefined) return this.queryHandler(node)
		return { tag: 'iq', attrs: { type: 'result' }, content: [] }
	}
	messages() {
		return this.sent.filter((n) => n.tag === 'message')
	}
}

const baseSignal = () => ({
	plaintext: buildOutgoing({ text: 'halo' }).protoBytes,
	async encryptForGroup(_g, pt) {
		return pt
	},
	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
	},
	async rotateGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 43 }
	},
	async processGroupDistribution() {},
	async decryptFromPeer() {
		return this.plaintext
	},
	async decryptFromGroup() {
		return this.plaintext
	},
	async peerSessionInfo() {
		return undefined
	},
	async ownPreKeyBundle() {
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
	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	},
	async registrationId() {
		return 4242
	},
	async generatePreKeys() {
		return []
	},
	async generateSignedPreKey() {
		return (await this.ownPreKeyBundle()).signedPreKey
	}
})

const makeService = (signal, port, extraOptions = {}) => {
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep, ...extraOptions })
	service.start()
	return service
}

test('HB-698 addendum 38: dispose during the roster await stops the fan-out before any encrypt', async () => {
	for (const mode of ['dispose', 'dispose-restart']) {
		const signal = baseSignal()
		signal.encryptSlots = []
		signal.encryptForPeer = async (slot, pt) => {
			signal.encryptSlots.push(slot)
			return { kind: 'msg', body: pt }
		}
		signal.processPeerBundle = async () => {}
		signal.resetPeer = async () => {}
		const port = new FakePort(signal)
		let serviceRef
		let rosterCalls = 0
		const service = makeService(signal, port, {
			deviceRoster: async (jid) => {
				rosterCalls += 1
				if (rosterCalls === 1) {
					serviceRef.dispose()
					if (mode === 'dispose-restart') serviceRef.start()
				}
				return jid === PEER ? [PEER, PEER_D1] : []
			}
		})
		serviceRef = service
		await assert.rejects(
			service.send(PEER, { text: 'k1' }, { messageId: `F324-K1-${mode}` }),
			(error) => error.code === 'messages/disposed',
			mode
		)
		assert.deepEqual(signal.encryptSlots, [], `${mode}: no encrypt ran for the dead generation`)
		assert.equal(port.messages().length, 0, `${mode}: no frame left`)
		service.dispose()
	}

	// Control: the same roster without dispose fans out.
	const signal = baseSignal()
	signal.encryptSlots = []
	signal.encryptForPeer = async (slot, pt) => {
		signal.encryptSlots.push(slot)
		return { kind: 'msg', body: pt }
	}
	signal.processPeerBundle = async () => {}
	signal.resetPeer = async () => {}
	const port = new FakePort(signal)
	const service = makeService(signal, port, {
		deviceRoster: async (jid) => (jid === PEER ? [PEER, PEER_D1] : [])
	})
	await service.send(PEER, { text: 'k1 control' }, { messageId: 'F324-K1-ctrl' })
	assert.deepEqual([...signal.encryptSlots].sort(), ['628111.0', '628111.1'], 'control: both slots encrypt')
	assert.equal(port.messages().length, 1, 'control: one frame leaves')
	service.dispose()
})

const u32be = (value) => {
	const out = new Uint8Array(4)
	new DataView(out.buffer).setUint32(0, value)
	return out
}
const u24be = (value) => Uint8Array.of((value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff)
const rawKey = (fill) => new Uint8Array(32).fill(fill)

const bundleUserNode = (jid, identityFill, typeByte = 5) => ({
	tag: 'user',
	attrs: { jid },
	content: [
		{ tag: 'registration', attrs: {}, content: u32be(4242) },
		{ tag: 'type', attrs: {}, content: Uint8Array.of(typeByte) },
		{ tag: 'identity', attrs: {}, content: rawKey(identityFill) },
		{
			tag: 'skey',
			attrs: {},
			content: [
				{ tag: 'id', attrs: {}, content: u24be(1) },
				{ tag: 'value', attrs: {}, content: rawKey(0x21) },
				{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
			]
		},
		{
			tag: 'key',
			attrs: {},
			content: [
				{ tag: 'id', attrs: {}, content: u24be(2) },
				{ tag: 'value', attrs: {}, content: rawKey(0x22) }
			]
		}
	]
})

const bundleReplyWith = (users) => (node) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id ?? 'q1', type: 'result', from: 's.whatsapp.net' },
	content: [{ tag: 'list', attrs: {}, content: users }]
})

const bundleRig = (replyHandler) => {
	const signal = baseSignal()
	signal.established = false
	signal.processed = []
	signal.encryptForPeer = async (_slot, pt) => {
		if (!signal.established) throw new SignalError('encrypt-failed', 'No session record')
		return { kind: 'msg', body: pt }
	}
	signal.processPeerBundle = async (peerId, fetched) => {
		signal.processed.push({ peerId, identityFill: fetched.identityKey[1] })
		signal.established = true
	}
	signal.resetPeer = async () => {}
	const port = new FakePort(signal)
	port.queryHandler = replyHandler
	const service = makeService(signal, port)
	return { signal, port, service }
}

test('HB-1056 addendum 1: a fetched bundle naming another account is never processed for the target slot', async () => {
	// Control: the bound user's bundle establishes the session.
	{
		const { signal, port, service } = bundleRig(bundleReplyWith([bundleUserNode(B, 0x3b)]))
		await service.send(B, { text: 'bound' }, { messageId: 'F324-B0' })
		// Batch 3.1.1 amendment (fix1770): identity fills are canonical
		// points (bit 255 clear) — 0xbb repeated is non-canonical and
		// the bundle parser now refuses it before binding is judged.
		assert.deepEqual(signal.processed, [{ peerId: '628222.0', identityFill: 0x3b }], 'control: the bound bundle is processed')
		assert.equal(port.messages().length, 1, 'control: the frame leaves')
		service.dispose()
	}
	// Foreign-only reply: no session stands on a stranger's key.
	{
		const { signal, port, service } = bundleRig(bundleReplyWith([bundleUserNode('628999@s.whatsapp.net', 0x2a)]))
		await assert.rejects(
			service.send(B, { text: 'foreign' }, { messageId: 'F324-B1' }),
			(error) => error.code === 'messages/no-session'
		)
		assert.deepEqual(signal.processed, [], 'the foreign bundle is never processed')
		assert.equal(port.messages().length, 0, 'no frame leaves')
		service.dispose()
	}
	// Bound user present but unparseable, foreign user valid: still no fall-through.
	{
		const { signal, port, service } = bundleRig(
			bundleReplyWith([bundleUserNode(B, 0x3b, 9), bundleUserNode('628999@s.whatsapp.net', 0x2a)])
		)
		await assert.rejects(
			service.send(B, { text: 'malformed-bound' }, { messageId: 'F324-B2' }),
			(error) => error.code === 'messages/no-session'
		)
		assert.deepEqual(signal.processed, [], 'a malformed bound bundle does not fall through to the foreign one')
		assert.equal(port.messages().length, 0, 'no frame leaves')
		service.dispose()
	}
	// Bare reply shape (no <user> entries): the reply itself carries the bundle.
	{
		const bare = bundleUserNode(B, 0x4c)
		const { signal, service } = bundleRig((node) => ({
			tag: 'iq',
			attrs: { id: node.attrs.id ?? 'q1', type: 'result', from: 's.whatsapp.net' },
			content: bare.content
		}))
		await service.send(B, { text: 'bare' }, { messageId: 'F324-B3' })
		assert.deepEqual(signal.processed, [{ peerId: '628222.0', identityFill: 0x4c }], 'the bare reply shape still establishes')
		service.dispose()
	}
})

test('HB-636 addendum 36: a corrupt 1:1 session recovers from the supplied bundle after reset', async () => {
	const mk = (initialState) => {
		const signal = baseSignal()
		signal.state = initialState
		signal.processCalls = 0
		signal.resetCalls = 0
		signal.encryptCalls = 0
		signal.encryptForPeer = async (_slot, pt) => {
			signal.encryptCalls += 1
			if (signal.state === 'corrupt') throw new SignalError('corrupt-session', 'stored session record is corrupt')
			if (signal.state === 'none') throw new SignalError('encrypt-failed', 'No session record')
			return { kind: 'msg', body: pt }
		}
		signal.processPeerBundle = async () => {
			signal.processCalls += 1
			signal.state = 'ok'
		}
		signal.resetPeer = async () => {
			signal.resetCalls += 1
			if (signal.state === 'corrupt') signal.state = 'none'
		}
		return signal
	}
	const trialSignal = mk('corrupt')
	const trial = makeService(trialSignal, new FakePort(trialSignal))
	const sent = await trial.send(B, { text: 'corrupt+bundle' }, { peerBundle: bundle })
	assert.ok(sent.id, 'the send resolves through the supplied bundle')
	assert.equal(trialSignal.resetCalls, 1, 'the corrupt slot was reset')
	assert.equal(trialSignal.processCalls, 1, 'the supplied bundle was processed after the reset')
	assert.equal(trial.deadLetters().length, 0, 'no dead letter')
	trial.dispose()
})

test('HB-636 addendum 36: a corrupt legacy distribution slot resets and recovers from the supplied bundle', async () => {
	const mk = (legacyMode) => {
		const signal = baseSignal()
		signal.processCalls = 0
		signal.resetCalls = 0
		signal.encryptCalls = 0
		signal.established = false
		signal.encryptForPeer = async (slot, pt) => {
			signal.encryptCalls += 1
			if (slot === '628222.1') {
				if (legacyMode === 'corrupt') throw new SignalError('corrupt-session', 'stored session record is corrupt')
				throw new SignalError('encrypt-failed', 'No session record')
			}
			if (!signal.established) throw new SignalError('encrypt-failed', 'No session record')
			return { kind: 'msg', body: pt }
		}
		signal.processPeerBundle = async () => {
			signal.processCalls += 1
			signal.established = true
		}
		signal.resetPeer = async () => {
			signal.resetCalls += 1
		}
		return signal
	}
	const trialSignal = mk('corrupt')
	const trial = makeService(trialSignal, new FakePort(trialSignal))
	const sent = await trial.send(GROUP, { text: 'legacy corrupt+bundle' }, { groupMembers: [B0], groupPeerBundles: { '628222.0': bundle } })
	assert.ok(sent.id, 'the group send resolves')
	assert.equal(trialSignal.resetCalls, 1, 'the corrupt legacy slot was reset')
	assert.equal(trialSignal.processCalls, 1, 'the supplied bundle was processed')
	assert.ok(trialSignal.encryptCalls < 10, `the budgets were not burned re-encrypting (encryptCalls=${trialSignal.encryptCalls})`)
	assert.equal(trial.deadLetters().length, 0, 'no dead letter')
	trial.dispose()
})

test('HB-636 addendum 36: a corrupt canonical distribution slot recovers from the supplied bundle', async () => {
	const signal = baseSignal()
	signal.state = 'corrupt'
	signal.processCalls = 0
	signal.resetCalls = 0
	signal.encryptForPeer = async (_slot, pt) => {
		if (signal.state === 'corrupt') throw new SignalError('corrupt-session', 'stored session record is corrupt')
		if (signal.state === 'none') throw new SignalError('encrypt-failed', 'No session record')
		return { kind: 'msg', body: pt }
	}
	signal.processPeerBundle = async () => {
		signal.processCalls += 1
		signal.state = 'ok'
	}
	signal.resetPeer = async () => {
		signal.resetCalls += 1
		if (signal.state === 'corrupt') signal.state = 'none'
	}
	const service = makeService(signal, new FakePort(signal))
	const sent = await service.send(GROUP, { text: 'canonical corrupt+bundle' }, { groupMembers: [B], groupPeerBundles: { '628222.0': bundle } })
	assert.ok(sent.id, 'the group send resolves')
	assert.equal(signal.resetCalls, 1, 'the corrupt slot was reset')
	assert.equal(signal.processCalls, 1, 'the supplied bundle was processed after the reset')
	assert.equal(service.deadLetters().length, 0, 'no dead letter')
	service.dispose()
})
