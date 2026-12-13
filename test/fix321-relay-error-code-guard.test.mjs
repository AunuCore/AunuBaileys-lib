// fix321-relay-error-code-guard.test.mjs — 3.0.21 regression
// tests (batch 321, item 52): HB-1004 addendum 186 — four
// failure-capture sites in relay-extras/scheduled read
// `err.code` directly after an instanceof check, so a
// KernelError whose code getter throws escaped the capture
// block as a raw Error (later broadcast recipients were never
// attempted; the structured partial-delivery error was
// replaced). Every site now reads the code through the guarded
// safeErrorCode helper; an unreadable code degrades to the
// site's fallback, and the NACK predicate answers false.
// Fully offline; fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { BroadcastRelay, sendLocationButtonCard } from '../dist/esm/services/relay-extras.js'
import { decodeScheduledMessage, encodeScheduledMessage, generateRevealKey, isScheduledNack419 } from '../dist/esm/services/scheduled.js'

const PEER = '628222@s.whatsapp.net'

/** A KernelError whose code read throws — the addendum-186 probe shape. */
const evilCodeError = () => {
	const error = new KernelError('service/evil', 'evil code getter')
	Object.defineProperty(error, 'code', {
		get() {
			throw new Error('code boom')
		}
	})
	return error
}

test('HB-1004 add. 186: a throwing code getter in one broadcast recipient does not abort the fan-out', async () => {
	const attempted = []
	const sender = {
		send: async (jid) => {
			attempted.push(jid)
			if (jid === '111@broadcast') {
				throw evilCodeError()
			}

			return {}
		}
	}
	const result = await new BroadcastRelay(sender).relay(['111@broadcast', '222@broadcast', '333@broadcast'], { text: 'hi' })
	assert.equal(attempted.length, 3)
	assert.equal(result.delivered.length, 2)
	assert.equal(result.failures.length, 1)
	assert.equal(result.failures[0].jid, '111@broadcast')
	assert.equal(result.failures[0].code, 'service/broadcast-send-failed')
})

test('HB-1004 add. 186 control: a plain KernelError keeps its own code in the failure entry', async () => {
	const sender = {
		send: async (jid) => {
			if (jid === '111@broadcast') {
				throw new KernelError('service/plain-failure', 'plain')
			}

			return {}
		}
	}
	const result = await new BroadcastRelay(sender).relay(['111@broadcast', '222@broadcast'], { text: 'hi' })
	assert.equal(result.delivered.length, 1)
	assert.equal(result.failures[0].code, 'service/plain-failure')
})

test('HB-1004 add. 186: a throwing code getter on the card send keeps the structured partial-delivery error', async () => {
	const sender = {
		send: async (jid, content) => {
			if (content.location) {
				return { id: 'LOC1' }
			}

			throw evilCodeError()
		}
	}
	await assert.rejects(
		() => sendLocationButtonCard(sender, PEER, { latitude: 1, longitude: 2, name: 'here' }),
		(error) =>
			error instanceof KernelError &&
			error.code === 'content/location-card-partial' &&
			error.context?.locationSent === true &&
			error.context?.locationMessageId === 'LOC1' &&
			error.context?.cause === 'unknown'
	)
})

test('HB-1004 add. 186 control: a plain card failure names its code as the partial cause', async () => {
	const sender = {
		send: async (jid, content) => {
			if (content.location) {
				return { id: 'LOC1' }
			}

			throw new KernelError('service/card-failed', 'card boom')
		}
	}
	await assert.rejects(
		() => sendLocationButtonCard(sender, PEER, { latitude: 1, longitude: 2, name: 'here' }),
		(error) => error.code === 'content/location-card-partial' && error.context?.cause === 'service/card-failed'
	)
})

test('HB-1004 add. 186: isScheduledNack419 answers false on an unreadable code, true on the real NACK', () => {
	assert.equal(isScheduledNack419(evilCodeError()), false)
	assert.equal(isScheduledNack419(new KernelError('scheduled/nack-419', 'nack')), true)
	assert.equal(isScheduledNack419(new KernelError('scheduled/nack', 'nack')), false)
	assert.equal(isScheduledNack419(new Error('plain')), false)
	assert.equal(isScheduledNack419(undefined), false)
})

test('HB-1004 add. 186 control: an undecodable scheduled payload still answers the structured invalid-envelope', () => {
	const key = generateRevealKey()
	const envelope = encodeScheduledMessage(
		{ chatId: PEER, content: { text: 'later' }, sendAtSeconds: 1_700_000_600, nowSeconds: 1_700_000_000 },
		key
	)
	// Flip a payload byte: decryption authentication fails first,
	// so decode answers a structured scheduled error either way —
	// never a raw throw.
	const tampered = new Uint8Array(envelope.bytes)
	tampered[tampered.length - 1] ^= 0xff
	assert.throws(
		() => decodeScheduledMessage(tampered, key),
		(error) => error instanceof KernelError && error.code.startsWith('scheduled/')
	)
})
