// fix1391 (HB-1004 addendum 346): the relay-extras port
// verdicts judged typeof alone — a revoked callable send,
// port method, setKept or audio processor passed the verdict
// and then reported a misleading port failure where an
// absent port takes the structured no-sender / no-port /
// no-processor verdict. The pins and verdicts now take the
// liveness probe.

import assert from 'node:assert/strict'
import test from 'node:test'

import { AudioNormalizer, BroadcastListRelay, BroadcastRelay, KeepInChat } from '../dist/esm/services/relay-extras.js'

const revokedFunction = () => {
	const revocable = Proxy.revocable(() => {}, {})
	revocable.revoke()
	return revocable.proxy
}

const codeOf = async (fn) => {
	try {
		await fn()
	} catch (err) {
		return err?.code
	}
	return undefined
}

const KEY = { chat: '628123@s.whatsapp.net', id: 'MSG1', fromMe: false }
const AUDIO = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3, 4])

test('fix1391: a revoked broadcast send takes the no-sender verdict', async () => {
	const relay = new BroadcastRelay({ send: revokedFunction() })
	assert.equal(await codeOf(() => relay.relay(['111@broadcast'], { text: 'hi' })), 'service/broadcast-no-sender')
})

test('fix1391: a revoked list-relay port method takes the no-sender verdict', async () => {
	const relay = new BroadcastListRelay({ sendSenderKey: revokedFunction() })
	const code = await codeOf(() => relay.relay('123@broadcast', ['628123:1@s.whatsapp.net'], { text: 'hi' }))
	assert.ok(code !== undefined && code.includes('no-sender'), `expected a no-sender verdict, got ${code}`)
})

test('fix1391: a revoked keep-in-chat setKept takes the no-port verdict', async () => {
	const keep = new KeepInChat({ setKept: revokedFunction() })
	assert.equal(await codeOf(() => keep.keepMessage(KEY)), 'service/keep-in-chat-no-port')
})

test('fix1391: a revoked audio processor takes the processor-failed verdict', async () => {
	// Amended batch 3.1.6 (fix2313): a revoked processor is unreadable
	// definitive material in the relay domain (getter throws = refusal), so
	// it takes the same verdict as an error-only processor instead of the
	// absent-processor verdict.
	const normalizer = new AudioNormalizer(revokedFunction())
	assert.equal(await codeOf(() => normalizer.normalizeAudio(AUDIO)), 'service/audio-normalize-processor-failed')
})

test('fix1391 control: live ports still work', async () => {
	const sent = []
	const relay = new BroadcastRelay({
		send: async (jid) => {
			sent.push(jid)
			return { ok: true }
		}
	})
	const result = await relay.relay(['111@broadcast'], { text: 'hi' })
	assert.deepEqual(sent, ['111@broadcast'])
	assert.equal(result.delivered.length, 1)

	const kept = []
	const keep = new KeepInChat({ setKept: async (input) => { kept.push(input.keep) } }) // fix2006: void ack; push() number is a refused primitive ack
	await keep.keepMessage(KEY)
	assert.deepEqual(kept, [true])

	const normalizer = new AudioNormalizer(async () => new Uint8Array([9, 9, 9]))
	const normalized = await normalizer.normalizeAudio(AUDIO)
	assert.deepEqual([...normalized.audio], [9, 9, 9])
})
