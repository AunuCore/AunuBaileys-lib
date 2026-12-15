// fix324-send-queue-zombie-pacing.test.mjs — batch 3.0.24
// SEND regressions: HB-676 addendum 117 (a timed-out port
// call is a zombie — the queue used to start the same chat's
// next send while the zombie could still deliver, breaking
// per-chat order, and idle() settled while delivery was
// still possible) and HB-858 addendum 15 (the pacing wait
// and the start stamp computed the canonical key twice, so
// a canonicalizer learning a new spelling mid-wait split
// the per-chat gap across two keys). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BroadcastRelay } from '../dist/esm/services/relay-extras.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'

const CHAT_A = '628111@s.whatsapp.net'
const CHAT_B = '628222@s.whatsapp.net'
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const within = async (promise, ms) =>
	Promise.race([
		promise.then(
			() => 'settled',
			() => 'settled'
		),
		tick(ms).then(() => 'pending')
	])

test('HB-676 addendum 117: a zombie holds its chat slot, other chats proceed, idle waits', async () => {
	const starts = []
	let releaseHang
	const queue = new SendQueue(
		async (chatId, content) => {
			starts.push(`${chatId}:${content.text}`)
			if (content.text === 'hang') {
				return new Promise((resolve) => {
					releaseHang = resolve
				})
			}
			return content.text
		},
		{ portTimeoutMs: 30 }
	)
	const hanging = queue.send(CHAT_A, { text: 'hang' })
	const sameChat = queue.send(CHAT_A, { text: 'same' })
	const otherChat = queue.send(CHAT_B, { text: 'other' })
	await assert.rejects(
		hanging,
		(error) => error.code === 'runtime/send-queue-port-timeout' && error.context?.mayStillDeliver === true
	)
	assert.equal(await otherChat, 'other', 'another chat proceeds while the zombie is in flight')
	assert.equal(await within(sameChat, 100), 'pending', 'the same-chat entry has not started')
	assert.equal(await within(queue.idle(), 100), 'pending', 'idle waits while delivery is still possible')
	assert.deepEqual(starts, [`${CHAT_A}:hang`, `${CHAT_B}:other`], 'per-chat order holds: no second A start yet')
	releaseHang('delivered-late')
	assert.equal(await sameChat, 'same', 'the same-chat entry starts once the zombie settles')
	assert.deepEqual(starts, [`${CHAT_A}:hang`, `${CHAT_B}:other`, `${CHAT_A}:same`])
	assert.equal(await within(queue.idle(), 500), 'settled')
	queue.dispose()
})

test('HB-676 addendum 117: a zombie that rejects late still frees its chat', async () => {
	let rejectHang
	const queue = new SendQueue(
		async (chatId, content) => {
			if (content.text === 'hang') {
				return new Promise((_, reject) => {
					rejectHang = reject
				})
			}
			return content.text
		},
		{ portTimeoutMs: 30 }
	)
	const hanging = queue.send(CHAT_A, { text: 'hang' })
	const next = queue.send(CHAT_A, { text: 'next' })
	await assert.rejects(hanging, (error) => error.code === 'runtime/send-queue-port-timeout')
	assert.equal(await within(next, 100), 'pending')
	rejectHang(new Error('late failure'))
	assert.equal(await next, 'next')
	assert.equal(await within(queue.idle(), 500), 'settled')
	queue.dispose()
})

test('HB-676 addendum 117: the broadcast timeout failure marks mayStillDeliver', async () => {
	const sender = {
		send: async (jid) => {
			if (jid === '111@broadcast') return new Promise(() => {})
			return {}
		}
	}
	const result = await new BroadcastRelay(sender).relay(['111@broadcast', '222@broadcast'], { text: 'hi' }, { sendTimeoutMs: 30 })
	assert.equal(result.failures.length, 1)
	assert.equal(result.failures[0].code, 'service/broadcast-send-timeout')
	assert.equal(result.failures[0].mayStillDeliver, true, 'the timeout failure warns the call may still deliver')
	assert.equal(result.delivered.length, 1)
})

test('HB-858 addendum 15: a canonicalizer flip mid-wait cannot split the per-chat gap', async () => {
	// The canonicalizer answers the old spelling on the
	// first lookup for CHAT_A and the linked spelling
	// afterwards — the link is learned between the wait
	// lookup and the start stamp.
	const run = async (flip) => {
		let nowMs = 0
		const starts = []
		const calls = new Map()
		const canonicalize = (chatId) => {
			if (!flip || chatId !== CHAT_A) return chatId
			const n = (calls.get(chatId) ?? 0) + 1
			calls.set(chatId, n)
			return n === 1 ? CHAT_A : CHAT_B
		}
		const queue = new SendQueue(
			async (chatId, content) => {
				starts.push({ chatId, text: content.text, at: nowMs })
				return content.text
			},
			{
				perChatDelayMs: 5000,
				canonicalizeChatId: canonicalize,
				now: () => nowMs,
				sleep: async (ms) => {
					nowMs += ms
				}
			}
		)
		await queue.send(CHAT_B, { text: 'first' })
		await queue.send(CHAT_A, { text: 'second' })
		queue.dispose()
		return starts
	}
	const control = await run(false)
	assert.deepEqual(
		control.map((s) => s.at),
		[0, 0],
		'control: distinct chats are not paced against each other'
	)
	const trial = await run(true)
	assert.deepEqual(
		trial.map((s) => s.at),
		[0, 5000],
		'the flipped entry waits the full gap under its final key'
	)
})

test('HB-858 addendum 15 control: a stable canonicalizer still paces same-chat sends', async () => {
	let nowMs = 0
	const starts = []
	const queue = new SendQueue(
		async (chatId, content) => {
			starts.push(nowMs)
			return content.text
		},
		{
			perChatDelayMs: 3000,
			now: () => nowMs,
			sleep: async (ms) => {
				nowMs += ms
			}
		}
	)
	await queue.send(CHAT_A, { text: 'one' })
	await queue.send(CHAT_A, { text: 'two' })
	assert.deepEqual(starts, [0, 3000])
	queue.dispose()
})
