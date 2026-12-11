// Fix 3.0.5 regression tests — Aunu expansion (run-1852 focus-4 items):
// - HB-785: AppStatePatcher(null, keys).applyPatch(...) used to throw a
//   raw TypeError reading 'query' (port stored unguarded, first deref in
//   applyPatchOnce); the constructor now refuses a null/non-object port
//   with service/invalid-request (mirrors HB-776).
// - HB-786: new NotificationsService(null).start() used to throw a raw
//   TypeError reading 'onNode' (options-null was guarded by HB-775, the
//   port was not); the constructor now refuses a null/non-object port
//   with service/invalid-request (mirrors HB-776).
// - HB-789: MessagesService with a port missing onNode used to pass
//   construction and throw a raw TypeError out of start() when it
//   subscribed (the S-1848 fix validated bus.on but not port.onNode);
//   the constructor now refuses it with messages/invalid-input.
// - HB-790: MessagesService with a port missing creds used to pass
//   construction and start(), then silently drop every inbound stanza
//   (the creds() call in handleIncoming sits outside its try blocks and
//   the rejection was swallowed by the receive catch-all without an
//   event); the constructor now refuses it with messages/invalid-input.
// Fully offline, against fake SessionPorts.

import assert from 'node:assert/strict'
import test from 'node:test'

import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const fakePort = () => ({
	query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
	onNode: () => () => {},
	sendNode: () => {}
})

test('HB-785: AppStatePatcher(null, keys) throws a structured error at construction, not a raw TypeError on applyPatch', () => {
	assert.throws(
		() => new AppStatePatcher(null, { keys: () => undefined }),
		(err) => err instanceof Error && !(err instanceof TypeError) && err.code === 'service/invalid-request'
	)
	assert.throws(
		() => new AppStatePatcher(undefined, { keys: () => undefined }),
		(err) => err instanceof Error && !(err instanceof TypeError) && err.code === 'service/invalid-request'
	)
})

test('HB-785 control: AppStatePatcher with a valid port constructs', () => {
	const patcher = new AppStatePatcher(fakePort(), { keys: () => undefined })
	assert.equal(patcher.name, 'appstate')
	assert.equal(patcher.hasKeys, false)
})

test('HB-786: new NotificationsService(null).start() throws a structured error at construction, not a raw TypeError on start', () => {
	assert.throws(
		() => new NotificationsService(null),
		(err) => err instanceof Error && !(err instanceof TypeError) && err.code === 'service/invalid-request'
	)
	assert.throws(
		() => new NotificationsService(undefined),
		(err) => err instanceof Error && !(err instanceof TypeError) && err.code === 'service/invalid-request'
	)
})

test('HB-786 control: NotificationsService with a valid port constructs and starts', () => {
	const service = new NotificationsService(fakePort())
	service.start()
	service.dispose()
})

const fakeMessagesPort = () => ({
	onNode: () => () => {},
	creds: () => undefined,
	sendNode: () => {},
	query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
	state: () => 'closed',
	identity: new IdentityMap(),
	// HB-789 add. 2: a complete port must also offer a signal
	// provider implementing the send surface.
	signal: {
		async encryptForPeer(_peerId, protoBytes) {
			return { kind: 'msg', body: protoBytes }
		},
		async encryptForGroup(_groupId, plaintext) {
			return plaintext
		},
		async createGroupSession() {
			return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
		},
		async processPeerBundle() {},
		// HB-789 add. 3: the constructor now requires the full
		// receive surface too; complete the stub (unused here).
		async decryptFromPeer() {
			throw new Error('unused')
		},
		async decryptFromGroup() {
			throw new Error('unused')
		},
		async processGroupDistribution() {},
		async resetPeer() {},
		async ownPreKeyBundle() {
			const pub = (fill) => {
				const out = new Uint8Array(33)
				out[0] = 5
				out.fill(fill, 1)
				return out
			}

			return {
				signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
				preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
			}
		},
		async identityKeyPair() {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(12, 1)
			return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
		},
		async registrationId() {
			return 4242
		}
	}
})

test('HB-789: MessagesService with a port missing onNode throws a structured error at construction, not a raw TypeError on start', () => {
	const port = fakeMessagesPort()
	delete port.onNode
	assert.throws(
		() => new MessagesService(port, new TypedBus()),
		(err) => err instanceof Error && !(err instanceof TypeError) && err.code === 'messages/invalid-input'
	)
})

test('HB-790: MessagesService with a port missing creds throws a structured error at construction, not a silent stanza drop', () => {
	const port = fakeMessagesPort()
	delete port.creds
	assert.throws(
		() => new MessagesService(port, new TypedBus()),
		(err) => err instanceof Error && !(err instanceof TypeError) && err.code === 'messages/invalid-input'
	)
})

test('HB-789/HB-790 control: MessagesService with a complete port constructs and starts', () => {
	const service = new MessagesService(fakeMessagesPort(), new TypedBus())
	service.start()
	service.dispose()
})
