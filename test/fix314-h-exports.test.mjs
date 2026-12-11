// fix314-h-exports.test.mjs — Batch H regression tests (3.0.14):
// mutable-export sweep + send-queue pacing dispose.
// - HB-988: STREAM_HEADER / PINNED_CERT_ROOT / PAIRING_TRANSITIONS /
//   BUNDLED_WA_VERSION / TOKEN_LOOKUP are frozen or defensive copies;
//   writing through an export cannot poison the internal path.
// - HB-988 add. 1: PN_ONLY_CONTENT_KINDS export is a copy; deleting
//   from it does not switch the PN-only rule off.
// - HB-988 add. 6: TAG / SINGLE_TOKENS / DOUBLE_TOKENS /
//   MESSAGE_ENVELOPE_KEYS / PROCESSABLE_HISTORY_TYPES are frozen;
//   codec, unwrap and the history gate keep their recorded tables.
// - HB-996: SendQueue.dispose() interrupts the pacing wait of an
//   already-shifted entry; its promise and idle() settle at once.
// - Barrel: the media validators and the history inflate cap are
//   reachable from services/index.js like their sibling helpers.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { BUNDLED_WA_VERSION } from '../dist/esm/client/wa-version.js'
import { PN_ONLY_CONTENT_KINDS, resolveOutboundAddress } from '../dist/esm/identity/identity.js'
import { DOUBLE_TOKENS, SINGLE_TOKENS, TAG, TOKEN_LOOKUP, decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	NoiseInitiator,
	NoiseResponder,
	PAIRING_TRANSITIONS,
	PINNED_CERT_ROOT,
	PairingMachine,
	STREAM_HEADER,
	buildStreamIntro,
	ed25519Sign,
	encodeCertificateDetails,
	generateEd25519KeyPair,
	generateX25519KeyPair
} from '../dist/esm/kernel/session/index.js'
import {
	HistorySyncService,
	MAX_HISTORY_SYNC_INFLATED_BYTES,
	PROCESSABLE_HISTORY_TYPES,
	isAllowedMediaHost,
	isValidMediaDirectPath,
	isValidMediaDownloadUrl
} from '../dist/esm/services/index.js'
import { MESSAGE_ENVELOPE_KEYS, unwrapMessageRecord } from '../dist/esm/services/message-proto.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'

// Frozen writes throw in module (strict) code; copy writes succeed.
// Either way the internal path must be unaffected — that is the point.
const tryMutate = (mutate) => {
	try {
		mutate()
	} catch {
		// Frozen export refusing the write is a passing outcome.
	}
}

const FAR_FUTURE = 4_102_444_800

const buildAttackerChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateEd25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		issuer: PINNED_CERT_ROOT.issuer,
		expires: FAR_FUTURE,
		subject: 'attacker-intermediate',
		key: intermediatePair.publicKey,
		issuerSerial: 0
	})
	const leafDetails = encodeCertificateDetails({
		serial: 2,
		issuer: 'attacker-intermediate',
		expires: FAR_FUTURE,
		subject: 'attacker-server',
		key: serverIdentity.publicKey,
		issuerSerial: 1
	})
	return {
		intermediate: { details: intermediateDetails, signature: ed25519Sign(rootPair, intermediateDetails) },
		leaf: { details: leafDetails, signature: ed25519Sign(intermediatePair, leafDetails) }
	}
}

test('HB-988: mutating STREAM_HEADER / PINNED_CERT_ROOT exports does not poison intro or cert pin', () => {
	const originalKey = Buffer.from(PINNED_CERT_ROOT.publicKey)
	const attackerRoot = generateEd25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	try {
		STREAM_HEADER[0] = 0
		PINNED_CERT_ROOT.publicKey.set(attackerRoot.publicKey)
		tryMutate(() => {
			PINNED_CERT_ROOT.serial = 99
		})
		assert.equal(Object.isFrozen(PINNED_CERT_ROOT), true)
		assert.deepEqual([...buildStreamIntro()], [87, 65, 6, 3], 'the intro reads private header bytes')

		const responder = new NoiseResponder({
			identity: serverIdentity,
			prologue: buildStreamIntro(),
			certChain: buildAttackerChain(attackerRoot, serverIdentity)
		})
		const initiator = new NoiseInitiator({
			identity: generateX25519KeyPair(),
			prologue: buildStreamIntro(),
			clientPayload: new Uint8Array([1, 2, 3])
		})
		const serverHello = responder.acceptClientHello(initiator.clientHello())
		assert.throws(
			() => initiator.acceptServerHello(serverHello),
			(err) => err.code === 'session/cert-intermediate-signature',
			'the default pin still anchors to the private root, not the mutated export'
		)
	} finally {
		STREAM_HEADER[0] = 87
		PINNED_CERT_ROOT.publicKey.set(originalKey)
	}
})

test('HB-988: PAIRING_TRANSITIONS is frozen with its entries; begin still lands in connecting', () => {
	assert.equal(Object.isFrozen(PAIRING_TRANSITIONS), true)
	assert.equal(PAIRING_TRANSITIONS.every((transition) => Object.isFrozen(transition)), true)
	tryMutate(() => {
		PAIRING_TRANSITIONS[0].to = 'registered'
	})
	tryMutate(() => {
		PAIRING_TRANSITIONS.push({ from: 'idle', event: 'begin', to: 'registered', note: 'poison' })
	})
	const machine = new PairingMachine()
	machine.dispatch('begin')
	assert.equal(machine.state, 'connecting')
})

test('HB-988: BUNDLED_WA_VERSION is frozen; the bundled floor cannot be lowered through the export', () => {
	assert.equal(Object.isFrozen(BUNDLED_WA_VERSION), true)
	tryMutate(() => {
		BUNDLED_WA_VERSION[2] = 0
	})
	assert.deepEqual([...BUNDLED_WA_VERSION], [2, 3000, 1056665813])
})

test('HB-988: TOKEN_LOOKUP export is a defensive copy; encode bytes are unchanged by writing through it', () => {
	const node = { tag: 'iq', attrs: { to: '123@s.whatsapp.net' } }
	const before = encodeNode(node)
	TOKEN_LOOKUP.set('iq', { index: 1 })
	tryMutate(() => {
		TOKEN_LOOKUP.get('message').index = 1
	})
	assert.deepEqual(encodeNode(node), before, 'the encoder reads the private lookup')
	assert.equal(decodeNode(before).tag, 'iq')
})

test('HB-988 add. 1: deleting from the PN_ONLY_CONTENT_KINDS export does not switch the PN-only rule off', () => {
	PN_ONLY_CONTENT_KINDS.delete('buttons')
	const decision = resolveOutboundAddress({
		contentKind: 'buttons',
		address: '123456@lid',
		alternateAddress: '628123@s.whatsapp.net'
	})
	assert.equal(decision.rule, 'pn-only-content')
	assert.equal(decision.address, '628123@s.whatsapp.net')
	const held = resolveOutboundAddress({ contentKind: 'buttons', address: '123456@lid' })
	assert.equal(held.held, true)
})

test('HB-988 add. 6: TAG / SINGLE_TOKENS / DOUBLE_TOKENS are frozen; codec round-trip is unpoisoned', () => {
	assert.equal(Object.isFrozen(TAG), true)
	assert.equal(Object.isFrozen(SINGLE_TOKENS), true)
	assert.equal(Object.isFrozen(DOUBLE_TOKENS), true)
	assert.equal(DOUBLE_TOKENS.every((dictionary) => Object.isFrozen(dictionary)), true)
	tryMutate(() => {
		TAG.LIST_8 = 0
	})
	tryMutate(() => {
		SINGLE_TOKENS[19] = 'poisoned'
	})
	tryMutate(() => {
		DOUBLE_TOKENS[0][11] = 'poisoned'
	})
	const node = { tag: 'message', attrs: { type: 'retry', to: '123@s.whatsapp.net' } }
	const decoded = decodeNode(encodeNode(node))
	assert.equal(decoded.tag, 'message')
	assert.equal(decoded.attrs.type, 'retry')
})

test('HB-988 add. 6: MESSAGE_ENVELOPE_KEYS is frozen; envelope unwrap still descends', () => {
	assert.equal(Object.isFrozen(MESSAGE_ENVELOPE_KEYS), true)
	tryMutate(() => {
		MESSAGE_ENVELOPE_KEYS.splice(MESSAGE_ENVELOPE_KEYS.indexOf('ephemeralMessage'), 1)
	})
	const unwrapped = unwrapMessageRecord({ ephemeralMessage: { message: { conversation: 'hi' } } })
	assert.deepEqual(unwrapped.envelopes, ['ephemeralMessage'])
	assert.deepEqual(unwrapped.record, { conversation: 'hi' })
})

test('HB-988 add. 6: PROCESSABLE_HISTORY_TYPES is frozen; the history gate keeps its recorded types', async () => {
	assert.equal(Object.isFrozen(PROCESSABLE_HISTORY_TYPES), true)
	tryMutate(() => {
		PROCESSABLE_HISTORY_TYPES.splice(PROCESSABLE_HISTORY_TYPES.indexOf(3), 1)
	})
	tryMutate(() => {
		PROCESSABLE_HISTORY_TYPES.push(9)
	})
	let predicateCalls = 0
	const service = new HistorySyncService({
		bus: new TypedBus(),
		shouldSyncHistoryMessage: () => {
			predicateCalls += 1
			return false
		}
	})
	try {
		assert.equal(await service.handleNotification({ notification: { syncType: 3 }, fromMe: true }), false)
		assert.equal(predicateCalls, 1, 'RECENT still passes the processable gate to the predicate')
		assert.equal(await service.handleNotification({ notification: { syncType: 9 }, fromMe: true }), false)
		assert.equal(predicateCalls, 1, 'a foreign sync type is still refused at the gate')
	} finally {
		service.dispose()
	}
})

test('HB-996: dispose interrupts the pacing wait of a shifted entry; entry and idle settle at once', async () => {
	const sent = []
	const queue = new SendQueue(
		async (chatId) => {
			sent.push(chatId)
			return chatId
		},
		{ minDelayMs: 5000 }
	)
	assert.equal(await queue.send('111@s.whatsapp.net', { text: 'one' }), '111@s.whatsapp.net')
	const second = queue.send('222@s.whatsapp.net', { text: 'two' })
	const secondOutcome = second.then(
		() => 'resolved',
		(err) => err.code
	)
	// Let the pump shift the second entry into its pacing wait.
	await new Promise((resolve) => setImmediate(resolve))
	const idle = queue.idle()
	queue.dispose()
	const settled = await Promise.race([
		Promise.all([secondOutcome, idle.then(() => 'idle')]),
		new Promise((resolve) => setTimeout(() => resolve('hung'), 1000))
	])
	assert.deepEqual(settled, ['runtime/send-queue-disposed', 'idle'])
	assert.deepEqual(sent, ['111@s.whatsapp.net'], 'the pacing entry was never sent')
})

test('HB-996: dispose also cuts short an injected pacing sleep that never resolves', async () => {
	const queue = new SendQueue(async (chatId) => chatId, {
		minDelayMs: 5000,
		sleep: () => new Promise(() => {})
	})
	assert.equal(await queue.send('111@s.whatsapp.net', { text: 'one' }), '111@s.whatsapp.net')
	const secondOutcome = queue.send('222@s.whatsapp.net', { text: 'two' }).then(
		() => 'resolved',
		(err) => err.code
	)
	await new Promise((resolve) => setImmediate(resolve))
	queue.dispose()
	const settled = await Promise.race([
		secondOutcome,
		new Promise((resolve) => setTimeout(() => resolve('hung'), 1000))
	])
	assert.equal(settled, 'runtime/send-queue-disposed')
	await queue.idle()
})

test('barrel: media validators and the history inflate cap are exported from services/index.js', () => {
	assert.equal(isAllowedMediaHost('mmg.whatsapp.net'), true)
	assert.equal(isAllowedMediaHost('evil.example.test'), false)
	assert.equal(isValidMediaDirectPath('/v/t62/file.enc'), true)
	assert.equal(isValidMediaDirectPath('/v/../file.enc'), false)
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net/v/t62/file.enc'), true)
	assert.equal(isValidMediaDownloadUrl('https://evil.example.test/v/t62/file.enc'), false)
	assert.equal(MAX_HISTORY_SYNC_INFLATED_BYTES, 256 * 1024 * 1024)
})
