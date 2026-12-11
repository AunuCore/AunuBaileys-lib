// fix315-b-relay.test.mjs — 3.0.15 regression tests (heartbeat
// run-2554, messages-send/relay focus):
// - HB-1004 add. 52: alias/getter residue across relay/queue port
//   boundaries — the broadcast messageSecret, the location-card
//   result id read, the keep-in-chat key, the audio normaliser
//   audio/params, the view-once protoBytes and the send-queue
//   content all rode as live aliases.
// Fully offline; fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	AudioNormalizer,
	BroadcastRelay,
	KeepInChat,
	sendLocationButtonCard,
	sendViewOnceText
} from '../dist/esm/services/relay-extras.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))
const PEER = '628222@s.whatsapp.net'
const interactive = { interactive: { bodyText: 'x', buttons: [{ name: 'cta', paramsJson: '{"id":"a"}' }] } }

test('HB-1004 add. 52: the broadcast secret is copied per recipient and into the result', async () => {
	const seen = []
	const sender = {
		send: async (jid, content, opts) => {
			seen.push(opts.messageSecret ? opts.messageSecret[0] : -1)
			if (opts.messageSecret) opts.messageSecret[0] = 0xee
			return {}
		}
	}
	const result = await new BroadcastRelay(sender).relay(['111@broadcast', '222@broadcast'], interactive)
	assert.equal(seen[1], seen[0], 'the second recipient stamps the original secret, not the mutated one')
	assert.equal(result.messageSecret[0], seen[0])
	assert.equal(result.delivered.length, 2)
})

test('HB-1004 add. 52: a clean broadcast still stamps one shared secret value', async () => {
	const seen = []
	const sender = {
		send: async (jid, content, opts) => {
			seen.push(opts.messageSecret?.[0] ?? -1)
			return {}
		}
	}
	const result = await new BroadcastRelay(sender).relay(['111@broadcast', '222@broadcast'], interactive)
	assert.equal(seen[0], seen[1])
	assert.equal(result.messageSecret[0], seen[0])
})

test('HB-1004 add. 52: the location result id is read once, a throwing getter keeps the partial error', async () => {
	let reads = 0
	const sender = {
		send: async (jid, content) => {
			if (content.location) {
				return {
					get id() {
						reads += 1
						if (reads > 1) throw new Error('id getter boom')
						return 'LOC1'
					}
				}
			}

			throw Object.assign(new Error('card fail'), { code: 'x/card' })
		}
	}
	await assert.rejects(
		sendLocationButtonCard(sender, PEER, { latitude: 1, longitude: 2, name: 'Here' }),
		(error) =>
			error?.code === 'content/location-card-partial' &&
			error.context?.locationSent === true &&
			error.context?.locationMessageId === 'LOC1'
	)
	assert.equal(reads, 1)
})

test('HB-1004 add. 52: a plain location id still rides the partial error', async () => {
	const sender = {
		send: async (jid, content) => {
			if (content.location) return { id: 'LOC1' }
			throw Object.assign(new Error('card fail'), { code: 'x/card' })
		}
	}
	await assert.rejects(
		sendLocationButtonCard(sender, PEER, { latitude: 1, longitude: 2, name: 'Here' }),
		(error) => error?.code === 'content/location-card-partial' && error.context?.locationMessageId === 'LOC1'
	)
})

test('HB-1004 add. 52: the keep-in-chat key is copied across the port boundary', async () => {
	const port = {
		setKept: async ({ key }) => {
			key.chat = '628999@s.whatsapp.net'
			key.id = 'HACKED'
		}
	}
	const result = await new KeepInChat(port).keepMessage({ chat: PEER, id: 'M1' })
	assert.equal(result.key.chat, PEER)
	assert.equal(result.key.id, 'M1')
})

test('HB-1004 add. 52: the audio normaliser copies audio and params across the processor boundary', async () => {
	const processor = async ({ audio, params }) => {
		params.targetLufs = 999
		audio[0] = 0xee
		return new Uint8Array([7])
	}
	const input = new Uint8Array([1, 2])
	const result = await new AudioNormalizer(processor).normalizeAudio(input, { targetLufs: -16 })
	assert.equal(result.params.targetLufs, -16)
	assert.equal(input[0], 1)
	assert.deepEqual([...result.audio], [7])
})

test('HB-1004 add. 52: sendViewOnceText hands the sender a copy of the protoBytes', async () => {
	const sender = async (jid, bytes) => {
		bytes[0] = 0xee
	}
	const result = await sendViewOnceText(sender, PEER, 'secret')
	assert.notEqual(result.protoBytes[0], 0xee)
})

test('HB-1004 add. 52: the send queue snapshots content at enqueue', async () => {
	const received = []
	let release
	let fakeNow = 0
	const queue = new SendQueue(
		async (chatId, content) => {
			received.push(content.text)
			return 1
		},
		{
			minDelayMs: 1000,
			now: () => fakeNow,
			sleep: (ms) =>
				new Promise((resolve) => {
					release = () => {
						fakeNow += ms
						resolve()
					}
				})
		}
	)
	const content = { text: 'original' }
	const first = queue.send(PEER, { text: 'first' })
	await tick()
	const second = queue.send(PEER, content)
	content.text = 'MUTATED-AFTER-ENQUEUE'
	for (let i = 0; i < 20 && received.length < 2; i++) {
		if (release) release()
		await tick()
	}

	await first
	await second
	assert.deepEqual(received, ['first', 'original'])
	queue.dispose()
})

test('HB-1004 add. 52: a clean queued send still delivers its content', async () => {
	const received = []
	const queue = new SendQueue(async (chatId, content) => {
		received.push(content.text)
		return 1
	})
	await queue.send(PEER, { text: 'original' })
	assert.deepEqual(received, ['original'])
	queue.dispose()
})
