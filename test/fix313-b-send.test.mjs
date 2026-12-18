// fix313-b-send.test.mjs — Batch B regression tests for release
// 3.0.13 (send pipeline / relay / group distribution):
// - HB-518 add. 1: one member's persistent distribution failure is
//   isolated — the group ciphertext still lands for the members
//   holding the sender key, successes are recorded incrementally,
//   and only a zero-holder distribution fails the send.
// - HB-636 add. 14: 'signal/corrupt-session' on the SEND side is
//   deterministic — the peer is reset and the send fails fast as
//   'messages/no-session' instead of burning the retry budget.
// - HB-746 add. 2: send() to our own address is refused up front
//   with 'messages/self-send-unsupported', no dead letter.
// - HB-789 add. 2: a port without a usable signal provider is
//   refused at construction with 'messages/invalid-input'.
// - HB-955: duplicate groupMembers (verbatim, device-form, or
//   linked-form duplicates) draw ONE distribution per peer.
// - HB-960: an invalid send() viewOnce option is refused up front
//   with 'messages/invalid-input', no retry, no dead letter.
// - HB-960 add. 1: oversize content failing the proto writer with
//   'session/bad-protobuf-value' is permanent + caller-input —
//   one attempt, no dead letter.
// - HB-970: groupMembers above the 256 cap is refused up front.
// - HB-981: a group distribution still in flight past the lock
//   abandon horizon does NOT lose the per-chat lock — the next
//   send cannot interleave its frame ahead of the first send's.
// - D-1715-B add. 1: the uncertain-direction PDO resend
//   enumeration also carries the alternate-participant flipped
//   combinations (alt-participant, and alt-chat + alt-participant).
import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, SignalError } from '../dist/esm/kernel/errors.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const B_LID = '100000000000002@lid'
const B_ID = '628222'
const C_JID = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'
const instantSleep = async () => {}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? String(err.code) : '(no code)')
const outcomeOf = (promise) => promise.then(() => '(resolved)', (err) => codeOf(err))

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async sendNodeTracked(node) {
		this.sent.push(node)
	}

	async query() {
		throw new Error('query is not used by these tests')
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
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	messages() {
		return this.sent.filter((node) => node.tag === 'message')
	}

	messagesTo(jid) {
		return this.messages().filter((node) => node.attrs.to === jid)
	}

	groupFrames() {
		return this.messagesTo(GROUP)
	}
}

class StubSignal {
	constructor() {
		this.encryptPeerIds = []
		this.encryptForGroupCalls = 0
		this.bundlePeerIds = []
		this.resetPeerIds = []
		// peerId -> Error thrown on EVERY encrypt for that peer.
		this.encryptErrorByPeer = new Map()
		// peerId -> number of milliseconds the FIRST encrypt for
		// that peer hangs before resolving (HB-981).
		this.firstEncryptHangByPeer = new Map()
		this.hungPeers = new Set()
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async encryptForGroup(_groupId, plaintext) {
		this.encryptForGroupCalls += 1
		return plaintext
	}

	async decryptFromGroup() {
		throw new Error('not used by these tests')
	}

	async processGroupDistribution() {}

	async encryptForPeer(peerId, protoBytes) {
		// HB-1045: the service addresses per-device session
		// slots; this rig keys behaviour by the bare peer name.
		const barePeerId = peerId.replace(/\.\d+$/, '')
		this.encryptPeerIds.push(barePeerId)
		const hangMs = this.firstEncryptHangByPeer.get(barePeerId)
		if (hangMs !== undefined && !this.hungPeers.has(barePeerId)) {
			this.hungPeers.add(barePeerId)
			await sleep(hangMs)
		}

		const err = this.encryptErrorByPeer.get(barePeerId)
		if (err !== undefined) {
			throw err
		}

		return { kind: 'msg', body: protoBytes }
	}

	async processPeerBundle(peerId) {
		this.bundlePeerIds.push(peerId)
	}

	async ownPreKeyBundle() {
		throw new Error('not used by these tests')
	}

	async identityKeyPair() {
		throw new Error('not used by these tests')
	}

	async registrationId() {
		return 4242
	}

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId.replace(/\.\d+$/, ''))
	}

	async decryptFromPeer() {
		throw new Error('not used by these tests')
	}

	async peerSessionInfo() {
		return undefined
	}
}

const collectEvents = (bus) => {
	const events = { distributionFailed: [], deadLetter: [], lockAbandoned: [] }
	bus.on('messages.distribution-failed', (e) => events.distributionFailed.push(e))
	bus.on('messages.dead-letter', (e) => events.deadLetter.push(e))
	bus.on('messages.lock-abandoned', (e) => events.lockAbandoned.push(e))
	return events
}

const makeService = (options = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, options.meJid ?? A_JID)
	const bus = new TypedBus()
	const events = collectEvents(bus)
	const sleeps = []
	const service = new MessagesService(port, bus, {
		sleep: options.recordSleeps
			? async (ms) => {
					sleeps.push(ms)
				}
			: instantSleep,
		...(options.lockTimeoutMs !== undefined ? { lockTimeoutMs: options.lockTimeoutMs } : {})
	})
	service.start()
	return { signal, port, bus, events, sleeps, service }
}

const encryptCountFor = (signal, peerId) => signal.encryptPeerIds.filter((id) => id === peerId).length

// ---- HB-518 addendum 1 ---------------------------------------------------------

test('HB-518 add. 1: a member with a persistent distribution failure is isolated — the group message still lands and healthy deliveries are recorded', async () => {
	const { signal, port, events, service } = makeService()
	signal.encryptErrorByPeer.set(B_ID, new SignalError('lock-timeout', 'stub: persistent signal stall'))
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID, C_JID] })
	assert.equal(port.groupFrames().length, 1, 'the group ciphertext frame left despite the failing member')
	assert.equal(port.messagesTo(C_JID).length, 1, 'the healthy member received exactly one distribution')
	assert.equal(events.distributionFailed.length, 1, 'the skipped member is observable')
	assert.equal(events.distributionFailed[0].member, B_JID)
	assert.equal(encryptCountFor(signal, B_ID), 3, 'the failing member spent only its own distribution budget (3), not 3 x 5 send attempts')

	// Second send: the healthy member is NOT re-distributed (the
	// incremental record landed), the failing member is retried
	// and isolated again, and the ciphertext still lands.
	await service.send(GROUP, { text: 'grup lagi' }, { groupMembers: [B_JID, C_JID] })
	assert.equal(port.groupFrames().length, 2, 'the second group frame left')
	assert.equal(port.messagesTo(C_JID).length, 1, 'no duplicate distribution to the already-supplied healthy member')
	assert.equal(events.distributionFailed.length, 2)
	service.dispose()
})

test('HB-518 add. 1: when NO member can receive the distribution the send still fails (zero-holder guard)', async () => {
	const { signal, port, service } = makeService()
	signal.encryptErrorByPeer.set(B_ID, new SignalError('lock-timeout', 'stub: persistent signal stall'))
	await assert.rejects(
		service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID] }),
		(err) => err instanceof SignalError && err.code === 'signal/lock-timeout',
		'a ciphertext with no possible recipient must not be sent'
	)
	assert.equal(port.groupFrames().length, 0, 'no group frame left')
	service.dispose()
})

// ---- HB-636 addendum 14 --------------------------------------------------------

test('HB-636 add. 14: a corrupt-session on the 1:1 send side resets the peer and fails fast as messages/no-session', async () => {
	const { signal, service } = makeService({ recordSleeps: true })
	signal.encryptErrorByPeer.set(B_ID, new SignalError('corrupt-session', 'stub: session record is corrupt'))
	await assert.rejects(
		service.send(B_JID, { text: 'halo' }),
		(err) => err instanceof KernelError && err.code === 'messages/no-session',
		'the deterministic failure surfaces as the permanent no-session refusal'
	)
	// 3.0.28 candidate walk (.0 + legacy .1): one bounded
	// walk, both candidates refuse corrupt — still no
	// retry-budget burn on a deterministic failure.
	assert.equal(encryptCountFor(signal, B_ID), 2, 'fail-fast: one bounded candidate walk, the retry budget was NOT burned')
	assert.deepEqual(signal.resetPeerIds, [B_ID], 'the corrupt peer was reset exactly once')
	assert.equal(service.deadLetters().length, 1, 'the exhausted send is dead-lettered once')
	assert.equal(service.deadLetters()[0].errorCode, 'messages/no-session')
	service.dispose()
})

test('HB-636 add. 14: a corrupt-session during group distribution resets that member and the group send still lands', async () => {
	const { signal, port, events, service } = makeService()
	signal.encryptErrorByPeer.set(B_ID, new SignalError('corrupt-session', 'stub: session record is corrupt'))
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID, C_JID] })
	// Each corrupt candidate slot (.0 + legacy .1) is
	// reset once; the walk stays bounded at one pass.
	assert.deepEqual(signal.resetPeerIds, [B_ID, B_ID], 'the corrupt member slots were reset')
	assert.equal(encryptCountFor(signal, B_ID), 2, 'the distribution budget was not burned either')
	assert.equal(port.messagesTo(C_JID).length, 1, 'the healthy member was supplied')
	assert.equal(port.groupFrames().length, 1, 'the group frame left')
	assert.equal(events.distributionFailed.length, 1)
	assert.equal(events.distributionFailed[0].code, 'messages/no-session')
	service.dispose()
})

// ---- HB-746 addendum 2 ---------------------------------------------------------

test('HB-746 add. 2: send() to our own address is refused up front as messages/self-send-unsupported, with no dead letter', async () => {
	const { port, service } = makeService()
	await assert.rejects(
		service.send(A_JID, { text: 'ke diri sendiri' }),
		(err) => err instanceof KernelError && err.code === 'messages/self-send-unsupported'
	)
	assert.equal(port.messages().length, 0, 'no frame left')
	assert.equal(service.deadLetters().length, 0, 'no dead letter for the refused self-send')
	// Control: a normal peer send still works.
	await service.send(B_JID, { text: 'halo' })
	assert.equal(port.messagesTo(B_JID).length, 1)
	service.dispose()
})

// ---- HB-789 addendum 2 ---------------------------------------------------------

test('HB-789 add. 2: a port without a usable signal provider is refused at construction', () => {
	const basePort = () => {
		const signal = new StubSignal()
		const port = new FakePort(signal, A_JID)
		return port
	}
	const tryConstruct = (port) => {
		try {
			const service = new MessagesService(port, new TypedBus(), { sleep: instantSleep })
			service.dispose()
			return '(constructed)'
		} catch (err) {
			return codeOf(err)
		}
	}

	const missing = basePort()
	missing.signal = undefined
	assert.equal(tryConstruct(missing), 'messages/invalid-input', 'no signal provider at all is refused')

	const empty = basePort()
	empty.signal = {}
	assert.equal(tryConstruct(empty), 'messages/invalid-input', 'a signal provider without the send-path methods is refused')

	const partial = basePort()
	partial.signal = { encryptForPeer: async () => {}, encryptForGroup: async () => {}, createGroupSession: async () => {} }
	assert.equal(tryConstruct(partial), 'messages/invalid-input', 'a signal provider missing processPeerBundle is refused')

	assert.equal(tryConstruct(basePort()), '(constructed)', 'control: a complete port constructs')
})

// ---- HB-955 --------------------------------------------------------------------

test('HB-955: duplicate groupMembers draw exactly one distribution per peer', async () => {
	const { port, service } = makeService()
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID, B_JID, C_JID] })
	assert.equal(port.messagesTo(B_JID).length, 1, 'a verbatim duplicate is distributed once')
	assert.equal(port.messagesTo(C_JID).length, 1)
	assert.equal(port.groupFrames().length, 1)
	service.dispose()
})

test('HB-955: the same peer under a device form and under a linked LID form is distributed once', async () => {
	const { signal, port, service } = makeService()
	port.identity.link(B_JID, B_LID)
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [`${B_ID}:5@s.whatsapp.net`, B_LID] })
	const distributions = port.messages().filter((node) => node.attrs.to !== GROUP)
	// HB-1045: device 5 and the LID-named primary are distinct
	// session slots — each device receives its own distribution
	// under its own session; the peer is still supplied once
	// per device, never twice to the same slot.
	assert.equal(distributions.length, 2, 'one distribution per device slot of the peer')
	assert.equal(encryptCountFor(signal, B_ID), 2, 'one 1:1 encryption per device slot')
	assert.equal(port.groupFrames().length, 1)
	service.dispose()
})

// ---- HB-960 --------------------------------------------------------------------

test('HB-960: an invalid viewOnce option is refused up front — no frame, no retry, no dead letter', async () => {
	const { signal, port, service } = makeService({ recordSleeps: true })
	for (const bad of ['v9', '', 123, true]) {
		await assert.rejects(
			service.send(B_JID, { text: 'halo' }, { viewOnce: bad }),
			(err) => err instanceof KernelError && err.code === 'messages/invalid-input',
			`viewOnce ${JSON.stringify(bad)} must be refused`
		)
	}

	assert.equal(port.messages().length, 0, 'no frame left')
	assert.equal(signal.encryptPeerIds.length, 0, 'nothing was encrypted')
	assert.equal(service.deadLetters().length, 0, 'no dead letter recorded')
	// Control: a valid viewOnce still sends.
	await service.send(B_JID, { text: 'halo' }, { viewOnce: 'v2' })
	assert.equal(port.messagesTo(B_JID).length, 1)
	service.dispose()
})

// ---- HB-960 addendum 1 ---------------------------------------------------------

test('HB-960 add. 1: oversize content failing the proto writer is permanent — one attempt, no dead letter', async () => {
	const { signal, port, service, sleeps } = makeService({ recordSleeps: true })
	const oversize = 'x'.repeat(17 * 1024 * 1024)
	await assert.rejects(
		service.send(B_JID, { text: oversize }),
		(err) => err instanceof KernelError && err.code === 'session/bad-protobuf-value',
		'the deterministic builder refusal keeps its own code'
	)
	assert.equal(sleeps.length, 0, 'no retry backoff ran — the failure was classified permanent on the first attempt')
	assert.equal(signal.encryptPeerIds.length, 0, 'the failure happened in the builder, before encryption')
	assert.equal(port.messages().length, 0, 'no frame left')
	assert.equal(service.deadLetters().length, 0, 'a caller-input failure is not filed as a delivery dead letter')
	// Control: the session is unharmed — a small send right after succeeds.
	await service.send(B_JID, { text: 'kecil' })
	assert.equal(port.messagesTo(B_JID).length, 1)
	service.dispose()
})

// ---- HB-970 --------------------------------------------------------------------

test('HB-970: groupMembers above the cap is refused up front; a list at the cap still sends', async () => {
	// HB-970 addendum 2 (batch 3.0.23): the cap aligned with
	// the recorded roster ceiling — 1024, not 256 — so the
	// refusal/at-cap counts move with it.
	const { port, service } = makeService()
	const members = (count) => Array.from({ length: count }, (_, i) => `628${10000 + i}@s.whatsapp.net`)
	await assert.rejects(
		service.send(GROUP, { text: 'grup' }, { groupMembers: members(1025) }),
		(err) => err instanceof KernelError && err.code === 'messages/invalid-input',
		'1025 members exceeds the cap'
	)
	assert.equal(port.messages().length, 0, 'no frame left for the refused list')
	assert.equal(service.deadLetters().length, 0, 'no dead letter for the refused list')

	await service.send(GROUP, { text: 'grup' }, { groupMembers: members(1024) })
	assert.equal(port.groupFrames().length, 1, 'a 1024-member list at the cap sends')
	service.dispose()
})

// ---- HB-981 --------------------------------------------------------------------

test('HB-981: a group send whose distribution outlives the abandon horizon keeps its lock — no interleaved frame from the next send', async () => {
	const { signal, port, events, service } = makeService({ lockTimeoutMs: 100 })
	// The FIRST distribution encrypt for B hangs 2.5 s — far past
	// the 1 s abandon horizon (10 x the 100 ms lock bound) — while
	// later encrypts resolve immediately, so a second send that
	// wrongly acquired the lock would put its frame out at once.
	signal.firstEncryptHangByPeer.set(B_ID, 2500)
	const first = service.send(GROUP, { text: 'satu' }, { groupMembers: [B_JID], messageId: 'M-1' })
	assert.equal(await outcomeOf(first), 'messages/lock-timeout', 'the first caller is rejected at the lock bound while its send continues')

	// Wait until after the abandon horizon would have fired, then
	// try the second send: it must NOT acquire the lock while the
	// first send's distribution is still in flight.
	await sleep(1200)
	const second = service.send(GROUP, { text: 'dua' }, { groupMembers: [B_JID], messageId: 'M-2' })
	assert.equal(await outcomeOf(second), 'messages/lock-timeout', 'the second send cannot take the lock mid-distribution')

	// Let the first send's distribution finish and its frame land.
	await sleep(2200)
	const groupIds = port.groupFrames().map((node) => node.attrs.id)
	assert.deepEqual(groupIds, ['M-1'], 'only the first send produced a group frame, in order')
	assert.equal(events.lockAbandoned.length, 0, 'the lock was never abandoned under an in-flight distribution')
	service.dispose()
})

// ---- D-1715-B addendum ---------------------------------------------------------

test('D-1715-B add. 1: uncertain direction also enumerates the alternate-participant flipped keys', () => {
	const keys = buildPdoResendKeys({
		targetId: 'M1',
		targetRemoteJid: B_JID,
		altRemoteJid: B_LID,
		targetParticipant: B_JID,
		altParticipant: B_LID,
		ownJids: [A_JID]
	})
	const has = (remoteJid, participant, fromMe) =>
		keys.some((key) => key.remoteJid === remoteJid && key.participant === participant && key.fromMe === fromMe)
	assert.equal(keys.length, 8, 'four computed-direction keys plus the full flipped cross product')
	assert.ok(has(B_JID, B_LID, true), 'alt-participant + flipped direction is enumerated')
	assert.ok(has(B_LID, B_LID, true), 'alt-chat + alt-participant + flipped direction is enumerated')
	assert.ok(has(B_JID, B_JID, true), 'base + flipped direction is still enumerated')
	assert.ok(has(B_LID, B_JID, true), 'alt-chat + flipped direction is still enumerated')

	// Control: a CERTAIN direction enumerates no flipped keys at all.
	const certain = buildPdoResendKeys({
		targetId: 'M1',
		targetRemoteJid: B_JID,
		altRemoteJid: B_LID,
		targetParticipant: B_JID,
		altParticipant: B_LID,
		targetFromMe: false,
		ownJids: [A_JID]
	})
	assert.equal(certain.length, 4, 'a certain direction keeps the original four keys')
	assert.ok(certain.every((key) => key.fromMe === false), 'no flipped key leaks into the certain enumeration')
})
