// fix320-g55.test.mjs — batch 3.0.20 group G55 (run-2757, focus 1
// messages-send/relay) regressions, items 703-704: the sendOnce
// shim catch must not swallow the structured legacy-conversion
// refusal (HB-960 addendum 5), and the lock-abandon watchdog must
// consult only the locked chat's own group distribution, not a
// service-global counter (HB-981 addendum 2). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const MEMBER = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (pred, label) => {
	for (let i = 0; i < 1000; i++) {
		if (pred()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

let unhandledCount = 0
process.on('unhandledRejection', () => {
	unhandledCount += 1
})

const makeHarness = (over = {}) => {
	const bus = new TypedBus()
	const events = { deadLetter: [], lockAbandoned: [], distributionFailed: [] }
	bus.on('messages.dead-letter', (payload) => events.deadLetter.push(payload))
	bus.on('messages.lock-abandoned', (payload) => events.lockAbandoned.push(payload))
	bus.on('messages.distribution-failed', (payload) => events.distributionFailed.push(payload))

	const sent = []
	const handlers = new Map()
	const gates = {
		// Tracked sends to this jid hang until releaseTracked() runs.
		trackedHangFor: undefined,
		releaseTracked: undefined,
		// Distribution encrypts for this member hang until releaseDistribution() runs.
		distributionHangFor: undefined,
		releaseDistribution: undefined
	}
	const signal = {
		encryptForPeer: async (peerId, protoBytes) => {
			if (gates.distributionHangFor !== undefined && peerId.includes('628333')) {
				await gates.distributionGate
			}

			return { kind: 'msg', body: new Uint8Array(protoBytes) }
		},
		encryptForGroup: async (_group, protoBytes) => new Uint8Array(protoBytes),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1, 2, 3]), keyId: 1 }),
		rotateGroupSession: async () => ({ distributionMessage: new Uint8Array([4, 5, 6]), keyId: 2 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([0x0a, 0]),
		decryptFromGroup: async () => new Uint8Array([0x0a, 0]),
		resetPeer: async () => {},
		processGroupDistribution: async () => {},
		ownPreKeyBundle: async () => ({
			signedPreKey: {
				keyId: 1,
				keyPair: { publicKey: new Uint8Array(33).fill(7), privateKey: new Uint8Array(32).fill(8) },
				signature: new Uint8Array(64).fill(9)
			},
			preKeys: [{ keyId: 2, keyPair: { publicKey: new Uint8Array(33).fill(10), privateKey: new Uint8Array(32).fill(11) } }]
		}),
		identityKeyPair: async () => ({ publicKey: new Uint8Array(33).fill(12), privateKey: new Uint8Array(32).fill(13) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => sent.push(node),
		sendNodeTracked: async (node) => {
			if (gates.trackedHangFor !== undefined && node.attrs?.to === gates.trackedHangFor) {
				await gates.trackedGate
			}

			sent.push(node)
		},
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		}
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, ...over })
	svc.start()
	const frames = () => sent.filter((node) => node.tag === 'message')
	const lastProtoHex = () => {
		const all = frames()
		if (all.length === 0) {
			return ''
		}

		const enc = all[all.length - 1].content?.find((child) => child.tag === 'enc')
		return enc ? Buffer.from(enc.content).toString('hex') : ''
	}
	return { svc, sent, events, gates, frames, lastProtoHex }
}

// ---- HB-960 addendum 5 ---------------------------------------------------------

test('HB-960 add. 5 fix320-sendonce-legacy-conversion-refusal: a default send refuses legacy input the conversion rejects, and sends no frame', async () => {
	const { svc, events, frames } = makeHarness()
	const content = { buttons: { contentText: 'pilih', buttons: [{ buttonId: 'a b', displayText: 'Ya' }] } }
	// Oracle: the conversion itself refuses this input deterministically.
	assert.throws(() => buildOutgoing(content, { legacyInteractive: false }), hasCode('content/legacy-interactive-invalid'))
	// The default send (no legacyInteractive request) must surface
	// that refusal instead of silently shipping the legacy shape.
	await assert.rejects(svc.send(PEER, content), hasCode('content/legacy-interactive-invalid'))
	assert.equal(frames().length, 0, 'no frame leaves for refused legacy input')
	assert.equal(events.deadLetter.length, 0, 'a caller-input refusal is not a dead letter')
	svc.dispose()
})

test('HB-960 add. 5 fix320-sendonce-legacy-conversion-refusal: valid legacy input still converts by default, and explicit legacy still ships the legacy shape', async () => {
	const { svc, frames, lastProtoHex } = makeHarness()
	const valid = { buttons: { contentText: 'pilih', buttons: [{ buttonId: 'b1', displayText: 'Ya' }] } }
	await svc.send(PEER, valid)
	assert.equal(frames().length, 1, 'the valid default send leaves')
	assert.ok(lastProtoHex().startsWith('ea02'), 'the valid default send carries the converted interactive proto')
	// Explicit legacyInteractive: true keeps the legacy proto —
	// including the whitespace button id the conversion refuses —
	// because the caller asked for the legacy shape by name.
	const legacyOnly = { buttons: { contentText: 'pilih', buttons: [{ buttonId: 'a b', displayText: 'Ya' }] } }
	await svc.send(PEER, legacyOnly, { legacyInteractive: true })
	assert.equal(frames().length, 2, 'the explicit legacy send leaves')
	assert.ok(lastProtoHex().startsWith('d2021832'), 'the explicit legacy send carries the legacy buttons proto')
	svc.dispose()
})

test('HB-960 add. 5 fix320-sendonce-legacy-conversion-refusal: a host reconciler fault stays fail-open and the send still leaves', async () => {
	const { svc, frames } = makeHarness()
	// A plain host fault inside the mention reconciler is a shim
	// fault, not a caller-input refusal: the send must not fail.
	svc.mentionReconciler = {
		reconcile: () => {
			throw new Error('host reconciler fault')
		}
	}
	await svc.send(PEER, { text: 'halo' })
	assert.equal(frames().length, 1, 'the send leaves despite the host reconciler fault')
	svc.dispose()
})

// ---- HB-981 addendum 2 ---------------------------------------------------------

test('HB-981 add. 2 fix320-abandon-per-group-distribution: an unrelated group distribution does not hold the abandon of a stuck chat lock', async () => {
	// lockTimeoutMs 60 -> abandon horizon 600ms. The first send to
	// PEER hangs in its tracked send; an unrelated group
	// distribution starts before the horizon and runs past it.
	const { svc, events, gates } = makeHarness({ lockTimeoutMs: 60 })
	gates.trackedGate = new Promise((resolve) => {
		gates.releaseTracked = resolve
	})
	gates.trackedHangFor = PEER
	const first = svc.send(PEER, { text: 'macet' }).catch((err) => err?.code)
	await sleep(150)
	gates.distributionGate = new Promise((resolve) => {
		gates.releaseDistribution = resolve
	})
	gates.distributionHangFor = MEMBER
	const groupSend = svc.send(GROUP, { text: 'grup' }, { groupMembers: [MEMBER] }).catch((err) => err?.code)
	// Batch 3.0.32 integration: poll for the abandon
	// instead of asserting after a fixed sleep — under
	// coordinator-suite contention the fixed 750ms point
	// raced scheduler delay (the handoff expiry and the
	// watchdog horizon are the same 600ms bound, ~60ms
	// apart in arming), and the assertion read the event
	// list before the watchdog's callback landed. The
	// distribution gate stays held throughout, so the
	// verdict under test is unchanged: the stuck lock
	// abandons on its own horizon while the unrelated
	// distribution is still in flight.
	await waitFor(
		() => events.lockAbandoned.some((event) => event.chatId === PEER),
		'the stuck chat lock to be abandoned on its own horizon'
	)
	gates.trackedHangFor = undefined // the follow-up send must not hang too
	try {
		await svc.send(PEER, { text: 'kedua' })
		assert.ok(
			events.lockAbandoned.some((event) => event.chatId === PEER),
			'the stuck chat lock was abandoned on its own horizon'
		)
	} finally {
		gates.releaseTracked()
		gates.releaseDistribution()
		await first
		await groupSend
		svc.dispose()
	}
})

test('HB-981 add. 2 fix320-abandon-per-group-distribution: the locked group own distribution still holds its abandon', async () => {
	// The group send's own per-member distribution hangs past the
	// 600ms horizon: the watchdog must keep re-arming for THIS
	// group, so the next group send cannot interleave its frame.
	const { svc, events, gates, frames } = makeHarness({ lockTimeoutMs: 60 })
	gates.distributionGate = new Promise((resolve) => {
		gates.releaseDistribution = resolve
	})
	gates.distributionHangFor = MEMBER
	const first = svc.send(GROUP, { text: 'satu' }, { groupMembers: [MEMBER], messageId: 'M-1' }).catch((err) => err?.code)
	try {
		await sleep(900) // past the horizon, distribution still in flight
		await assert.rejects(
			svc.send(GROUP, { text: 'dua' }, { groupMembers: [MEMBER], messageId: 'M-2' }),
			hasCode('messages/lock-timeout'),
			'the second group send cannot take the lock mid-distribution'
		)
		assert.equal(events.lockAbandoned.length, 0, 'the lock was never abandoned during its own distribution')
		gates.releaseDistribution()
		await first
		await sleep(100)
		assert.deepEqual(
			frames()
				.filter((node) => node.attrs?.to === GROUP)
				.map((node) => node.attrs.id),
			['M-1'],
			'only the first send produced a group frame, in order'
		)
	} finally {
		gates.releaseDistribution()
		await first
		svc.dispose()
	}
})

test('HB-960 add. 5 / HB-981 add. 2: no unhandled rejection escaped the group', () => {
	assert.equal(unhandledCount, 0)
})
