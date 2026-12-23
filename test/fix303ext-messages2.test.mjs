// Fix batch 3.0.3 EXTENSION (second messages file) — messages
// cluster regressions.
//
// Covers: HB-698 addendum 4 (a lock waiter / receive-queue waiter
// that wakes on an entry detached by dispose() never uses it — the
// lock waiter is settled at dispose (addendum 6) and the
// receive-queue waiter re-queues on the current generation's entry,
// so per-chat serialisation survives a dispose+restart), HB-700 (a
// redelivery of a message whose store commit threw never counts as
// a decrypt failure — the healthy session survives a store
// problem), HB-698 addendum 5 (no frame leaves after dispose),
// HB-698 addendum 6 (dispose settles parked lock waiters),
// HB-614 addendum 3 (a SignalError re-send does not burn the 1:1
// retry cap), and the FIX303-EXT items 23/24 send hook (legacy
// interactive conversion + PN<->LID mention reconciliation live in
// sendOnce).

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const B_ID = '628222'
const instantSleep = async () => {}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = () => sleep(40)

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 400; i++) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const deferred = () => {
	let resolve
	const promise = new Promise((res) => {
		resolve = res
	})
	return { promise, resolve }
}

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

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => { set.delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
	}

	creds() {
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	receipts() {
		return this.sent.filter((node) => node.tag === 'receipt')
	}
}

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo masuk' }).protoBytes
		this.failDecrypt = false
		this.decryptGates = undefined
		this.decryptCalls = 0
		this.decryptInflight = 0
		this.maxDecryptInflight = 0
		this.encryptCalls = []
		this.encryptError = undefined
		this.resetPeerIds = []
	}

	async encryptForPeer(peerId, protoBytes) {
		if (this.encryptError !== undefined) {
			throw this.encryptError
		}

		const gate = deferred()
		const call = { peerId, gate, resolved: false }
		gate.promise.then(() => {
			call.resolved = true
		})
		this.encryptCalls.push(call)
		await gate.promise
		return { kind: 'msg', body: protoBytes }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	// HB-789 add. 2: the MessagesService constructor refuses a
	// provider without the full send surface.
	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
	}

	async processPeerBundle(_peerId) {}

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
	}

	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async decryptFromGroup(_groupId, _senderId, _body) {
		if (this.failDecrypt) {
			throw new SignalError('decrypt-failed', 'stub: group decrypt failure')
		}

		return this.plaintext
	}

	async decryptFromPeer(_peerId, _kind, _body) {
		this.decryptCalls += 1
		const gate = this.decryptGates?.[this.decryptCalls - 1]
		this.decryptInflight += 1
		this.maxDecryptInflight = Math.max(this.maxDecryptInflight, this.decryptInflight)
		try {
			if (gate !== undefined) {
				await gate.promise
			}

			if (this.failDecrypt) {
				throw new SignalError('decrypt-failed', 'stub: decrypt failure')
			}

			return this.plaintext
		} finally {
			this.decryptInflight -= 1
		}
	}

	async processGroupDistribution(_groupId, _senderId, _distribution) {}
}

const collectEvents = (bus) => {
	const events = {
		upserts: [],
		decryptFailures: [],
		escalations: [],
		commitFailed: [],
		lockWatchdog: [],
		receiptFailed: [],
		retryNotFound: []
	}
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	bus.on('messages.commit-failed', (e) => events.commitFailed.push(e))
	bus.on('messages.lock-watchdog', (e) => events.lockWatchdog.push(e))
	bus.on('messages.receipt-failed', (e) => events.receiptFailed.push(e))
	bus.on('messages.retry-not-found', (e) => events.retryNotFound.push(e))
	return events
}

const makeService = (options = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, A_JID)
	const bus = new TypedBus()
	const events = collectEvents(bus)
	const service = new MessagesService(port, bus, { sleep: instantSleep, lockTimeoutMs: 5000, ...options })
	service.start()
	return { signal, port, bus, events, service }
}

const incomingTextNode = (from, id) => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
})

/** Parse the proto bytes of the frame the service sent for one message id (the stub encrypt returns proto bytes verbatim). */
const sentProtoOf = (port, id) => {
	const node = port.sent.find((n) => n.tag === 'message' && n.attrs?.id === id)
	assert.ok(node, `a frame left for ${id}`)
	const enc = (Array.isArray(node.content) ? node.content : []).find((child) => child.tag === 'enc')
	assert.ok(enc && enc.content instanceof Uint8Array, 'the frame carries an enc child')
	return parseMessageProto(enc.content)
}

// ---- lock generation: HB-698 addendum 4 (send) ----------------------------------

test('HB-698 add.4 control: without dispose, per-chat sends stay serialised', async () => {
	const { signal, service } = makeService()
	const pA = service.send(B_JID, { text: 'a' })
	pA.catch(() => {})
	await waitFor(() => signal.encryptCalls.length === 1, 'A encrypt starts')
	const pB = service.send(B_JID, { text: 'b' })
	pB.catch(() => {})
	await sleep(50)
	assert.equal(signal.encryptCalls.length, 1, 'B encrypt did not start while A held the lock')
	signal.encryptCalls[0].gate.resolve()
	await pA
	await waitFor(() => signal.encryptCalls.length === 2, 'B encrypt starts after A')
	const pC = service.send(B_JID, { text: 'c' })
	pC.catch(() => {})
	await sleep(50)
	assert.equal(signal.encryptCalls.length, 2, 'C encrypt did not start while B held the lock')
	signal.encryptCalls[1].gate.resolve()
	await pB
	await waitFor(() => signal.encryptCalls.length === 3, 'C encrypt starts after B')
	signal.encryptCalls[2].gate.resolve()
	await pC
	service.dispose()
})

test('HB-698 add.4: a lock waiter parked across dispose+restart never holds a detached lock', async () => {
	const { signal, port, service } = makeService()
	const pA = service.send(B_JID, { text: 'a' })
	pA.catch(() => {})
	await waitFor(() => signal.encryptCalls.length === 1, 'A encrypt starts')
	const pB = service.send(B_JID, { text: 'b' })
	pB.catch(() => {})
	await sleep(50)
	assert.equal(signal.encryptCalls.length, 1, 'B encrypt did not start while A held the lock')
	// Dispose while B is parked; restart before A settles. The
	// parked waiter is settled at dispose (addendum 6) and never
	// takes the detached entry, and the holder fails at the
	// post-encrypt check (addendum 5) once its encryption resolves
	// — so no send runs under a detached lock beside a new one.
	service.dispose()
	service.start()
	// The parked waiter must fail promptly at dispose (addendum 6),
	// not hang until the holder settles and not take the detached
	// entry (addendum 4).
	const bOutcome = await Promise.race([
		pB.then(
			() => 'resolved',
			(err) => (err instanceof KernelError ? err.code : `other:${String(err?.code ?? err)}`)
		),
		sleep(1000).then(() => 'timeout')
	])
	assert.equal(bOutcome, 'messages/disposed', 'the parked waiter fails with the structured disposed error instead of holding a detached lock')
	signal.encryptCalls[0].gate.resolve()
	const aOutcome = await Promise.race([
		pA.then(
			() => 'resolved',
			(err) => (err instanceof KernelError ? err.code : `other:${String(err?.code ?? err)}`)
		),
		sleep(1000).then(() => 'timeout')
	])
	assert.equal(aOutcome, 'messages/disposed', 'the holder fails at the post-encrypt check instead of sending from a dead service')
	// A fresh send after the restart takes a new entry and runs alone.
	const pC = service.send(B_JID, { text: 'c' })
	pC.catch(() => {})
	await waitFor(() => signal.encryptCalls.length === 2, 'C encrypt starts after restart')
	signal.encryptCalls[1].gate.resolve()
	await pC
	assert.equal(port.sent.filter((node) => node.tag === 'message').length, 1, 'only the post-restart send left a frame')
	service.dispose()
})

// ---- receive-queue generation: HB-698 addendum 4 (receive) ------------------------

test('HB-698 add.4: a stanza parked across dispose+restart is never handled concurrently with a post-restart stanza', async () => {
	const { signal, port, events, service } = makeService()
	// Decrypt call 1 (R-1) gates on g1; call 2 (R-3, post-restart)
	// gates on g2; call 3 (R-2, the parked stanza) gates on g3.
	const g1 = deferred()
	const g2 = deferred()
	const g3 = deferred()
	signal.decryptGates = [g1, g2, g3]
	port.inject(incomingTextNode(B_JID, 'R-1'))
	port.inject(incomingTextNode(B_JID, 'R-2'))
	await waitFor(() => signal.decryptCalls === 1, 'first stanza decrypt starts')
	service.dispose()
	service.start()
	port.inject(incomingTextNode(B_JID, 'R-3'))
	await waitFor(() => signal.decryptCalls === 2, 'post-restart stanza decrypt starts')
	// R-1's decrypt started BEFORE the dispose and is still gated:
	// dispose never cancels an in-flight decrypt, so it
	// legitimately overlaps R-3's. The invariant under test is
	// R-2 vs R-3 — reset the overlap meter here so only the
	// parked stanza's turn is measured from now on.
	signal.maxDecryptInflight = 0
	g1.resolve()
	await waitFor(() => events.upserts.length === 1, 'first stanza commits')
	// R-2's runner wakes on the detached entry: with the fix it
	// re-queues behind R-3, so no third decrypt starts while R-3's
	// decrypt is still gated.
	await sleep(50)
	assert.equal(signal.decryptCalls, 2, 'the parked stanza does not decrypt concurrently with the post-restart stanza')
	assert.equal(signal.maxDecryptInflight, 0, 'no decrypt started while the post-restart stanza was gated')
	g2.resolve()
	await waitFor(() => events.upserts.length === 2, 'post-restart stanza commits')
	await waitFor(() => signal.decryptCalls === 3, 'parked stanza decrypt starts after the post-restart stanza')
	g3.resolve()
	await waitFor(() => events.upserts.length === 3, 'parked stanza commits')
	assert.equal(signal.maxDecryptInflight, 1, 'the parked stanza decrypted alone, never overlapping the post-restart stanza')
	assert.deepEqual(
		events.upserts.map((message) => message.id),
		['R-1', 'R-3', 'R-2'],
		'every stanza is handled exactly once, serialised on the current generation'
	)
	service.dispose()
})

// ---- commit-failure redelivery: HB-700 ---------------------------------------------

/** A store whose first inbound commit throws (disk full / quota / DB locked), then recovers. */
class ThrowOnceStore extends MemoryMessageStore {
	constructor() {
		super()
		this.thrown = false
	}

	upsert(chatId, message) {
		if (!this.thrown) {
			this.thrown = true
			throw new Error('boom-upsert')
		}

		super.upsert(chatId, message)
	}
}

test('HB-700: redeliveries of a commit-failed message never escalate or reset the healthy session', async () => {
	const { signal, port, events, service } = makeService({ store: new ThrowOnceStore() })
	// First delivery decrypts fine but the commit throws: no commit,
	// no receipt, one commit-failed event.
	port.inject(incomingTextNode(B_JID, 'IN-1'))
	await waitFor(() => events.commitFailed.length === 1, 'commit failure surfaced')
	assert.equal(events.commitFailed[0].id, 'IN-1')
	assert.equal(events.upserts.length, 0, 'the uncommitted message was not announced')
	assert.equal(port.receipts().length, 0, 'no receipt for a message that was never committed')
	assert.equal(events.decryptFailures.length, 0, 'a store failure is not a decrypt failure')

	// Each redelivery now fails DECRYPTION (the ratchet key was
	// consumed by the first delivery). Three of them must not
	// escalate or reset the healthy session.
	signal.failDecrypt = true
	for (let i = 0; i < 3; i++) {
		port.inject(incomingTextNode(B_JID, 'IN-1'))
	}

	await waitFor(
		() => events.decryptFailures.filter((e) => e.code === 'signal/decrypt-failed').length === 3,
		'three redelivery decrypt failures surfaced'
	)
	await settle()
	assert.equal(events.escalations.length, 0, 'no escalation from redeliveries of a known commit failure')
	assert.deepEqual(signal.resetPeerIds, [], 'the healthy session was not reset over a store problem')
	// Batch 3.0.25 amendment (HB-609 add. 96): the recoverable
	// record now draws a recovery receipt on the decrypt-failed
	// redeliveries — the peer re-encrypts fresh, so the message
	// is recovered instead of lost; escalation/reset stay off.
	assert.equal(port.receipts().filter((node) => node.attrs?.type === 'retry').length, 3, 'each recoverable redelivery drew its recovery receipt')

	// Control: with the store recovered, healthy text on the same
	// session still decrypts and commits — the session survived.
	signal.failDecrypt = false
	port.inject(incomingTextNode(B_JID, 'H-1'))
	await waitFor(() => events.upserts.length === 1, 'healthy text commits after the storm')
	assert.equal(events.upserts[0].id, 'H-1')
	// 3 recovery receipts (add. 96) + this delivery receipt.
	assert.equal(port.receipts().filter((node) => node.attrs?.type !== 'retry').length, 1, 'the healthy message drew its delivery receipt')
	service.dispose()
})

test('HB-700 control: genuine decrypt failures under new ids still escalate and reset', async () => {
	const { signal, port, events, service } = makeService({ store: new ThrowOnceStore() })
	// Decryption fails before any commit is attempted, so the
	// store's one throw never fires here — the exemption must not
	// swallow genuine failures.
	signal.failDecrypt = true
	for (const id of ['D-1', 'D-2', 'D-3']) {
		port.inject(incomingTextNode(B_JID, id))
	}

	await waitFor(() => events.escalations.length === 1, 'genuine failures still escalate')
	assert.deepEqual(signal.resetPeerIds, [`${B_ID}.0`], 'the session is recovered after genuine failures (HB-1045: the failing device slot is reset)')
	// fix1758 amendment: each diverged-chain failure now draws its
	// own bundled receipt below the threshold too — three receipts
	// for three lost messages; escalation + reset core unchanged.
	assert.equal(port.receipts().filter((node) => node.attrs?.type === 'retry').length, 3, 'one retry receipt per lost message (fix1758)')
	service.dispose()
})

// ---- post-encrypt dispose: HB-698 addendum 5 -----------------------------------

test('HB-698 add.5: a message encrypted while the service is disposed sends no frame and rejects as disposed', async () => {
	const { signal, port, service } = makeService()
	const pending = service.send(B_JID, { text: 'terlambat' })
	pending.catch(() => {})
	await waitFor(() => signal.encryptCalls.length === 1, 'encrypt starts')
	// Dispose while the encryption is still in flight; once it
	// resolves the frame must not leave from a dead service.
	service.dispose()
	signal.encryptCalls[0].gate.resolve()
	await assert.rejects(
		pending,
		(err) => err instanceof KernelError && err.code === 'messages/disposed',
		'the send must surface the structured disposed error'
	)
	assert.equal(port.sent.filter((node) => node.tag === 'message').length, 0, 'no frame left after dispose')
	assert.equal(service.deadLetters().length, 0, 'a disposed send is not recorded as a dead letter')
})

// ---- dispose settles parked lock waiters: HB-698 addendum 6 ----------------------

test('HB-698 add.6: dispose() settles a parked lock waiter with messages/disposed instead of hanging it', async () => {
	const { signal, events, service } = makeService()
	const holder = service.send(B_JID, { text: 'penahan' })
	holder.catch(() => {})
	await waitFor(() => signal.encryptCalls.length === 1, 'holder send in flight')
	const waiter = service.send(B_JID, { text: 'penunggu' })
	waiter.catch(() => {})
	await sleep(50)
	assert.equal(signal.encryptCalls.length, 1, 'waiter encrypt did not start while the holder held the lock')
	service.dispose()
	// The waiter must fail promptly — well inside the 5 s lock
	// bound — not hang until the holder settles.
	const outcome = await Promise.race([
		waiter.then(
			() => 'resolved',
			(err) => (err instanceof KernelError ? err.code : `other:${String(err?.code ?? err)}`)
		),
		sleep(1000).then(() => 'timeout')
	])
	assert.equal(outcome, 'messages/disposed', 'the parked waiter fails with the structured disposed error at dispose')
	assert.equal(events.lockWatchdog.length, 0, 'no watchdog fired for a waiter settled by dispose')
	// Release the holder for a clean shutdown; its own send fails
	// the same way (addendum 5) once its encryption resolves.
	signal.encryptCalls[0].gate.resolve()
	await settle()
})

// ---- retry-cap rollback for SignalError: HB-614 addendum 3 ------------------------

test('HB-614 add.3: a 1:1 retry re-send that fails in encrypt does not burn the retry cap', async () => {
	const { signal, port, events, service } = makeService()
	// Seed the store with a sent message, then break encryption.
	const seed = service.send(B_JID, { text: 'benih' })
	seed.catch(() => {})
	await waitFor(() => signal.encryptCalls.length === 1, 'seed encrypt starts')
	signal.encryptCalls[0].gate.resolve()
	const stored = await seed
	// Every re-send now fails in encrypt (a transient SignalError)
	// before any frame leaves. Receipts are answered one at a time
	// — the cap is charged synchronously per receipt and rolled
	// back only once the re-send fails, so a burst would read the
	// un-rolled-back counts.
	signal.encryptError = new SignalError('signal/encrypt-failed', 'stub: transient encrypt failure')
	for (let i = 0; i < 6; i++) {
		port.inject({ tag: 'receipt', attrs: { type: 'retry', from: B_JID, id: stored.id }, content: [] })
		await waitFor(() => events.receiptFailed.length === i + 1, `receipt ${i + 1} answered with receipt-failed`)
	}

	await settle()
	assert.equal(events.retryNotFound.length, 0, 'no receipt was answered retry-limit: the cap never burned')
	assert.deepEqual(service.deadLetters(), [], 'no dead letter was kept for re-sends that never ran')
	assert.equal(port.sent.filter((node) => node.tag === 'message').length, 1, 'only the seed frame left')
	service.dispose()
})

// ---- send-path shims: FIX303-EXT items 23/24 (hook in sendOnce) ------------------

test('FIX303-EXT item 24 (send hook): legacy buttons convert to the native interactive card on send', async () => {
	const { signal, port, service } = makeService()
	const legacy = { buttons: { contentText: 'pilih', buttons: [{ buttonId: 'b1', displayText: 'Ya' }] } }
	const sendLegacy = service.send(B_JID, legacy)
	sendLegacy.catch(() => {})
	await waitFor(() => signal.encryptCalls.length === 1, 'legacy send encrypt starts')
	signal.encryptCalls[0].gate.resolve()
	const stored = await sendLegacy
	const parsed = sentProtoOf(port, stored.id)
	assert.ok('interactive' in parsed.content, 'the sent frame carries the converted native card')
	assert.ok(!('buttons' in parsed.content), 'no legacy shape left the service')
	assert.deepEqual(stored.content, legacy, 'the stored record keeps the original shape for retry rebuilds')
	// Opt-out: a caller that asks for the legacy shape keeps it.
	const keepLegacy = service.send(B_JID, legacy, { legacyInteractive: true })
	keepLegacy.catch(() => {})
	await waitFor(() => signal.encryptCalls.length === 2, 'opt-out send encrypt starts')
	signal.encryptCalls[1].gate.resolve()
	const kept = await keepLegacy
	assert.ok('buttons' in sentProtoOf(port, kept.id).content, 'the legacy shape is kept when the caller asks for it')
	service.dispose()
})

test('FIX303-EXT item 23 (send hook): LID mentions are rewritten to PN on send', async () => {
	const { signal, port, service } = makeService()
	const PN = '628333@s.whatsapp.net'
	const LID = '111222333@lid'
	port.identity.link(PN, LID)
	const sendMention = service.send(B_JID, { extendedText: { text: 'Halo @111222333', mentions: [LID] } })
	sendMention.catch(() => {})
	await waitFor(() => signal.encryptCalls.length === 1, 'mention send encrypt starts')
	signal.encryptCalls[0].gate.resolve()
	const stored = await sendMention
	assert.deepEqual(sentProtoOf(port, stored.id).content, {
		extendedText: { text: 'Halo @628333', mentions: [PN] }
	})
	service.dispose()
})
