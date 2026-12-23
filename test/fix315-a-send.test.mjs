// fix315-a-send.test.mjs — 3.0.15 regression tests (heartbeat
// run-2554, messages-send focus):
// - HB-698 add. 18: send-path dispose/generation residue — the
//   commit after a tracked sendStanza, the retry attempt boundary,
//   both dead-letter sites, the distribution-failed emit and the
//   pre-lock duplicate check all ran for a dead or stale
//   (dispose+restart) generation.
// Fully offline; fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))
const PEER = '628222@s.whatsapp.net'
const hasCode = (code) => (error) => error?.code === code

const makeHarness = (over = {}) => {
	const bus = new TypedBus()
	const events = []
	for (const name of ['messages.commit-failed-after-send', 'messages.dead-letter', 'messages.distribution-failed']) {
		bus.on(name, (payload) => events.push(`${name}:${payload.code ?? ''}`))
	}

	const sent = []
	const handlers = new Map()
	const state = { encryptCalls: 0, upserts: [], trackedParked: null }
	const signal = {
		encryptForPeer: async () => {
			state.encryptCalls += 1
			return { kind: 'msg', body: new Uint8Array([1]) }
		},
		encryptForGroup: async () => ({ kind: 'skmsg', body: new Uint8Array([1]) }),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([0x0a, 0]),
		decryptFromGroup: async () => new Uint8Array([0x0a, 0]),
		resetPeer: async () => {},
		processGroupDistribution: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		...(over.signal ?? {})
	}
	const store = over.store ?? {
		upsert: (chatId, msg) => {
			state.upserts.push(`${chatId}:${msg.id}`)
		},
		get: () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => { sent.push(node) }, // fix1983: void ack (push number is a refused primitive ack)
		...(over.tracked
			? {
					sendNodeTracked: (node) =>
						new Promise((resolve) => {
							state.trackedParked = () => {
								sent.push(node)
								resolve()
							}
						})
				}
			: {}),
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack (delete boolean is a refused primitive ack)
		}
	}
	const svc = new MessagesService(port, bus, { sleep: over.sleep ?? (async () => {}), store })
	svc.start()
	return { svc, sent, events, state }
}

test('HB-698 add. 18: a clean tracked send still commits and resolves', async () => {
	const h = makeHarness({ tracked: true })
	const pending = h.svc.send(PEER, { text: 'hi' }, { messageId: 'C0' })
	await tick()
	h.state.trackedParked()
	const result = await pending
	assert.equal(result.id, 'C0')
	assert.equal(h.sent.length, 1)
	assert.equal(h.state.upserts.length, 1)
	assert.deepEqual(h.events, [])
	h.svc.dispose()
})

test('HB-698 add. 18: dispose during the tracked sendStanza stops the commit', async () => {
	const h = makeHarness({ tracked: true })
	const pending = h.svc.send(PEER, { text: 'hi' }, { messageId: 'T1' })
	await tick()
	h.svc.dispose()
	h.state.trackedParked()
	await assert.rejects(pending, hasCode('messages/disposed'))
	assert.deepEqual(h.state.upserts, [])
	assert.deepEqual(h.events, [])
})

test('HB-698 add. 18: dispose during sendStanza with a failing store emits nothing', async () => {
	const h = makeHarness({
		tracked: true,
		store: {
			upsert: () => {
				throw new Error('disk gone')
			},
			get: () => undefined
		}
	})
	const pending = h.svc.send(PEER, { text: 'hi' }, { messageId: 'T2' })
	await tick()
	h.svc.dispose()
	h.state.trackedParked()
	await assert.rejects(pending, hasCode('messages/disposed'))
	assert.deepEqual(h.events, [])
})

test('HB-698 add. 18: dispose+restart during retry backoff stops the next attempt encrypt', async () => {
	let releaseSleep
	let first = true
	const h = makeHarness({
		sleep: () =>
			new Promise((resolve) => {
				releaseSleep = resolve
			}),
		signal: {
			encryptForPeer: async () => {
				h.state.encryptCalls += 1
				if (first) {
					first = false
					throw new SignalError('encrypt-failed', 'transient boom')
				}

				return { kind: 'msg', body: new Uint8Array([1]) }
			}
		}
	})
	const pending = h.svc.send(PEER, { text: 'hi' }, { messageId: 'T3' })
	await tick()
	h.svc.dispose()
	h.svc.start()
	releaseSleep()
	await assert.rejects(pending, hasCode('messages/disposed'))
	assert.equal(h.state.encryptCalls, 1)
	assert.equal(h.sent.length, 0)
	assert.equal(h.svc.deadLetters().length, 0)
	assert.deepEqual(h.events, [])
	h.svc.dispose()
})

test('HB-698 add. 18: dispose+restart then a backoff throw records no dead letter', async () => {
	let rejectSleep
	let first = true
	const h = makeHarness({
		sleep: () =>
			new Promise((_, reject) => {
				rejectSleep = reject
			}),
		signal: {
			encryptForPeer: async () => {
				h.state.encryptCalls += 1
				if (first) {
					first = false
					throw new SignalError('encrypt-failed', 'transient boom')
				}

				return { kind: 'msg', body: new Uint8Array([1]) }
			}
		}
	})
	const pending = h.svc.send(PEER, { text: 'hi' }, { messageId: 'T4' })
	await tick()
	h.svc.dispose()
	h.svc.start()
	rejectSleep(new Error('sleep boom'))
	await assert.rejects(pending, hasCode('messages/backoff-failed'))
	assert.equal(h.svc.deadLetters().length, 0)
	assert.deepEqual(h.events, [])
	h.svc.dispose()
})

test('HB-698 add. 18: a clean backoff throw still dead-letters', async () => {
	let first = true
	const h = makeHarness({
		sleep: async () => {
			throw new Error('sleep boom')
		},
		signal: {
			encryptForPeer: async () => {
				if (first) {
					first = false
					throw new SignalError('encrypt-failed', 'transient boom')
				}

				return { kind: 'msg', body: new Uint8Array([1]) }
			}
		}
	})
	await assert.rejects(h.svc.send(PEER, { text: 'hi' }, { messageId: 'C4' }), hasCode('messages/backoff-failed'))
	assert.equal(h.svc.deadLetters().length, 1)
	assert.deepEqual(h.events, ['messages.dead-letter:'])
	h.svc.dispose()
})

test('HB-698 add. 18: dispose+restart during group distribution emits and dead-letters nothing', async () => {
	let rejectEncrypt
	const h = makeHarness({
		signal: {
			encryptForPeer: () =>
				new Promise((_, reject) => {
					rejectEncrypt = reject
				})
		}
	})
	const pending = h.svc.send('120363111@g.us', { text: 'hi' }, { messageId: 'T11', groupMembers: [PEER] })
	await tick()
	h.svc.dispose()
	h.svc.start()
	rejectEncrypt(new SignalError('no-session', 'no session record'))
	// HB-698 addendum 28: the generation guard names the
	// dispose+restart that killed the send, not the session
	// verdict of a dead generation.
	await assert.rejects(pending, hasCode('messages/disposed'))
	assert.deepEqual(h.events, [])
	assert.equal(h.svc.deadLetters().length, 0)
	assert.equal(h.sent.length, 0)
	h.svc.dispose()
})

test('HB-698 add. 18: dispose+restart during the pre-lock duplicate check stops the stale send', async () => {
	let releaseGet
	let getCalls = 0
	const store = {
		upsert: (chatId, msg) => {
			h.state.upserts.push(`${chatId}:${msg.id}`)
		},
		get: () => {
			getCalls += 1
			return getCalls === 1
				? new Promise((resolve) => {
						releaseGet = () => resolve(undefined)
					})
				: undefined
		}
	}
	const h = makeHarness({ store })
	const pending = h.svc.send(PEER, { text: 'hi' }, { messageId: 'T12' })
	await tick()
	h.svc.dispose()
	h.svc.start()
	releaseGet()
	await assert.rejects(pending, hasCode('messages/disposed'))
	assert.equal(h.sent.length, 0)
	assert.deepEqual(h.state.upserts, [])
	assert.equal(h.state.encryptCalls, 0)
	h.svc.dispose()
})
