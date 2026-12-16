// fix325-send-queue-relay.test.mjs — batch 3.0.25 SEND
// regressions: HB-676 addendum 123 (send-queue zombie wake
// on arrival, zombie cap, dispose verdict may-still-
// deliver), HB-729 addendum 22 (unknown keys at queue and
// relay boundaries), HB-1043 addendum 14 (relay port
// awaits bounded). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	AudioNormalizer,
	BroadcastRelay,
	KeepInChat,
	buildLocationButtonCard,
	buildStickerReaction,
	sendLocationButtonCard,
	sendStickerReaction,
	sendViewOnceText,
	validateAudioNormalizeParams,
	validateKeepMessageKey
} from '../dist/esm/services/relay-extras.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'

const A = '628111@s.whatsapp.net'
const B = '628222@s.whatsapp.net'
const within = async (promise, ms) =>
	Promise.race([
		promise.then(
			(value) => ({ settled: true, value }),
			(error) => ({ settled: true, error })
		),
		new Promise((resolve) => setTimeout(() => resolve({ settled: false }), ms))
	])

test('HB-676 addendum 123: an entry for an unblocked chat wakes past another chat zombie', async () => {
	let releaseA
	const gateA = new Promise((resolve) => {
		releaseA = resolve
	})
	const started = []
	const queue = new SendQueue(
		async (chatId) => {
			started.push(chatId)
			if (chatId === A) await gateA
			return chatId
		},
		{ portTimeoutMs: 20 }
	)
	const first = queue.send(A, { text: 'a1' })
	await assert.rejects(first, (error) => error.code === 'runtime/send-queue-port-timeout')
	// A2 queues behind A's zombie; B arrives after the pump
	// is already waiting on the zombie.
	const second = queue.send(A, { text: 'a2' })
	await new Promise((r) => setTimeout(r, 30))
	const third = queue.send(B, { text: 'b1' })
	const outcome = await within(third, 1000)
	assert.equal(outcome.settled, true, 'the B entry settles without waiting for A zombie')
	assert.equal(outcome.value, B)
	releaseA()
	await within(second, 1000)
	queue.dispose()
})

test('HB-676 addendum 123: the zombie map is capped', async () => {
	// Addendum 138 superseded the eviction that used to
	// enforce this cap (evicting released a live chat's
	// serial slot): the cap now holds at the pump, so the
	// first 1000 sends time out into zombies and the rest
	// stay queued behind the cap instead of starting.
	const queue = new SendQueue(() => new Promise(() => {}), { portTimeoutMs: 1, maxQueueSize: 100000 })
	const sends = []
	for (let i = 0; i < 1005; i += 1) {
		sends.push(queue.send(`628${100000 + i}@s.whatsapp.net`, { text: 'x' }).catch((e) => e))
	}
	const settled = await within(Promise.all(sends.slice(0, 1000)), 5000)
	assert.equal(settled.settled, true, 'the first 1000 sends reached their timeout verdicts')
	assert.ok(settled.value.every((e) => e.code === 'runtime/send-queue-port-timeout'))
	assert.equal(queue.zombieCount, 1000, `zombies capped at 1000, saw ${queue.zombieCount}`)
	const queued = await within(Promise.all(sends.slice(1000)), 100)
	assert.equal(queued.settled, false, 'sends past the cap stay queued while every zombie hangs')
	queue.dispose()
	const disposed = await Promise.all(sends.slice(1000))
	assert.ok(disposed.every((e) => e.code === 'runtime/send-queue-disposed'), 'dispose verdicts reach the queued sends')
})

test('HB-676 addendum 123: the dispose verdict for an in-flight call is may-still-deliver', async () => {
	const queue = new SendQueue(() => new Promise(() => {}), { portTimeoutMs: 60000 })
	const pending = queue.send(A, { text: 'x' })
	await new Promise((r) => setTimeout(r, 10))
	queue.dispose()
	await assert.rejects(pending, (error) => error.code === 'runtime/send-queue-disposed' && error.context?.mayStillDeliver === true)
})

test('HB-729 addendum 22: unknown keys are refused at queue and relay boundaries', async () => {
	assert.throws(() => new SendQueue(async () => {}, { portTimoutMs: 5 }), (error) => error.code === 'runtime/send-queue-invalid-options')
	const relay = new BroadcastRelay({ send: async () => ({}) })
	await assert.rejects(relay.relay(['123@broadcast'], { text: 'x' }, { sendTimoutMs: 5 }), (error) => error.code === 'service/invalid-request')
	assert.throws(() => validateAudioNormalizeParams({ targetLufs: -16, truePeak: -1 }), (error) => error.code === 'service/audio-normalize-invalid-params')
	assert.throws(() => validateKeepMessageKey({ chat: A, id: 'K1', fromMe: true, remoteJid: A }), (error) => error.code === 'service/keep-in-chat-invalid-key')
	assert.throws(
		() => buildLocationButtonCard({ latitude: 1, longitude: 2, name: 'x', buttonText: 'go' }),
		(error) => error.code === 'content/location-card-invalid-spec'
	)
	assert.throws(
		() => buildStickerReaction({ chat: A, id: 'K1', stanzaId: 'K1' }, '👍'),
		(error) => error.code === 'content/sticker-reaction-invalid-key'
	)
})

test('HB-1043 addendum 14: a sender port that never settles is bounded', async () => {
	const hangingSender = { send: () => new Promise(() => {}) }
	const outcome = await within(sendLocationButtonCard(hangingSender, A, { latitude: 1, longitude: 2, name: 'x' }, { timeoutMs: 30 }), 2000)
	assert.equal(outcome.settled, true, 'the location card settles')
	assert.equal(outcome.error?.code, 'service/sender-timeout')
	assert.equal(outcome.error?.context?.mayStillDeliver, true)

	const outcome2 = await within(sendViewOnceText(() => new Promise(() => {}), A, 'hi', undefined, { timeoutMs: 30 }), 2000)
	assert.equal(outcome2.error?.code, 'service/sender-timeout')

	const outcome3 = await within(sendStickerReaction(hangingSender, A, { chat: A, id: 'K1' }, '👍', undefined, { timeoutMs: 30 }), 2000)
	assert.equal(outcome3.error?.code, 'service/sender-timeout')
})

test('HB-1043 addendum 14: audio processor and keep port awaits are bounded', async () => {
	const normalizer = new AudioNormalizer(() => new Promise(() => {}), { timeoutMs: 30 })
	const outcome = await within(normalizer.normalizeAudio(new Uint8Array([1, 2, 3])), 2000)
	assert.equal(outcome.settled, true)
	assert.equal(outcome.error?.code, 'service/audio-normalize-processor-timeout')

	const keep = new KeepInChat({ setKept: () => new Promise(() => {}) }, { timeoutMs: 30 })
	const outcome2 = await within(keep.keepMessage({ chat: A, id: 'K1' }), 2000)
	assert.equal(outcome2.settled, true)
	assert.equal(outcome2.error?.code, 'service/keep-in-chat-port-timeout')
	assert.equal(outcome2.error?.context?.mayStillDeliver, true)
})

test('HB-1043 addendum 14: a second-send timeout on the location card is partial delivery', async () => {
	let calls = 0
	const sender = {
		send: async () => {
			calls += 1
			if (calls === 1) return { id: 'LOC1' }
			return new Promise(() => {})
		}
	}
	const outcome = await within(sendLocationButtonCard(sender, A, { latitude: 1, longitude: 2, name: 'x' }, { timeoutMs: 30 }), 2000)
	assert.equal(outcome.settled, true)
	assert.equal(outcome.error?.code, 'content/location-card-partial')
	assert.equal(outcome.error?.context?.locationSent, true)
})
