// fix1527 — HB-1035 addendum 56: a receive stanza
// detached by a dispose+restart mid-queue waited out
// its predecessor's whole pipeline pass (dispose
// cleared its watchdog timer), then ran a second full
// pass — its ACK_DECLINED landed after the settle
// bound declared to the core, whose ack had already
// retired the stanza, so no redelivery ever retried
// the payload. The wait now settles at dispose, a
// second detachment declines at once, and the declared
// bound counts the requeue pass.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const A_JID = '628111@s.whatsapp.net'
const instantSleep = async () => {}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (pred, label, budgetMs = 5000) => {
	for (let waited = 0; waited < budgetMs; waited += 5) {
		if (pred()) return
		await sleep(5)
	}

	if (pred()) return
	throw new Error(`timeout: ${label}`)
}

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo masuk' }).protoBytes
		this.resetPeerIds = []
	}
	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2]), keyId: 100 }
	}
	async encryptForGroup(_g, p) {
		return p
	}
	async encryptForPeer(_p, b) {
		return { kind: 'msg', body: b }
	}
	async processPeerBundle() {}
	async ownPreKeyBundle() {
		const pub = (f) => {
			const o = new Uint8Array(33)
			o[0] = 5
			o.fill(f, 1)
			return o
		}
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}
	async identityKeyPair() {
		const o = new Uint8Array(33)
		o[0] = 5
		o.fill(12, 1)
		return { publicKey: o, privateKey: new Uint8Array(32).fill(13) }
	}
	async registrationId() {
		return 4242
	}
	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}
	async decryptFromGroup() {
		return this.plaintext
	}
	async decryptFromPeer() {
		return this.plaintext
	}
	async processGroupDistribution() {}
	async rememberMessageSecret() {}
}

class DeferredPort {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.handlers = new Map()
		this.receiptFrames = []
		this.sent = []
		this.registrationOptions = []
	}
	sendNode(node) {
		this.sent.push(node)
		if (node.tag === 'receipt') {
			let resolve
			let reject
			const promise = new Promise((res, rej) => {
				resolve = res
				reject = rej
			})
			const frame = { node, resolve, reject, settled: false }
			this.receiptFrames.push(frame)
			return promise
		}

		return undefined
	}
	async query() {
		throw new Error('no query')
	}
	onNode(tag, handler, options) {
		this.registrationOptions.push({ tag, options })
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => { set.delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
	}
	state() {
		return 'registered'
	}
	creds() {
		return { me: { id: A_JID } }
	}
}

const LOCK_MS = 30
const STAGE_MS = 29
const LID = '777001@lid'
const PN = '628222@s.whatsapp.net'
const slowStanza = (id) => ({
	tag: 'message',
	attrs: { from: LID, id, type: 'text' },
	content: [
		...Array.from({ length: 16 }, (_, i) => ({
			tag: 'enc',
			attrs: { v: '2', type: 'pkmsg' },
			content: new Uint8Array([i === 15 ? 0xff : i + 1, 2, 3])
		})),
		{ tag: 'msmsg', attrs: {}, content: new Uint8Array([9, 9, 9]) }
	]
})
const makeRig = () => {
	const signal = new StubSignal()
	signal.decryptCalls = 0
	signal.decryptFromPeer = async (_peerId, _kind, body) => {
		signal.decryptCalls += 1
		await sleep(STAGE_MS)
		if (body[0] === 0xff) return signal.plaintext
		throw new SignalError('no-session', 'stub no session')
	}
	signal.peerSessionInfo = async () => {
		await sleep(STAGE_MS)
		return { registrationId: 4242, baseKey: 'basekey' }
	}
	const port = new DeferredPort(signal)
	port.identity.link(PN, LID)
	const bus = new TypedBus()
	const inner = new MemoryMessageStore()
	const store = {
		upsert: async (c, m) => {
			await sleep(STAGE_MS)
			return inner.upsert(c, m)
		},
		get: async (c, i) => {
			await sleep(STAGE_MS)
			return inner.get(c, i)
		},
		getInbound: async (c, i) => {
			await sleep(STAGE_MS)
			return inner.getInbound(c, i)
		}
	}
	const service = new MessagesService(port, bus, {
		sleep: instantSleep,
		lockTimeoutMs: LOCK_MS,
		store,
		botMessageSecret: async () => {
			await sleep(STAGE_MS)
			return undefined
		}
	})
	service.start()
	return { signal, port, service }
}
const injectTracked = (port, node) => {
	const results = []
	for (const h of [...(port.handlers.get(node.tag) ?? [])]) results.push(h(node))
	return results[0]
}
const declaredBound = (port) => port.registrationOptions.find((r) => r.tag === 'message')?.options?.settleBoundMs

test('the declared settle bound counts the requeue pass', () => {
	const { port, service } = makeRig()
	try {
		// Two pipeline passes (188 units each: 16 candidates
		// x 11 bounded waits + 12 stage units; fix1768 widened
		// the fallback slot set) plus one watchdog wait.
		assert.equal(declaredBound(port), LOCK_MS * 377)
	} finally {
		service.dispose()
	}
})

test('control: no restart settles inside the declared bound', async () => {
	const { port, service } = makeRig()
	try {
		const p1 = injectTracked(port, slowStanza('P-1'))
		const t0 = performance.now()
		const p2 = injectTracked(port, slowStanza('P-2'))
		const r2 = await p2
		const elapsed = performance.now() - t0
		await p1
		assert.notEqual(r2, undefined)
		assert.equal(elapsed < declaredBound(port), true, `elapsed ${Math.round(elapsed)}ms inside bound ${declaredBound(port)}ms`)
	} finally {
		service.dispose()
	}
})

test('restart during the queue wait still settles inside the declared bound', async () => {
	const { signal, port, service } = makeRig()
	try {
		const p1 = injectTracked(port, slowStanza('P-1'))
		await waitFor(() => signal.decryptCalls >= 1, 'S1 enters walk')
		const t0 = performance.now()
		const p2 = injectTracked(port, slowStanza('P-2'))
		await sleep(15)
		service.dispose()
		service.start()
		const r2 = await p2
		const elapsed = performance.now() - t0
		await p1
		assert.notEqual(r2, undefined, 'the stanza declines (bot payload pending) rather than vanishing')
		assert.equal(elapsed < declaredBound(port), true, `elapsed ${Math.round(elapsed)}ms inside bound ${declaredBound(port)}ms`)
	} finally {
		service.dispose()
	}
})
