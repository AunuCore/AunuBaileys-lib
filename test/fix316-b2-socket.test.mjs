// fix316-b2-socket.test.mjs — Batch B2 regression tests for release
// 3.0.16 (socket/pairing + signal/identity cluster):
// - HB-1018 addendum 7: whitespace-only url/tag/challenge value and
//   pairing builder phone/code/ref passed length-only guards, and
//   classifyNodeError compared untrimmed code/text (' 429 ' was not
//   rate-limited, ' ' classified as a node-error).
// - HB-1004 addendum 56: WsTransport and ReconnectManager stored the
//   live options object, so post-construction mutation rewrote a
//   service already running (nextReconnectDelay disagreed with the
//   ReconnectTimer snapshot).
// - HB-1018 addendum 8: whitespace-only groupId/reusePeerId opened
//   ghost signal slots, and resolveOutboundAddress accepted a
//   whitespace address, an empty contentKind, and a padded
//   ' interactive' that bypassed the PN-only rule.
// Fully offline (the one connect attempt targets 127.0.0.1:1).

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { resolveOutboundAddress } from '../dist/esm/identity/index.js'
import {
	buildCompanionFinishNode,
	buildPairingCompanionHelloNode,
	classifyNodeError
} from '../dist/esm/kernel/session/index.js'
import { WsTransport } from '../dist/esm/kernel/transport/index.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const isCode = (code) => (err) => err && err.code === code

test('HB-1018 add. 7: whitespace url/tag/challenge are refused structured, normal values pass', async () => {
	assert.throws(() => createClient({ url: ' ' }), isCode('config/bad-client-options'))
	assert.throws(() => createClient({ url: 'ws://127.0.0.1:1 ' }), isCode('config/bad-client-options'))
	assert.throws(() => createClient({ url: '' }), isCode('config/bad-client-options'))
	const client = createClient({ url: 'ws://127.0.0.1:1' })
	try {
		assert.throws(() => client.onNode(' ', () => {}), isCode('session/bad-node-handler'))
		assert.throws(() => client.onNode('i q', () => {}), isCode('session/bad-node-handler'))
		const off = client.onNode('iq', () => {})
		off()
		// A whitespace challenge fails the value guard itself, not
		// merely the state check a well-formed value reaches.
		assert.throws(() => client.supplyChallenge({ kind: 'qr', value: ' ' }), isCode('session/bad-challenge'))
		assert.throws(() => client.supplyChallenge({ kind: 'qr', value: '' }), isCode('session/bad-challenge'))
		assert.throws(() => client.supplyChallenge({ kind: 'qr', value: 'QR-1' }), isCode('session/bad-challenge-state'))
	} finally {
		await client.dispose()
	}
})

test('HB-1018 add. 7: classifyNodeError trims code/text before comparing', () => {
	assert.equal(classifyNodeError({ code: ' ', text: ' ' }), undefined)
	assert.equal(classifyNodeError({ code: '', text: '' }), undefined)
	const padded = classifyNodeError({ code: ' 429 ', retry_after: '5' })
	assert.equal(padded.code, 'session/rate-limited')
	assert.equal(padded.isRateLimited, true)
	assert.equal(padded.retryAfterMs, 5000)
	const control = classifyNodeError({ code: '429', retry_after: '5' })
	assert.equal(control.isRateLimited, true)
	assert.equal(control.retryAfterMs, 5000)
	const general = classifyNodeError({ code: ' 401 ', text: ' not-authorized ' })
	assert.equal(general.code, 'session/node-error')
	assert.equal(general.context.stanzaCode, '401')
	assert.equal(general.context.stanzaText, 'not-authorized')
})

test('HB-1018 add. 7: pairing builders refuse whitespace phone/code/ref, normal input builds', () => {
	// fix2069 (HB-945 addendum 4): the ephemeral point is judged,
	// so the normal-input control uses a genuine curve point, not
	// the all-zero low-order one.
	const key = Uint8Array.from({ length: 32 }, (_, i) => i + 1)
	assert.throws(
		() => buildPairingCompanionHelloNode({ phone: ' ', code: 'ABCD1234', ephemeralPublicKey: key }),
		isCode('session/bad-pairing-phone')
	)
	assert.throws(
		() => buildPairingCompanionHelloNode({ phone: '628123456789', code: ' ', ephemeralPublicKey: key }),
		isCode('session/bad-pairing-code')
	)
	assert.throws(
		() => buildPairingCompanionHelloNode({ phone: '628123456789', code: 'ABCD 123', ephemeralPublicKey: key }),
		isCode('session/bad-pairing-code')
	)
	const hello = buildPairingCompanionHelloNode({ phone: '628123456789', code: 'ABCD1234', ephemeralPublicKey: key })
	const carriers = hello.content[0].content
	assert.equal(carriers[1].content, '628123456789')
	assert.equal(carriers[2].content, 'ABCD1234')
	assert.throws(() => buildCompanionFinishNode(' '), isCode('session/bad-pairing-ref'))
	assert.throws(() => buildCompanionFinishNode(''), isCode('session/bad-pairing-ref'))
	assert.throws(() => buildCompanionFinishNode('a b'), isCode('session/bad-pairing-ref'))
	assert.throws(() => buildCompanionFinishNode(new Uint8Array(0)), isCode('session/bad-pairing-ref'))
	const finish = buildCompanionFinishNode('ref-1')
	assert.equal(finish.content[0].content[0].content.toString(), 'ref-1')
	// Byte refs stay byte-exact: a space byte is binary content.
	const byteFinish = buildCompanionFinishNode(Buffer.from([0x20, 0x41]))
	assert.deepEqual([...byteFinish.content[0].content[0].content], [0x20, 0x41])
})

test('HB-1004 add. 56: WsTransport snapshots options including nested reconnect', async () => {
	const opts = { url: 'ws://127.0.0.1:1', reconnect: { baseMs: 1000, factor: 2, maxMs: 30000 } }
	const transport = new WsTransport(opts)
	try {
		assert.equal(transport.nextReconnectDelay(), 1000)
		opts.reconnect.baseMs = 7
		assert.equal(transport.nextReconnectDelay(), 1000, 'nested reconnect mutation must not rewrite the delay')
		opts.reconnect = { baseMs: 7 }
		assert.equal(transport.nextReconnectDelay(), 1000, 'replacing reconnect must not rewrite the delay')
		opts.url = '::bad'
		await assert.rejects(
			() => transport.connect(),
			(err) => err.message.includes('ws://127.0.0.1:1') && !err.message.includes('::bad')
		)
	} finally {
		transport.dispose()
	}
	const control = new WsTransport({ url: 'ws://127.0.0.1:1', reconnect: { baseMs: 1000 } })
	assert.equal(control.nextReconnectDelay(), 1000)
	control.dispose()
})

test('HB-1004 add. 56: ReconnectManager snapshots its ports at construction', async () => {
	let used = 'none'
	let socketHook = 'none'
	const mk = (name) => () => {
		used = name
		let closeHandler
		return {
			events: {
				on: (event, handler) => {
					if (event === 'close') {
						closeHandler = handler
					}
					return () => {}
				}
			},
			connect: async () => {
				queueMicrotask(() => closeHandler?.({ unexpected: false }))
			},
			end: async () => {}
		}
	}
	const ropts = {
		connect: mk('first'),
		onSocket: () => {
			socketHook = 'first'
		},
		sleep: async () => {}
	}
	const manager = createReconnectManager(ropts)
	ropts.connect = mk('second')
	ropts.onSocket = () => {
		socketHook = 'second'
	}
	try {
		await manager.start()
		await new Promise((resolve) => setTimeout(resolve, 10))
		assert.equal(used, 'first', 'the validated factory runs, not a post-construction swap')
		assert.equal(socketHook, 'first')
		assert.equal(manager.attempts, 1)
	} finally {
		await manager.dispose()
	}
})

test('HB-1018 add. 8: whitespace groupId/reusePeerId are refused, normal ids work', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(() => provider.createGroupSession(' '), isCode('signal/invalid-group-id'))
	await assert.rejects(() => provider.createGroupSession(' \n\t'), isCode('signal/invalid-group-id'))
	await assert.rejects(
		() => provider.encryptForGroup(' ', new TextEncoder().encode('hi')),
		isCode('signal/invalid-group-id')
	)
	await assert.rejects(() => provider.createGroupSession(''), isCode('signal/invalid-group-id'))
	const created = await provider.createGroupSession('123@g.us')
	assert.ok(created.distributionMessage)
	const other = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(
		() => other.processGroupDistribution(' ', 'sender', created.distributionMessage),
		isCode('signal/invalid-group-id')
	)
	await assert.rejects(
		() => provider.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: ' ' }),
		isCode('signal/invalid-argument')
	)
	await assert.rejects(
		() => provider.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: '' }),
		isCode('signal/invalid-argument')
	)
	const bundle = await provider.ownPreKeyBundle({
		oneTimeCount: 1,
		reuseUnconsumedOneTimeKey: true,
		reusePeerId: '628333'
	})
	assert.equal(bundle.preKeys.length, 1)
})

test('HB-1018 add. 8: resolveOutboundAddress refuses whitespace address/kind/alternate', () => {
	const invalid = isCode('identity/invalid-outbound-input')
	assert.throws(() => resolveOutboundAddress({ address: ' ', contentKind: 'text' }), invalid)
	assert.throws(() => resolveOutboundAddress({ address: '123 @lid', contentKind: 'text' }), invalid)
	assert.throws(() => resolveOutboundAddress({ address: '', contentKind: 'text' }), invalid)
	assert.throws(() => resolveOutboundAddress({ address: '628123@lid', contentKind: '' }), invalid)
	assert.throws(() => resolveOutboundAddress({ address: '628123@lid', contentKind: ' ' }), invalid)
	// The padded kind must not slip past the PN-only set check.
	assert.throws(() => resolveOutboundAddress({ address: '628123@lid', contentKind: ' interactive' }), invalid)
	assert.throws(
		() => resolveOutboundAddress({ address: '628123@lid', contentKind: 'interactive', alternateAddress: ' ' }),
		invalid
	)
	assert.throws(
		() => resolveOutboundAddress({ address: '628123@lid', contentKind: 'interactive', alternateAddress: '' }),
		invalid
	)
	assert.deepEqual(resolveOutboundAddress({ address: '628123@lid', contentKind: 'text' }), {
		address: '628123@lid',
		rewritten: false
	})
	const held = resolveOutboundAddress({ address: '628123@lid', contentKind: 'interactive' })
	assert.equal(held.held, true)
	assert.deepEqual(
		resolveOutboundAddress({ address: '628123@lid', contentKind: 'interactive', alternateAddress: '6281281@s.whatsapp.net' }),
		{ address: '6281281@s.whatsapp.net', rewritten: true, rule: 'pn-only-content' }
	)
})
