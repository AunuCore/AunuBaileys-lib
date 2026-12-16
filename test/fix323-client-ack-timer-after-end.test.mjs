// fix323-client-ack-timer-after-end.test.mjs — HB-1035 addendum 19.
//
// performEnd cleared the ack bound timers at teardown start, but
// nodeHandlers.clear() ran after its awaits: a stanza handler
// that called end() itself let routeNode arm a fresh ack bound
// timer after the clear, and end() resolved with the timer still
// registered (invariant A: teardown leaves zero timers). routeNode
// now arms nothing once the client has ended, and performEnd
// repeats the clear after the handlers leave.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	NoiseResponder,
	STREAM_HEADER,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
	xeddsaSign
} from '../dist/esm/kernel/session/index.js'

const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
const sleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const waitFor = async (predicate, label, timeoutMs = 8000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const FAR_FUTURE = 4_102_444_800

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: FAR_FUTURE,
		key: intermediatePair.publicKey,
		issuerSerial: 0
	})
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({ serial: 2, notAfter: FAR_FUTURE, key: serverIdentity.publicKey })
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}

class FakeTransport {
	constructor(rig) {
		this.rig = rig
		this._state = 'idle'
		this.dataHandlers = new Set()
		this.closeHandlers = new Set()
		this.errorHandlers = new Set()
		this.responder = new NoiseResponder({ identity: rig.serverIdentity, prologue: STREAM_HEADER, certChain: rig.certChain })
		this.reassembler = new FrameReassembler()
		this.cipher = undefined
		this.introChecked = false
		this.helloDone = false
	}

	get state() {
		return this._state
	}

	async connect() {
		this._state = 'open'
	}

	send(data) {
		if (this._state !== 'open') {
			throw new Error('fake transport not open')
		}

		let chunk = data
		if (!this.introChecked) {
			this.introChecked = true
			chunk = chunk.subarray(STREAM_HEADER.length)
		}

		for (const frame of this.reassembler.push(chunk)) {
			if (!this.cipher) {
				if (!this.helloDone) {
					this.helloDone = true
					this.deliver(frameMessage(this.responder.acceptClientHello(frame)))
					continue
				}

				const finish323 = this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				if (payloadIsLogin(finish323.clientPayload)) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				}
				continue
			}

			decodeNode(this.cipher.decrypt(frame))
		}
	}

	sendNode(node) {
		this.deliver(frameMessage(this.cipher.encrypt(encodeNode(node))))
	}

	deliver(bytes) {
		queueMicrotask(() => {
			for (const handler of [...this.dataHandlers]) {
				handler(bytes)
			}
		})
	}

	async close() {
		if (this._state === 'closed') {
			return
		}

		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1000, reason: 'closed', unexpected: false })
		}
	}

	dispose() {
		this._state = 'closed'
		this.dataHandlers.clear()
		this.closeHandlers.clear()
		this.errorHandlers.clear()
	}

	onData(handler) {
		this.dataHandlers.add(handler)
		return () => this.dataHandlers.delete(handler)
	}

	onClose(handler) {
		this.closeHandlers.add(handler)
		return () => this.closeHandlers.delete(handler)
	}

	onError(handler) {
		this.errorHandlers.add(handler)
		return () => this.errorHandlers.delete(handler)
	}
}

test('HB-1035 add. 19: a handler calling end() leaves no ack bound timer armed past end()', async () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const rig = { serverIdentity, certChain: buildChain(rootPair, serverIdentity) }
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		reconnect: { enabled: false }
	})
	// Record every timer the client arms from here on: the ack
	// settle bound is 5,000 ms, and an unref'd timer is invisible
	// to the process handle tables, so the arm/clear ledger is
	// the observable.
	const recorded = []
	globalThis.setTimeout = (fn, ms, ...args) => {
		const entry = { delay: ms, cleared: false, fired: false }
		const id = realSetTimeout(
			(...cbArgs) => {
				entry.fired = true
				fn(...cbArgs)
			},
			ms,
			...args
		)
		entry.id = id
		recorded.push(entry)
		return id
	}
	globalThis.clearTimeout = (id) => {
		for (const entry of recorded) {
			if (entry.id === id) {
				entry.cleared = true
			}
		}

		realClearTimeout(id)
	}
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		const closeSeen = []
		client.events.on('close', (payload) => closeSeen.push(payload))
		let ending
		client.session.onNode('message', () => {
			ending = client.end()
			return new Promise(() => {})
		})
		const marker = recorded.length
		holder.transport.sendNode({
			tag: 'message',
			attrs: { id: 'END-1', from: '6212345@s.whatsapp.net', type: 'chat' },
			content: []
		})
		await waitFor(() => ending !== undefined, 'the handler starts end()')
		await ending
		await sleep(30)
		assert.equal(client.session.state(), 'closed')
		assert.equal(closeSeen.length, 1, 'end() announces its single clean close')
		const liveBounds = recorded.slice(marker).filter((entry) => entry.delay === 5000 && !entry.cleared && !entry.fired)
		assert.deepEqual(liveBounds, [], 'no ack bound timer survives end()')
	} finally {
		globalThis.setTimeout = realSetTimeout
		globalThis.clearTimeout = realClearTimeout
		await client.end().catch(() => {})
	}
})
