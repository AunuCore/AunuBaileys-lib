// fix1474 (HB-1057 addendum 9): the device-roster cache keyed its
// slot by the spelling noteDevices was called under. A roster noted
// under the LID form before the LID<->PN link was learned was
// invisible to a send addressed to the PN form afterwards — the
// companion fan-out silently degraded to the addressed device alone,
// with no fanout-failed to show for it. Rosters are now written
// under the canonical name and read across every linked name.
import assert from 'node:assert/strict'
import test from 'node:test'
import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const PEER_LID = '987654321@lid'
const PEER_DEV5 = '987654321:5@lid'
const ME = '628111@s.whatsapp.net'
const ME_LID = '111222333@lid'
const ME_DEV7 = '111222333:7@lid'
const pub = (fill) => {
	const o = new Uint8Array(33)
	o[0] = 5
	o.fill(fill, 1)
	return o
}
const goodBundle = () => ({ signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) }, preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }] })

const makeIdentity = (link) => ({
	pnFor: (j) => {
		if (!link.linked) {
			return undefined
		}

		if (j === PEER_LID) {
			return PEER
		}

		if (j === ME_LID) {
			return ME
		}

		return undefined
	},
	lidFor: (j) => {
		if (!link.linked) {
			return undefined
		}

		if (j === PEER) {
			return PEER_LID
		}

		if (j === ME) {
			return ME_LID
		}

		return undefined
	},
	linkAltClaim: () => false
})

const makeSvc = (identity) => {
	const bus = new TypedBus()
	const events = { fanoutFailed: [] }
	bus.on('messages.fanout-failed', (p) => events.fanoutFailed.push(p))
	const handlers = new Map()
	const sent = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		rotateGroupSession: async () => ({ distributionMessage: new Uint8Array([2]), keyId: 8 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: identity ?? { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => {
			sent.push(n)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	return { svc, events, sent }
}
const fanoutTargets = (frame) => {
	const parts = (frame.content ?? []).find((c) => c.tag === 'participants')
	return parts === undefined ? [frame.attrs?.to] : (parts.content ?? []).map((c) => c.attrs?.jid)
}

test('a roster noted under the LID form serves a PN send after the link lands', async () => {
	const link = { linked: false }
	const h = makeSvc(makeIdentity(link))
	h.svc.noteDevices(PEER_LID, [PEER_LID, PEER_DEV5])
	h.svc.noteDevices(ME_LID, [ME_LID, ME_DEV7])
	await h.svc.send(PEER_LID, { text: 'halo' })
	const pre = h.sent.filter((n) => n.tag === 'message').at(-1)
	assert.ok(fanoutTargets(pre).includes(PEER_DEV5), 'pre-link fan-out carries the companion')
	link.linked = true
	await h.svc.send(PEER, { text: 'halo lagi' })
	const post = h.sent.filter((n) => n.tag === 'message').at(-1)
	const targets = fanoutTargets(post)
	// The companion device and the own-device copy both survive the
	// link flip; pre-fix the fan-out degraded to the bare PN alone.
	assert.ok(targets.includes(PEER_DEV5), `companion device in fan-out, got ${targets.join('|')}`)
	assert.ok(targets.includes(ME_DEV7), `own-device copy in fan-out, got ${targets.join('|')}`)
	assert.equal(h.events.fanoutFailed.length, 0)
	h.svc.dispose()
})

test('control: linked from the start, a LID-noted roster serves the PN send', async () => {
	const link = { linked: true }
	const h = makeSvc(makeIdentity(link))
	h.svc.noteDevices(PEER_LID, [PEER_LID, PEER_DEV5])
	h.svc.noteDevices(ME_LID, [ME_LID, ME_DEV7])
	await h.svc.send(PEER, { text: 'halo' })
	const frame = h.sent.filter((n) => n.tag === 'message').at(-1)
	const targets = fanoutTargets(frame)
	assert.ok(targets.includes(PEER_DEV5), `companion device in fan-out, got ${targets.join('|')}`)
	assert.ok(targets.includes(ME_DEV7), `own-device copy in fan-out, got ${targets.join('|')}`)
	h.svc.dispose()
})
