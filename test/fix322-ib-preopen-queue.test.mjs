// HB-1035 addendum 14, facet 5: ib pre-open queue.
//
// An ib stanza arriving in the early-frame window (handshake
// cipher up, session not yet open) used to hit handleIb's
// isOpen guard and vanish — the server's first
// offline_preview/dirty could be dropped before the session
// even opened. The fix queues server ib stanzas (bounded)
// and replays them once the session opens; nothing is
// processed pre-open. This test uses a synchronous transport
// (the fix303 pattern) so the early stanzas deterministically
// land in the pre-open window: delivered inside the client's
// own finish send, buffered as early frames, routed before
// open. Pre-fix, both stanzas are dropped: no offline_batch,
// no dirty clean, the sync mark never advances.

import { test } from 'node:test'
import assert from 'node:assert/strict'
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

const FAR_FUTURE = 4_102_444_800

const waitFor = async (predicate, label, timeoutMs = 30_000) => {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		if (predicate()) {
			return
		}

		if (Date.now() > deadline) {
			throw new Error(`timed out waiting for ${label}`)
		}

		await new Promise((resolve) => setTimeout(resolve, 15))
	}
}

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: FAR_FUTURE,
		key: intermediatePair.publicKey,
		issuerSerial: 0
	})
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({
		serial: 2,
		notAfter: FAR_FUTURE,
		key: serverIdentity.publicKey
	})
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}

const makeRig = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	return {
		rootPair,
		serverIdentity,
		certChain: buildChain(rootPair, serverIdentity),
		receivedPlain: [],
		earlyStanzas: [],
		script: (node) => {
			if (node.tag === 'iq' && node.attrs?.id) {
				const first = Array.isArray(node.content) ? node.content[0] : undefined
				const content =
					first?.tag === 'digest'
						? [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }]
						: first?.tag === 'count'
							? [{ tag: 'count', attrs: { value: '50' } }]
							: first?.tag === 'props'
								? [{ tag: 'props', attrs: { hash: 'hash-1' } }]
								: []
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? 's.whatsapp.net' }, content }
			}

			return undefined
		}
	}
}

class SyncTransport {
	constructor(rig) {
		this.rig = rig
		this._state = 'idle'
		this.dataHandlers = new Set()
		this.closeHandlers = new Set()
		this.errorHandlers = new Set()
		this.responder = new NoiseResponder({
			identity: rig.serverIdentity,
			prologue: STREAM_HEADER,
			certChain: rig.certChain
		})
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

				this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				// Early stanzas land inside the client's finish
				// send: pre-open by construction.
				for (const stanza of this.rig.earlyStanzas) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(stanza))))
				}

				continue
			}

			const node = decodeNode(this.cipher.decrypt(frame))
			this.rig.receivedPlain.push(node)
			const reply = this.rig.script(node)
			if (reply) {
				this.deliver(frameMessage(this.cipher.encrypt(encodeNode(reply))))
			}
		}
	}

	deliver(bytes) {
		for (const handler of [...this.dataHandlers]) {
			handler(bytes)
		}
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

const rawPair = () => {
	const pair = generateX25519KeyPair()
	return { public: pair.publicKey, private: pair.privateKey }
}

test('HB-1035 add. 14: ib stanzas arriving before open are queued and replayed after open', async () => {
	const rig = makeRig()
	// HB-1035 add. 22: housekeeping (and the ib replay riding
	// it) launches behind the success stanza — the rig sends
	// one in the same early-frame window.
	rig.earlyStanzas = [
		{ tag: 'success', attrs: { t: '1700000000' }, content: [] },
		{ tag: 'ib', attrs: {}, content: [{ tag: 'offline_preview', attrs: {} }] },
		{ tag: 'ib', attrs: {}, content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '222' } }] }
	]
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: () => new SyncTransport(rig),
		initialCreds: {
			identityKey: rawPair(),
			noiseKey: rawPair(),
			registrationId: 4242,
			me: { id: '6212345@s.whatsapp.net', name: 'Rig User' },
			lastAccountSyncTimestamp: 111
		},
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		const batches = () =>
			rig.receivedPlain.filter(
				(node) => node.tag === 'ib' && Array.isArray(node.content) && node.content[0]?.tag === 'offline_batch'
			)
		const cleans = () =>
			rig.receivedPlain.filter(
				(node) => node.tag === 'iq' && node.attrs?.xmlns === 'urn:xmpp:whatsapp:dirty'
			)
		await waitFor(() => batches().length >= 1, 'offline_batch from the replayed preview')
		assert.equal(batches()[0].content[0].attrs.count, '100')
		await waitFor(() => cleans().length >= 1, 'dirty clean from the replayed mark')
		const clean = cleans()[0]
		assert.equal(clean.attrs.type, 'set')
		assert.equal(clean.content[0].attrs.type, 'account_sync')
		assert.equal(clean.content[0].attrs.timestamp, '111', 'the clean carries the previous persisted mark')
		await waitFor(() => client.creds().lastAccountSyncTimestamp === 222, 'new sync mark persisted')
		// Replay happens after housekeeping launches: the clean
		// lands after the establishment sequence starts (the
		// count iq), per HB-1035 addendum 57.
		const countIndex = rig.receivedPlain.findIndex((node) => node.tag === 'iq' && node.attrs?.xmlns === 'encrypt')
		const cleanIndex = rig.receivedPlain.findIndex((node) => node.tag === 'iq' && node.attrs?.xmlns === 'urn:xmpp:whatsapp:dirty')
		assert.ok(countIndex >= 0 && cleanIndex > countIndex, 'replayed dirty answers after housekeeping launches')
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-1035 add. 14: a peer-spoofed pre-open ib is never queued', async () => {
	const rig = makeRig()
	rig.earlyStanzas = [
		{ tag: 'success', attrs: { t: '1700000000' }, content: [] },
		{
			tag: 'ib',
			attrs: { from: '628999@s.whatsapp.net' },
			content: [{ tag: 'offline_preview', attrs: {} }]
		}
	]
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: () => new SyncTransport(rig),
		initialCreds: {
			identityKey: rawPair(),
			noiseKey: rawPair(),
			registrationId: 4242,
			me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
		},
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// Let housekeeping settle, then prove no batch was drawn.
		await waitFor(
			() => rig.receivedPlain.some((node) => node.tag === 'iq' && node.attrs?.xmlns === 'passive'),
			'housekeeping settled'
		)
		await new Promise((resolve) => setTimeout(resolve, 300))
		const batches = rig.receivedPlain.filter(
			(node) => node.tag === 'ib' && Array.isArray(node.content) && node.content[0]?.tag === 'offline_batch'
		)
		assert.equal(batches.length, 0, 'a peer-spoofed preview draws no batch, queued or not')
	} finally {
		await client.end().catch(() => {})
	}
})
