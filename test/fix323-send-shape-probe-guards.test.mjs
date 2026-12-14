// fix323-send-shape-probe-guards.test.mjs — HB-1004 addendum 225
// regression (send-path surfaces).
//
// Array.isArray and the isRecord helpers ran unguarded on host
// values: a revoked proxy turned the shape probe itself into a
// raw TypeError that replaced the structured site verdict
// (content/invalid-content, content/builder-invalid-input,
// messages/invalid-input, ...). Every probe in the send-path
// files now answers a guarded verdict: an unreadable value is
// simply not of the probed shape, and the site's own structured
// refusal decides. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing, relayOutgoing } from '../dist/esm/services/content.js'
import { AIRichBuilder, CarouselBuilder } from '../dist/esm/services/message-builder.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { buildPollAddOptionMessage } from '../dist/esm/services/modern-constructors.js'
import { makeNewsletterStatusSender, parseChannelStatusNode } from '../dist/esm/services/newsletter-status.js'
import { BroadcastRelay } from '../dist/esm/services/relay-extras.js'
import { buildStatusViewReceiptNode, makeUserStatusInteractor } from '../dist/esm/services/status-interactions.js'

const revoked = (target = {}) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}

const expectCode = async (promise, code, label) => {
	await assert.rejects(promise, (err) => err?.code === code, label)
}

const expectThrowCode = (fn, code, label) => {
	assert.throws(fn, (err) => err?.code === code, label)
}

test('HB-1004 addendum 225: content option probes answer structured verdicts on revoked values', () => {
	expectThrowCode(() => buildOutgoing({ text: 'halo' }, revoked()), 'content/invalid-options', 'buildOutgoing options')
	expectThrowCode(() => buildOutgoing({ text: 'halo' }, revoked([])), 'content/invalid-options', 'buildOutgoing options array probe')
	expectThrowCode(() => relayOutgoing(buildOutgoing({ text: 'halo' }).protoBytes, revoked()), 'content/invalid-options', 'relayOutgoing options')
	expectThrowCode(
		() => buildOutgoing({ extendedText: { text: 'halo', mentions: revoked([]) } }),
		'content/invalid-mentions',
		'mentions probe'
	)
	// Control: ordinary wrong types keep the same verdicts.
	expectThrowCode(() => buildOutgoing({ text: 'halo' }, 42), 'content/invalid-options', 'control options')
	const built = buildOutgoing({ text: 'halo' })
	assert.ok(built.protoBytes.length > 0, 'control: a healthy build still resolves')
})

test('HB-1004 addendum 225: builder probes answer structured verdicts on revoked values', () => {
	expectThrowCode(() => new AIRichBuilder().addTable(revoked([])), 'content/builder-invalid-input', 'rows probe')
	expectThrowCode(() => new AIRichBuilder().addTable([revoked([])]), 'content/builder-invalid-input', 'row probe')
	expectThrowCode(() => new AIRichBuilder().addSuggest(revoked([])), 'content/builder-invalid-input', 'suggestions probe')
	expectThrowCode(() => new CarouselBuilder().addCard(revoked([])), 'content/builder-invalid-input', 'cards probe')
	expectThrowCode(
		() => new CarouselBuilder().addCard([{ content: {}, deferred: revoked([]) }]),
		'content/builder-invalid-input',
		'card deferred probe'
	)
})

test('HB-1004 addendum 225: the builder sender probe answers structurally on a revoked port', async () => {
	await expectCode(
		new AIRichBuilder(revoked()).addText('halo').send('628111@s.whatsapp.net'),
		'content/builder-invalid-sender',
		'sender probe'
	)
})

test('HB-1004 addendum 225: modern-constructor list probes answer structured verdicts', () => {
	expectThrowCode(
		() => buildPollAddOptionMessage({ pollKey: { chat: '628111@s.whatsapp.net', id: 'M1' }, options: revoked([]) }),
		'content/modern-invalid-input',
		'poll options probe'
	)
})

test('HB-1004 addendum 225: status surfaces probe guarded', () => {
	expectThrowCode(() => buildStatusViewReceiptNode(revoked()), 'status-interactions/invalid-input', 'view input probe')
	expectThrowCode(() => makeUserStatusInteractor(revoked()), 'status-interactions/invalid-port', 'interactor port probe')
	const node = buildStatusViewReceiptNode({ id: 'S1', author: '628111@s.whatsapp.net', timestampSeconds: 1700000000 })
	assert.equal(node.attrs.t, '1700000000', 'control: a healthy view node still builds')
})

test('HB-1004 addendum 225: newsletter-status probes answer structured verdicts', () => {
	expectThrowCode(
		() => parseChannelStatusNode({ tag: 'status', attrs: { from: '120363001@newsletter', id: 'S1' }, content: revoked([]) }),
		'newsletter-status/invalid-status-node',
		'status content probe'
	)
	expectThrowCode(() => parseChannelStatusNode(revoked()), 'newsletter-status/invalid-status-node', 'status node probe')
	expectThrowCode(() => makeNewsletterStatusSender(revoked()), 'newsletter-status/invalid-port', 'factory port probe')
})

test('HB-1004 addendum 225: broadcast relay probes answer structured verdicts', async () => {
	const relay = new BroadcastRelay({
		async send() {}
	})
	await expectCode(relay.relay(revoked([]), { text: 'halo' }), 'service/broadcast-invalid-list', 'recipient list probe')
	await expectCode(relay.relay(['12345@broadcast'], { text: 'halo' }, revoked()), 'service/invalid-request', 'relay options probe')
})

test('HB-1004 addendum 225: MessagesService send-option probes answer structured verdicts', async () => {
	const port = {
		signal: {
			async encryptForPeer(_id, bytes) {
				return { kind: 'msg', body: bytes }
			},
			async processPeerBundle() {},
			async createGroupSession() {
				return { distributionMessage: new Uint8Array([1]), keyId: 1 }
			},
			async encryptForGroup(_g, bytes) {
				return bytes
			},
			async decryptFromPeer() {
				throw new Error('not used')
			},
			async decryptFromGroup() {
				throw new Error('not used')
			},
			async processGroupDistribution() {},
			async resetPeer() {},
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
			},
			async identityKeyPair() {
				const o = new Uint8Array(33)
				o[0] = 5
				o.fill(12, 1)
				return { publicKey: o, privateKey: new Uint8Array(32).fill(13) }
			},
			async registrationId() {
				return 4242
			}
		},
		identity: new IdentityMap(),
		sent: [],
		sendNode(node) {
			this.sent.push(node)
		},
		onNode() {
			return () => {}
		},
		state() {
			return 'registered'
		},
		creds() {
			return { me: { id: '628999@s.whatsapp.net' } }
		}
	}
	const service = new MessagesService(port, new TypedBus(), { store: new MemoryMessageStore(), sleep: async () => {} })
	service.start()
	try {
		await expectCode(service.send('628111@s.whatsapp.net', { text: 'halo' }, revoked()), 'messages/invalid-input', 'send options probe')
		await expectCode(service.send('628111@s.whatsapp.net', { text: 'halo' }, { peerDevices: revoked([]) }), 'messages/invalid-input', 'peerDevices probe')
		await expectCode(service.send('628111@s.whatsapp.net', { text: 'halo' }, { groupMembers: revoked([]) }), 'messages/invalid-input', 'groupMembers probe')
	} finally {
		service.dispose()
	}
})
