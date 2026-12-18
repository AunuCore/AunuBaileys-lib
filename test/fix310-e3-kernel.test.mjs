// fix310-e3-kernel.test.mjs — Batch E3 regression tests for
// release 3.0.10 (kernel / misc family):
// - HB-676 add. 13: a throwing injected clock killed a VALID
//   primary_hello notification — handleLinkCodeNotification threw
//   session/clock-failed out and routeNode swallowed it, so the
//   companion finish was never sent. The validation now degrades
//   to Date.now, mirroring the request path's option.
// - HB-676 add. 14: MentionReconciler's injected `now` was called
//   unguarded in reconcile(); a throwing clock escaped raw. It now
//   goes through safeNow (throw / non-finite -> Date.now), the
//   MessagesService.safeNow pattern.
// - HB-676 add. 15: MediaService.raceFetch assumed fetch returns a
//   thenable; a plain-object return threw a raw TypeError that was
//   reported as a host failure (service/upload-failed). The call
//   is now wrapped in Promise.resolve, mirroring HB-823 add. 1.
// - HB-676 add. 16: AppStatePatcher's provider keys()/state()
//   throws escaped buildPatchNode raw. They are now wrapped in a
//   structured service/app-state-provider-failed KernelError.
// - HB-676 add. 17: BoundedMap.readNow called the injected clock
//   unguarded; a throwing clock escaped raw from set/get/has/size.
//   It now fails with ConfigError invalid-clock.
// - HB-919: ensureGroupDistribution's final write clobbered a
//   fresher record a concurrent group retry receipt had installed
//   (lost update). The write now re-reads and folds / stands down.
// - HB-920: a manual connect()/prewarm() JOINING a timer-driven
//   in-flight attempt resolved even when that attempt failed. A
//   joiner now resolves only when the session actually opened.
// - HB-923: migration accepted a creds-embedded signed pre-key
//   with keyId > 0x7fffffff that the provider then rejected on
//   every load. convertCreds now rejects it at the gate.
// - HB-924: a creds save that lost its timeout race landed late
//   and overwrote a retry's newer credentials. A late landing now
//   triggers a repair that re-persists the live credentials.
// - HB-924 add. 1: the same lost-race facet at
//   PairingCodeManager.saveCredsBounded (provisional + rollback
//   saves). Same repair, manager site.
// - HB-925: PINNING test — already fixed in Batch B as HB-746
//   add. 1 (send() refuses broadcast targets up front). Included
//   here so the E3 file records the disposition; it passes with
//   or without any E3 change and is NOT toggle-verified.
// - HB-931: newsletter <plaintext> and bot-only msmsg redeliveries
//   after a restart re-announced: neither branch consulted the
//   durable store. The newsletter branch now checks it, and the
//   bot branch leaves a durable marker record at commit.
// - HB-737 add. 6: canonicalContentKey recursed unguarded — a
//   cyclic / BigInt / deeply nested re-send content escaped as a
//   raw RangeError/TypeError. Uncanonicalisable content now reads
//   as a conflict (messages/duplicate-message-id), and the memory
//   store deep-copies on upsert so post-commit host mutation of
//   the caller's object cannot poison the stored record.
// - HB-813 add. 2: the decrypt-failure close was re-armed per
//   chunk — N garbage chunks inside the async close window called
//   transport.close() N times. The close is now armed once.
// - HB-798 add. 1: ReconnectManager.attemptOnce awaited
//   socket.connect() with no bound; a hanging socket parked the
//   retry loop forever. It is now bounded by connectTimeoutMs.
// - HB-891 add. 2: dispatchTrackedSend framed OUTSIDE its try — a
//   frame-too-large throw after encryption consumed a Noise nonce
//   with no poison, desynchronising the peer. The prelude now
//   rejects through the tracked controls and poisons on failure
//   after encryption, mirroring sendNode.
// - HB-807 add. 1: buildSoundSticker checked its 5 MiB cap BEFORE
//   the EXIF stamp, which ADDS 136 bytes — an at-cap input was
//   uploaded over the cap. The stamped length is re-checked.
// - HB-731 add. 1: requestPairingCode/cancelPairingCode STARTED
//   after end()/dispose() ran a fresh request whose rollback
//   overwrote a successor's credentials in the shared store. Both
//   entry points now refuse with session/client-closed.
// - HB-866 add. 1: participantsUpdate dropped earlier batches'
//   outcomes when the failing batch threw a NON-KernelError. The
//   outcomes now ride on a wrapped groups/participants-update-
//   failed KernelError whatever the error type.
// - HB-831 add. 1: ReactionTapWatcher's injected `now` was never
//   validated and was called unguarded in handle() — non-function
//   threw raw, NaN failed open, Infinity killed the watcher. The
//   constructor refuses a non-function `now` and handle() reads
//   the clock through safeNow.
// - HB-870 add. 1: a signed pre-key with id 0 was mintable and
//   publishable but unusable by the provider's own pkmsg mirror.
//   generateSignedPreKey and validateBundle now require [1, MAX].
// - HB-631 add. 1: GroupsService cache writes resurrected entries
//   after dispose() (createGroup / fetchAllParticipating bulk
//   paths). cacheMetadata now stands down once disposed.
// Every test fails when its fix is neutralized (toggle-verified),
// except the HB-925 pinning test noted above.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import { createHash, randomBytes, generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import { ConfigError, KernelError } from '../dist/esm/kernel/errors.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import {
	FrameReassembler,
	MemoryCredsStore,
	NoiseResponder,
	STREAM_HEADER,
	xeddsaSign,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
	normalizeCredentials
} from '../dist/esm/kernel/session/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { BoundedMap } from '../dist/esm/store/bounded-map.js'
import { convertLegacyAuthState } from '../dist/esm/migration/convert.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { MentionReconciler, buildOutgoing } from '../dist/esm/services/content.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { MediaService } from '../dist/esm/services/media.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { SOUND_STICKER_MAX_STICKER_BYTES, buildSoundSticker, stampSoundSha256IntoWebP } from '../dist/esm/services/sound-sticker.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const instantSleep = async () => {}
const codeOf = (err) => (err && typeof err.code === 'string' ? err.code : `NOCODE:${err instanceof Error ? err.message : String(err)}`)
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const waitFor = async (predicate, label, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)

// ---- HB-676 add. 13 + HB-731 add. 1 (manager): PairingCodeManager rig ---------

// HB-795 add. 43 (3.0.22): normalization proves pair consistency,
// so the base64 fixture pairs are genuine X25519 pairs.
const genuineB64Pair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return {
		public: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)).toString('base64'),
		private: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)).toString('base64')
	}
}
const PM_IDENTITY = genuineB64Pair()
const PM_NOISE = genuineB64Pair()
const PM_REF = Buffer.from('ref-test-01', 'utf8')

const pmBaseCreds = () =>
	normalizeCredentials({
		identityKey: PM_IDENTITY,
		noiseKey: PM_NOISE,
		registrationId: 42
	})

const pmHelloResponse = (ref = PM_REF) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: ref }] }]
})

const pmPrimaryHello = (ref = PM_REF) => ({
	tag: 'notification',
	attrs: {},
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'primary_hello' }, content: [{ tag: 'ref', attrs: {}, content: ref }] }]
})

const makeClock = () => {
	let throws = false
	return {
		now: () => {
			if (throws) {
				throw new Error('clock boom')
			}

			return Date.now()
		},
		armThrow: () => {
			throws = true
		}
	}
}

const makeManagerHarness = (clock) => {
	const store = new MemoryCredsStore()
	let current = pmBaseCreds()
	const timers = new Map()
	let timerSeq = 0
	const sent = []
	const manager = new PairingCodeManager({
		port: {
			query: async () => pmHelloResponse(),
			sendNode: (sentNode) => {
				sent.push(sentNode)
			}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async (creds) => {
				await store.save(creds)
			},
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		now: clock.now,
		setTimer: (fn, ms) => {
			const id = ++timerSeq
			timers.set(id, { fn, ms })
			return id
		},
		clearTimer: (id) => {
			timers.delete(id)
		}
	})
	return { manager, sent, timers }
}

test('HB-676 add. 13: a clock that throws at primary_hello does not kill the notification — the companion finish is still sent', async () => {
	const clock = makeClock()
	const h = makeManagerHarness(clock)
	await h.manager.requestPairingCode('6281234567890')
	assert.equal(h.manager.hasPendingPairing, true)
	clock.armThrow()
	h.manager.handleLinkCodeNotification(pmPrimaryHello())
	await sleep(20)
	assert.equal(h.sent.length, 1, 'the companion finish node was sent despite the throwing clock')
})

test('HB-676 add. 13: control — a healthy clock at primary_hello also sends the finish', async () => {
	const clock = makeClock()
	const h = makeManagerHarness(clock)
	await h.manager.requestPairingCode('6281234567890')
	h.manager.handleLinkCodeNotification(pmPrimaryHello())
	await sleep(20)
	assert.equal(h.sent.length, 1)
})

test('HB-731 add. 1: a disposed PairingCodeManager refuses a new pairing-code request with session/client-closed', async () => {
	const clock = makeClock()
	const h = makeManagerHarness(clock)
	h.manager.dispose()
	await assert.rejects(() => h.manager.requestPairingCode('6281234567890'), hasCode('session/client-closed'))
})

// ---- HB-676 add. 14: MentionReconciler clock ----------------------------------

const lidOnlyIdentity = { pnFor: () => undefined, lidFor: () => undefined }
const lidMentionContent = { extendedText: { text: 'hi @12345678901234', mentions: ['12345678901234@lid'] } }
const MR_GROUP = '120363000000000000@g.us'

test('HB-676 add. 14: reconcile() survives a throwing injected clock', () => {
	const reconciler = new MentionReconciler({
		identity: lidOnlyIdentity,
		refreshGroupParticipants: () => {},
		now: () => {
			throw new Error('clock boom')
		}
	})
	const result = reconciler.reconcile(lidMentionContent, MR_GROUP, 'pn')
	assert.equal(typeof result, 'object')
})

test('HB-676 add. 14: reconcile() survives a NaN clock, and buildOutgoing stays fail-open with a throwing reconciler', () => {
	const nanReconciler = new MentionReconciler({ identity: lidOnlyIdentity, refreshGroupParticipants: () => {}, now: () => NaN })
	assert.equal(typeof nanReconciler.reconcile(lidMentionContent, MR_GROUP, 'pn'), 'object')
	const throwing = new MentionReconciler({
		identity: lidOnlyIdentity,
		refreshGroupParticipants: () => {},
		now: () => {
			throw new Error('clock boom')
		}
	})
	const built = buildOutgoing(lidMentionContent, { mentionReconciler: throwing, chatJid: MR_GROUP, mentionFormat: 'pn' })
	assert.ok(built.protoBytes instanceof Uint8Array)
})

// ---- HB-676 add. 15: MediaService fetch returning a plain object ---------------

class MediaFakePort {
	constructor() {
		this.queries = []
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return iqResult([node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'mmg.whatsapp.net' })])])
	}
}

const plainFetchResponse = () => {
	const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/mms/image/abc', url: 'https://mmg.whatsapp.net/mms/image/abc' }))
	return {
		ok: true,
		status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
		body: null,
		// HB-877 add. 19: the length header proves the body's
		// completeness, so the downstream MAC verdict (not a
		// failover download-failed) is what this rig exercises.
		headers: { get: (name) => (name === 'content-length' ? String(body.length) : null) }
	}
}

test('HB-676 add. 15: uploadMedia works when fetch returns a plain (non-promise) response object', async () => {
	const port = new MediaFakePort()
	let fetchCalls = 0
	const svc = new MediaService(port, undefined, {
		fetch: () => {
			fetchCalls += 1
			return plainFetchResponse()
		}
	})
	const result = await svc.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' })
	assert.equal(result.directPath, '/mms/image/abc')
	assert.equal(fetchCalls, 1)
})

test('HB-676 add. 15: downloadMedia gets past the fetch when fetch returns a plain (non-promise) response object', async () => {
	const port = new MediaFakePort()
	const svc = new MediaService(port, undefined, { fetch: () => plainFetchResponse() })
	let outcome = 'resolved'
	try {
		await svc.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/abc', mediaKey: new Uint8Array(32), mediaType: 'image' })
	} catch (err) {
		outcome = codeOf(err)
	}

	// The plain body is not a valid encrypted media payload, so the
	// download still fails — but DOWNSTREAM of the fetch (a MAC
	// check), never as the service/download-failed host-failure the
	// raw TypeError used to be misreported as.
	assert.notEqual(outcome, 'service/download-failed')
	assert.ok(outcome === 'resolved' || outcome.startsWith('service/'), `unexpected outcome: ${outcome}`)
})

test('HB-676 add. 15: control — a rejecting fetch still surfaces as service/upload-failed', async () => {
	const port = new MediaFakePort()
	const svc = new MediaService(port, undefined, {
		fetch: async () => {
			throw new Error('net down')
		}
	})
	await assert.rejects(() => svc.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' }), hasCode('service/upload-failed'))
})

// ---- HB-676 add. 16: AppStatePatcher provider throws ----------------------------

const healthyAppStateKeys = () => ({
	keyId: new Uint8Array([1, 2, 3, 4]),
	indexKey: new Uint8Array(32).fill(11),
	valueEncryptionKey: new Uint8Array(32).fill(22),
	valueMacKey: new Uint8Array(32).fill(33),
	snapshotMacKey: new Uint8Array(32).fill(44),
	patchMacKey: new Uint8Array(32).fill(55)
})
const appStateFakePort = { query: async () => iqResult([]) }
const patchSpec = { collection: 'regular_low', index: ['a'], apiVersion: 1, operation: 'SET', actionField: 2, actionInner: new Uint8Array([1]) }

test('HB-676 add. 16: a throwing keys() provider surfaces as service/app-state-provider-failed, not a raw error', () => {
	const patcher = new AppStatePatcher(appStateFakePort, {
		keys: () => {
			throw new Error('keys boom')
		}
	})
	assert.throws(() => patcher.buildPatchNode(patchSpec), hasCode('service/app-state-provider-failed'))
	assert.throws(() => patcher.hasKeys, hasCode('service/app-state-provider-failed'), 'hasKeys surfaces the structured error instead of the raw provider error')
})

test('HB-676 add. 16: a throwing state() provider surfaces as service/app-state-provider-failed, not a raw error', () => {
	const patcher = new AppStatePatcher(appStateFakePort, {
		keys: healthyAppStateKeys,
		state: () => {
			throw new Error('state boom')
		}
	})
	assert.throws(() => patcher.buildPatchNode(patchSpec), hasCode('service/app-state-provider-failed'))
})

test('HB-676 add. 16: control — a healthy provider builds the patch node', () => {
	const patcher = new AppStatePatcher(appStateFakePort, { keys: healthyAppStateKeys })
	const built = patcher.buildPatchNode(patchSpec)
	assert.equal(built.tag, 'iq')
	assert.equal(patcher.hasKeys, true)
})

// ---- HB-676 add. 17: BoundedMap throwing clock ----------------------------------

test('HB-676 add. 17: a throwing BoundedMap clock fails structured (invalid-clock) on set/get/has/size', () => {
	let throwing = false
	const now = () => {
		if (throwing) {
			throw new Error('clock boom')
		}

		return 1000
	}
	const map = new BoundedMap({ maxEntries: 10, ttlMs: 1000, now })
	map.set('a', 1)
	throwing = true
	const isInvalidClock = (err) => err instanceof ConfigError && err.code === 'config/invalid-clock'
	assert.throws(() => map.set('b', 2), isInvalidClock)
	assert.throws(() => map.get('a'), isInvalidClock)
	assert.throws(() => map.has('a'), isInvalidClock)
	assert.throws(() => map.size, isInvalidClock)
})

test('HB-676 add. 17: control — without ttlMs the clock is never read, so a throwing clock is unreachable', () => {
	const map = new BoundedMap({
		maxEntries: 10,
		now: () => {
			throw new Error('clock boom')
		}
	})
	map.set('a', 1)
	assert.equal(map.get('a'), 1)
})

// ---- HB-919: group distribution lost update -------------------------------------

const G_A = '628111'
const G_B = '628222'
const G_C = '628333'
const G_D = '628444'
const G_A_JID = '628111@s.whatsapp.net'
const G_B_JID = '628222@s.whatsapp.net'
const G_C_JID = '628333@s.whatsapp.net'
const G_D_JID = '628444@s.whatsapp.net'
const G_ME_JID = '628999@s.whatsapp.net'
const G_GROUP = '120363021000000@g.us'
const G_MEMBERS = [G_A_JID, G_B_JID, G_C_JID]
const G_MEMBERS_D = [G_A_JID, G_B_JID, G_C_JID, G_D_JID]
const FAKE_K2 = 999001

const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

class MsgFakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query() {
		throw new Error('query not used')
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	inject(injected) {
		for (const handler of [...(this.handlers.get(injected.tag) ?? [])]) {
			handler(injected)
		}
	}

	receipts() {
		return this.sent.filter((sentNode) => sentNode.tag === 'receipt')
	}
}

const wrapSignalGate = (real) => {
	const ctl = { rotated: false, gateArmed: false, gateHit: false, gateRelease: undefined, k1: undefined }
	ctl.gatePromise = new Promise((resolve) => {
		ctl.gateRelease = resolve
	})
	const wrapper = new Proxy(real, {
		get(target, prop) {
			if (prop === 'createGroupSession') {
				return async (groupId) => {
					if (ctl.rotated) {
						return { distributionMessage: new Uint8Array([7, 7, 7, 7]), keyId: FAKE_K2 }
					}

					const out = await target.createGroupSession(groupId)
					ctl.k1 = out.keyId
					return out
				}
			}

			if (prop === 'encryptForPeer') {
				return async (peerId, plaintext) => {
					if (ctl.gateArmed && (peerId === G_D || peerId.startsWith(`${G_D}.`))) {
						ctl.gateHit = true
						await ctl.gatePromise
					}

					return target.encryptForPeer(peerId, plaintext)
				}
			}

			const value = target[prop]
			return typeof value === 'function' ? value.bind(target) : value
		}
	})
	return { wrapper, ctl }
}

const makeGroupRig = async () => {
	const signal = new EngineSignalProvider()
	const { wrapper, ctl } = wrapSignalGate(signal)
	const port = new MsgFakePort(wrapper, G_ME_JID)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	for (const [id, start] of [
		[G_A, 1],
		[G_B, 100],
		[G_C, 200],
		[G_D, 300]
	]) {
		const peer = new EngineSignalProvider()
		await signal.processPeerBundle(id, await bundleFor(peer, start))
	}

	return { ctl, port, service }
}

const isDistributionToMember = (sentNode) => sentNode.tag === 'message' && typeof sentNode.attrs?.['to'] === 'string' && sentNode.attrs['to'] !== G_GROUP
const countDistributions = (port, fromIdx) => port.sent.slice(fromIdx).filter(isDistributionToMember).length
const countTo = (port, fromIdx, jid) => port.sent.slice(fromIdx).filter((sentNode) => sentNode.tag === 'message' && sentNode.attrs?.['to'] === jid).length

const runGroupRace = async (withRace) => {
	const { ctl, port, service } = await makeGroupRig()
	await service.send(G_GROUP, { text: 'one' }, { messageId: 'm1', groupMembers: [G_ME_JID, ...G_MEMBERS] })
	if (withRace) {
		ctl.gateArmed = true
		const p2 = service.send(G_GROUP, { text: 'two' }, { messageId: 'm2', groupMembers: [G_ME_JID, ...G_MEMBERS_D] })
		p2.catch(() => {})
		await waitFor(() => ctl.gateHit, 'distribution gate hit for D')
		ctl.rotated = true
		const toABefore = countTo(port, 0, G_A_JID)
		port.inject({ tag: 'receipt', attrs: { type: 'retry', from: G_GROUP, to: G_ME_JID, participant: G_A_JID, id: 'r-1' } })
		await waitFor(() => countTo(port, 0, G_A_JID) > toABefore, 'receipt resend to A')
		await sleep(100)
		ctl.gateRelease()
		await p2
	} else {
		ctl.rotated = true
		const toABefore = countTo(port, 0, G_A_JID)
		port.inject({ tag: 'receipt', attrs: { type: 'retry', from: G_GROUP, to: G_ME_JID, participant: G_A_JID, id: 'r-1' } })
		await waitFor(() => countTo(port, 0, G_A_JID) > toABefore, 'receipt resend to A')
		await sleep(100)
	}

	const mark = port.sent.length
	await service.send(G_GROUP, { text: 'three' }, { messageId: 'm3', groupMembers: [G_ME_JID, ...G_MEMBERS_D] })
	return countDistributions(port, mark)
}

test('HB-919: a group send racing a chain-rotating retry receipt does not clobber the fresh distribution record', async () => {
	const raceDist = await runGroupRace(true)
	assert.equal(raceDist, 3, 'the fresh K2 record survived: only b, c, d are still pending')
})

test('HB-919: control — the same rotation without a concurrent send also leaves 3 pending distributions', async () => {
	const controlDist = await runGroupRace(false)
	assert.equal(controlDist, 3)
})

// ---- HB-920: connect() joining a timer attempt -----------------------------------

const makeConnectScript = () => {
	const calls = []
	let hangRelease = null
	return {
		calls,
		behaviours: [],
		releaseHang(error) {
			if (hangRelease) {
				const release = hangRelease
				hangRelease = null
				release(error)
			}
		},
		waitForCalls(n, timeoutMs = 5000) {
			const start = Date.now()
			return new Promise((resolve, reject) => {
				const tick = () => {
					if (calls.length >= n) {
						resolve()
						return
					}

					if (Date.now() - start > timeoutMs) {
						reject(new Error(`timed out waiting for ${n} connect calls`))
						return
					}

					setTimeout(tick, 5)
				}
				tick()
			})
		},
		armHang() {
			return new Promise((_resolve, reject) => {
				hangRelease = reject
			})
		}
	}
}

class ScriptedTransport {
	constructor(script) {
		this.script = script
		this._state = 'idle'
		this.dataHandlers = new Set()
		this.closeHandlers = new Set()
		this.errorHandlers = new Set()
	}

	get state() {
		return this._state
	}

	async connect() {
		const idx = this.script.calls.length
		this.script.calls.push(Date.now())
		const behaviour = this.script.behaviours[idx] ?? 'reject-now'
		if (behaviour === 'hang-then-reject') {
			this._state = 'connecting'
			await this.script.armHang()
		}

		this._state = 'closed'
		throw new Error(`fake-connect-failed:${behaviour}`)
	}

	send() {
		throw new Error('fake transport cannot send while closed')
	}

	async close() {
		this._state = 'closed'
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

const makeScriptedClient = (script, events) =>
	createClient({
		url: 'ws://127.0.0.1:9/fake',
		transportFactory: () => new ScriptedTransport(script),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: true, backoff: { baseMs: 50, factor: 1, maxMs: 50 } },
		connectTimeoutMs: 10000,
		credsLoadTimeoutMs: 5000
	})

test('HB-920: a manual connect() joining a FAILED timer attempt rejects with session/not-open instead of resolving', async () => {
	const script = makeConnectScript()
	script.behaviours = ['reject-now', 'hang-then-reject', 'reject-now']
	const client = makeScriptedClient(script)
	await assert.rejects(() => client.connect())
	await script.waitForCalls(2)
	const joined = client.connect()
	script.releaseHang(new Error('boom-connect-2'))
	await assert.rejects(joined, hasCode('session/not-open'))
	await client.end()
})

test('HB-920: control — a connect() joining a failed MANUAL attempt still rejects (with the attempt error)', async () => {
	const script = makeConnectScript()
	script.behaviours = ['hang-then-reject', 'reject-now']
	const client = makeScriptedClient(script)
	const first = client.connect()
	await script.waitForCalls(1)
	const joined = client.connect()
	script.releaseHang(new Error('boom-connect-1'))
	await assert.rejects(first)
	await assert.rejects(joined)
	await client.end()
})

test('HB-920: prewarm() joining a FAILED timer attempt settles failed, never ready', async () => {
	const script = makeConnectScript()
	script.behaviours = ['reject-now', 'hang-then-reject', 'reject-now']
	const client = makeScriptedClient(script)
	const prewarmEvents = []
	client.events.on('prewarm', (event) => prewarmEvents.push(event.status))
	await assert.rejects(() => client.connect())
	await script.waitForCalls(2)
	const prewarmPromise = client.prewarm()
	await sleep(25)
	script.releaseHang(new Error('boom-connect-2'))
	await prewarmPromise
	assert.ok(!prewarmEvents.includes('ready'), `prewarm must not report ready; events: ${prewarmEvents.join(',')}`)
	assert.ok(prewarmEvents.includes('failed'), `prewarm must report failed; events: ${prewarmEvents.join(',')}`)
	await client.end()
})

// ---- HB-923: migration signed pre-key id range ------------------------------------

const b64 = (bytes) => Buffer.from(bytes).toString('base64')

const writeLegacyDir = async (dir, spkKeyId) => {
	await mkdir(dir, { recursive: true })
	// HB-975 addendum 59: the converter deep-validates the SPK
	// signature against the creds identity, so the fixture
	// carries a genuine provider-minted pair + signature (the
	// id under test rides on top — the signature covers the
	// public key, not the id).
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await provider.identityKeyPair()
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	const noise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const creds = {
		signedIdentityKey: { public: b64(identity.publicKey.slice(1)), private: b64(identity.privateKey) },
		noiseKey: { public: b64(noise.publicKey.slice(1)), private: b64(noise.privateKey) },
		registrationId: 4242,
		me: { id: '628111@s.whatsapp.net' },
		signedPreKey: {
			keyId: spkKeyId,
			keyPair: { public: b64(bundle.signedPreKey.keyPair.publicKey.slice(1)), private: b64(bundle.signedPreKey.keyPair.privateKey) },
			signature: b64(bundle.signedPreKey.signature)
		}
	}
	await writeFile(join(dir, 'creds.json'), JSON.stringify(creds), 'utf8')
}

test('HB-923: migration rejects a creds-embedded signed pre-key with keyId above the provider range', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'e3-hb923-'))
	try {
		await writeLegacyDir(join(dir, 'poisoned'), 3000000000)
		const res = await convertLegacyAuthState(join(dir, 'poisoned'))
		const entry = res.report.find((e) => e.component === 'creds/signed-pre-key')
		assert.equal(entry?.status, 'rejected')
		assert.equal(res.signedPreKey, undefined)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('HB-923: control — an in-range signed pre-key id still migrates', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'e3-hb923-'))
	try {
		await writeLegacyDir(join(dir, 'healthy'), 5)
		const res = await convertLegacyAuthState(join(dir, 'healthy'))
		const entry = res.report.find((e) => e.component === 'creds/signed-pre-key')
		assert.equal(entry?.status, 'moved')
		assert.equal(res.signedPreKey?.keyId, 5)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

// ---- HB-924: client saveCredsBounded lost-race repair ------------------------------

const buildCertChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: 4_102_444_800,
		issuerSerial: 0,
		key: intermediatePair.publicKey
	})
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({
		serial: 2,
		notAfter: 4_102_444_800,
		key: serverIdentity.publicKey
	})
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}

class NoiseFakeTransport {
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
		this.closeCalls = 0
		this._closePromise = undefined
	}

	get state() {
		return this._state
	}

	async connect() {
		this._state = 'open'
		this.rig.connectCount += 1
	}

	send(data) {
		if (this._state !== 'open') {
			throw new Error(`fake transport cannot send while ${this._state}`)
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

			const decoded = decodeNode(this.cipher.decrypt(frame))
			this.rig.receivedPlain?.push(decoded)
			const reply = this.rig.script(decoded)
			if (reply) {
				this.deliver(frameMessage(this.cipher.encrypt(encodeNode(reply))))
			}
		}
	}

	deliver(bytes) {
		queueMicrotask(() => {
			for (const handler of [...this.dataHandlers]) {
				handler(bytes)
			}
		})
	}

	deliverSync(bytes) {
		for (const handler of [...this.dataHandlers]) {
			handler(bytes)
		}
	}

	close() {
		this.closeCalls += 1
		if (this._closePromise !== undefined) {
			return this._closePromise
		}

		this._state = 'closing'
		this._closePromise = new Promise((resolve) => {
			setTimeout(() => {
				this._state = 'closed'
				for (const handler of [...this.closeHandlers]) {
					handler({ code: 1006, reason: 'gone', unexpected: true })
				}

				resolve()
			}, 100)
		})
		return this._closePromise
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

const makeNoiseRig = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	return {
		rootPair,
		serverIdentity,
		certChain: buildCertChain(rootPair, serverIdentity),
		connectCount: 0,
		receivedPlain: [],
		aeadFail: 0,
		script: (sentNode) => sentNode
	}
}

const rawPair = () => {
	const pair = generateX25519KeyPair()
	return { public: pair.publicKey, private: pair.privateKey }
}

const registeredRaw = (label = 'Rig User') => ({
	identityKey: rawPair(),
	noiseKey: rawPair(),
	registrationId: 4242,
	me: { id: '6212345@s.whatsapp.net', name: label }
})

const findDescendant = (sentNode, tag) => {
	if (!sentNode || typeof sentNode !== 'object') {
		return undefined
	}

	if (sentNode.tag === tag) {
		return sentNode
	}

	if (Array.isArray(sentNode.content)) {
		for (const child of sentNode.content) {
			const found = findDescendant(child, tag)
			if (found) {
				return found
			}
		}
	}

	return undefined
}

class DelayingCredsStore extends MemoryCredsStore {
	constructor(delayMs) {
		super()
		this.delayMs = delayMs
		this.delayedOnce = false
	}

	async save(creds) {
		const isRegisteredSave = creds?.me !== undefined && creds.pairingCode === undefined
		if (isRegisteredSave && !this.delayedOnce && this.delayMs > 0) {
			this.delayedOnce = true
			await sleep(this.delayMs)
		}

		await super.save(creds)
	}
}

const HB924_PHONE = '6281234567890'
const HB924_REF = Buffer.from('ref-2188-01', 'utf8')

const runSaveRace = async (firstSaveDelayMs) => {
	const rig = makeNoiseRig()
	rig.script = (sentNode) => {
		const link = findDescendant(sentNode, 'link_code_companion_reg')
		if (link?.attrs?.stage === 'companion_hello') {
			return {
				tag: 'iq',
				attrs: { ...sentNode.attrs, type: 'result' },
				content: [{ tag: 'link_code_companion_reg', attrs: {}, content: [{ tag: 'ref', attrs: {}, content: HB924_REF }] }]
			}
		}

		return sentNode
	}
	const store = new DelayingCredsStore(firstSaveDelayMs)
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: () => {
			holder.transport = new NoiseFakeTransport(rig)
			return holder.transport
		},
		pairingMode: 'code',
		pairingCodeTimeoutMs: 30_000,
		credsLoadTimeoutMs: 50,
		credsStore: store,
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	const credsA = { identityKey: rawPair(), noiseKey: rawPair(), registrationId: 4242, me: { id: `${HB924_PHONE}@s.whatsapp.net`, name: 'Rig A' } }
	const credsB = { identityKey: rawPair(), noiseKey: rawPair(), registrationId: 4242, me: { id: `${HB924_PHONE}@s.whatsapp.net`, name: 'Rig B' } }
	const hexA = Buffer.from(credsA.identityKey.public).toString('hex').slice(0, 16)
	const hexB = Buffer.from(credsB.identityKey.public).toString('hex').slice(0, 16)
	await client.connect()
	await waitFor(() => client.session.state() === 'awaiting-code', 'awaiting-code state')
	await client.requestPairingCode(HB924_PHONE)
	let err1 = null
	try {
		await client.completePairing(credsA)
	} catch (err) {
		err1 = err
	}

	let err2 = null
	if (err1 !== null) {
		try {
			await client.completePairing(credsB)
		} catch (err) {
			err2 = err
		}
	}

	await sleep(700)
	const stored = await store.load()
	const storedHex = stored ? Buffer.from(stored.identityKey.publicKey).toString('hex').slice(0, 16) : 'none'
	await client.end()
	return { err1, err2, storedHex, hexA, hexB }
}

test('HB-924: a timed-out pairing save that lands late does not overwrite the retry identity in the store', async () => {
	const { err1, err2, storedHex, hexB } = await runSaveRace(300)
	assert.equal(codeOf(err1), 'session/creds-save-failed')
	assert.equal(err2, null)
	assert.equal(storedHex, hexB, 'the store holds the registered (retry) identity, not the late stale save')
})

test('HB-924: control — with no save delay the first attempt registers and the store holds its identity', async () => {
	const { err1, storedHex, hexA } = await runSaveRace(0)
	assert.equal(err1, null)
	assert.equal(storedHex, hexA)
})

// ---- HB-924 add. 1: PairingCodeManager saveCredsBounded lost-race repair ---------

const mkMgrCreds = (regId, meId) => {
	const id = generateX25519KeyPair()
	const nz = generateX25519KeyPair()
	const creds = {
		identityKey: { publicKey: id.publicKey, privateKey: id.privateKey },
		noiseKey: { publicKey: nz.publicKey, privateKey: nz.privateKey },
		registrationId: regId
	}
	if (meId) {
		creds.me = { id: meId }
	}

	return creds
}

const describeMgrCreds = (creds) =>
	creds === undefined || creds === null
		? 'none'
		: `regId=${creds.registrationId} me=${creds.me?.id ?? 'none'} pairingCode=${creds.pairingCode ?? 'none'}`

const buildMgrRaceRig = ({ stallMs, queryMode, intervene }) => {
	const writes = []
	let current = mkMgrCreds(1111)
	let saveCalls = 0
	const store = {
		save: async (creds) => {
			saveCalls += 1
			const n = saveCalls
			if (n === 1 && stallMs > 0) {
				if (intervene) {
					setTimeout(() => {
						current = mkMgrCreds(2222, '628111@s.whatsapp.net')
					}, 10)
				}

				await sleep(stallMs)
			}

			writes.push(describeMgrCreds(creds))
			return undefined
		}
	}
	const host = {
		getCreds: () => current,
		setCreds: (creds) => {
			current = creds
		},
		saveCreds: (creds) => store.save(creds),
		isRegistered: () => current?.me !== undefined && current.pairingCode === undefined
	}
	const port = {
		query: async () => {
			if (queryMode === 'reject') {
				throw new Error('boom-query-failed')
			}

			return {
				tag: 'iq',
				attrs: {},
				content: [
					{
						tag: 'link_code_companion_reg',
						attrs: {},
						content: [{ tag: 'ref', attrs: {}, content: Buffer.from('REF123') }]
					}
				]
			}
		},
		sendNode: () => {}
	}
	const mgr = new PairingCodeManager({ port, host, timeoutMs: 120_000, saveTimeoutMs: 50 })
	return {
		mgr,
		host,
		writes,
		get current() {
			return current
		},
		set current(value) {
			current = value
		}
	}
}

test('HB-924 add. 1: scenario A — a stalled provisional save landing after a QR registration intervened is repaired over with the live creds', async () => {
	const rig = buildMgrRaceRig({ stallMs: 300, queryMode: 'ref', intervene: true })
	await assert.rejects(() => rig.mgr.requestPairingCode('628123456789'), hasCode('session/creds-save-failed'))
	await sleep(600)
	const storeLast = rig.writes[rig.writes.length - 1] ?? 'none'
	assert.match(storeLast, /regId=2222/, `store converges to the registered creds; writes: ${JSON.stringify(rig.writes)}`)
})

test('HB-924 add. 1: scenario B — a stalled rollback save landing after the host completed pairing is repaired over with the live creds', async () => {
	const rig = buildMgrRaceRig({ stallMs: 300, queryMode: 'reject', intervene: false })
	await assert.rejects(() => rig.mgr.requestPairingCode('628123456789'))
	const registered = mkMgrCreds(2222, '628111@s.whatsapp.net')
	rig.current = registered
	await rig.host.saveCreds(registered)
	await sleep(600)
	const storeLast = rig.writes[rig.writes.length - 1] ?? 'none'
	assert.match(storeLast, /regId=2222/, `store converges to the registered creds; writes: ${JSON.stringify(rig.writes)}`)
})

test('HB-924 add. 1: controls — fast saves keep both scenarios sound', async () => {
	const rigA = buildMgrRaceRig({ stallMs: 0, queryMode: 'ref', intervene: false })
	const code = await rigA.mgr.requestPairingCode('628123456789')
	assert.equal(typeof code, 'string')
	assert.match(rigA.writes[rigA.writes.length - 1] ?? 'none', /regId=1111/)
	const rigB = buildMgrRaceRig({ stallMs: 0, queryMode: 'reject', intervene: false })
	await assert.rejects(() => rigB.mgr.requestPairingCode('628123456789'))
	const registered = mkMgrCreds(2222, '628111@s.whatsapp.net')
	rigB.current = registered
	await rigB.host.saveCreds(registered)
	await sleep(50)
	assert.match(rigB.writes[rigB.writes.length - 1] ?? 'none', /regId=2222/)
})

// ---- HB-731 add. 1: client entry points after end() --------------------------------

// HB-795 add. 43 (3.0.22): normalization and store saves prove
// pair consistency, so the fixed pairs are genuine X25519 pairs
// (one per fill).
const fixedGenuine = new Map()
const fixedGenuinePair = (fill) => {
	if (!fixedGenuine.has(fill)) {
		const { publicKey, privateKey } = generateKeyPairSync('x25519')
		fixedGenuine.set(fill, {
			publicKey: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
			privateKey: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32))
		})
	}

	const pair = fixedGenuine.get(fill)
	return { publicKey: Buffer.from(pair.publicKey), privateKey: Buffer.from(pair.privateKey) }
}
const fixedPair = (fill) => {
	const pair = fixedGenuinePair(fill)
	return { public: pair.publicKey, private: pair.privateKey }
}
const fixedCredPair = (fill) => fixedGenuinePair(fill)

class RecordingCredsStore extends MemoryCredsStore {
	constructor() {
		super()
		this.saves = []
	}

	async save(creds) {
		this.saves.push({ registrationId: creds.registrationId, me: creds.me?.id ?? null })
		return super.save(creds)
	}
}

test('HB-731 add. 1: requestPairingCode started after end() refuses with session/client-closed and never rolls stale creds over a successor', async () => {
	const store = new RecordingCredsStore()
	const stale = { identityKey: fixedPair(0x11), noiseKey: fixedPair(0x22), registrationId: 1111 }
	const successor = {
		identityKey: fixedCredPair(0x33),
		noiseKey: fixedCredPair(0x44),
		registrationId: 2222,
		me: { id: '628222222222@s.whatsapp.net' }
	}
	const client = createClient({
		url: 'wss://127.0.0.1:1',
		credsStore: store,
		initialCreds: stale,
		transportFactory: () => ({
			connect: async () => {
				throw new Error('fake-transport-down')
			},
			send: async () => undefined,
			close: async () => undefined,
			dispose: () => undefined,
			onData: () => () => undefined,
			onClose: () => () => undefined,
			onError: () => () => undefined
		}),
		reconnect: { enabled: false }
	})
	await assert.rejects(() => client.connect())
	await client.end()
	await store.save(successor)
	const savesAfterSuccessor = store.saves.length
	await assert.rejects(() => client.requestPairingCode('628123456789'), hasCode('session/client-closed'))
	await assert.rejects(() => client.cancelPairingCode(), hasCode('session/client-closed'))
	assert.equal(store.saves.length, savesAfterSuccessor, 'no post-end save touched the shared store')
	const final = await store.load()
	assert.equal(final?.registrationId, 2222, 'the successor credentials stand')
})

// ---- HB-925: pinning test (fixed in Batch B as HB-746 add. 1) -----------------------

test('HB-925 (pinning, fixed as HB-746 add. 1): send() to a broadcast target is refused up front — no frame, no dead letter', async () => {
	const signal = new EngineSignalProvider()
	const port = new MsgFakePort(signal, G_ME_JID)
	const bus = new TypedBus()
	const deadLetters = []
	bus.on('messages.dead-letter', (entry) => deadLetters.push(entry))
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	for (const target of ['status@broadcast', '120363000000000001@broadcast']) {
		let outcome = 'resolved'
		try {
			await service.send(target, { text: 'hello' })
		} catch (err) {
			outcome = codeOf(err)
		}

		assert.equal(outcome, 'messages/broadcast-unsupported', target)
	}

	assert.equal(port.sent.length, 0)
	assert.equal(deadLetters.length, 0)
	service.dispose()
})

// ---- HB-931: durable redelivery suppression for newsletter + bot branches ----------

const H_A_JID = '628111@s.whatsapp.net'
const H_B_JID = '628222@s.whatsapp.net'
const H_A_ID = '628111'
const H_B_ID = '628222'
const H_CHANNEL = '120363040000000001@newsletter'

const pairedProviders = async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	await a.processPeerBundle(H_B_ID, await bundleFor(b))
	await b.processPeerBundle(H_A_ID, await bundleFor(a, 100))
	return { a, b }
}

test('HB-931: a newsletter plaintext stanza redelivered after a restart is not re-announced', async () => {
	const { b } = await pairedProviders()
	const store = new MemoryMessageStore()
	const upserts = []
	const mkService = () => {
		const port = new MsgFakePort(b, H_B_JID)
		const bus = new TypedBus()
		bus.on('messages.upsert', ({ message }) => upserts.push(message))
		const svc = new MessagesService(port, bus, { store, sleep: instantSleep })
		svc.start()
		return { port, svc }
	}
	const built = buildOutgoing({ text: 'Channel hello' })
	const stanza = {
		tag: 'message',
		attrs: { from: H_CHANNEL, id: 'CH-1', server_id: 'SRV-1', participant: H_A_JID },
		content: [{ tag: 'plaintext', content: built.protoBytes }]
	}
	const s1 = mkService()
	s1.port.inject(stanza)
	await waitFor(() => upserts.length === 1, 'first newsletter upsert')
	s1.svc.dispose()
	const s2 = mkService()
	s2.port.inject(stanza)
	await sleep(300)
	assert.equal(upserts.length, 1, 'the redelivery was suppressed by the durable committed-check')
	s2.svc.dispose()
})

test('HB-931: a bot-only msmsg stanza redelivered after a restart is not re-announced', async () => {
	const { b } = await pairedProviders()
	const store = new MemoryMessageStore()
	const secret = new Uint8Array(32).fill(7)
	const events = []
	const mkService = () => {
		const port = new MsgFakePort(b, H_B_JID)
		const bus = new TypedBus()
		bus.on('messages.meta-ai', (event) => events.push(event))
		const svc = new MessagesService(port, bus, { store, sleep: instantSleep, botMessageSecret: () => secret })
		svc.start()
		return { port, svc }
	}
	const built = buildOutgoing({ text: 'Bot reply here' })
	const body = encryptMsmsgBotMessage({
		plaintext: built.protoBytes,
		secret,
		iv: new Uint8Array(12),
		messageId: 'BOT-1',
		targetJid: H_B_JID
	})
	const stanza = {
		tag: 'message',
		attrs: { from: H_A_JID, id: 'BOT-1' },
		content: [{ tag: 'msmsg', content: new Uint8Array(body) }]
	}
	const s1 = mkService()
	s1.port.inject(stanza)
	await waitFor(() => events.length === 1, 'first bot announcement')
	s1.svc.dispose()
	const s2 = mkService()
	s2.port.inject(stanza)
	await sleep(300)
	assert.equal(events.length, 1, 'the redelivery was suppressed by the durable bot commit marker')
	s2.svc.dispose()
})

// ---- HB-737 add. 6: canonicalContentKey hardening -----------------------------------

test('HB-737 add. 6: cyclic / BigInt re-send content reads as a structured duplicate-id conflict, never a raw crash', async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	await a.processPeerBundle(H_B_ID, await bundleFor(b))
	await b.processPeerBundle(H_A_ID, await bundleFor(a, 100))
	const port = new MsgFakePort(a, H_A_JID)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	const firstContent = { text: 'first content' }
	await service.send(H_B_JID, firstContent, { messageId: 'CYC1' })
	const cyclicContent = { text: 'second content' }
	cyclicContent.self = cyclicContent
	await assert.rejects(() => service.send(H_B_JID, cyclicContent, { messageId: 'CYC1' }), hasCode('messages/duplicate-message-id'))
	await assert.rejects(() => service.send(H_B_JID, { text: 'third content', extra: 1n }, { messageId: 'CYC1' }), hasCode('messages/duplicate-message-id'))
	// Control: a plain different content under the same id is refused the same way.
	await assert.rejects(() => service.send(H_B_JID, { text: 'fifth content' }, { messageId: 'CYC1' }), hasCode('messages/duplicate-message-id'))
	// Post-commit host mutation of the caller's object must not poison
	// the stored record: the store deep-copied it at commit time.
	firstContent.self = firstContent
	await assert.rejects(() => service.send(H_B_JID, { text: 'sixth content' }, { messageId: 'CYC1' }), hasCode('messages/duplicate-message-id'))
	service.dispose()
})

// ---- HB-813 add. 2: decrypt-failure close armed once across chunks -------------------

const GARBAGE_FRAME = () => frameMessage(Buffer.from(Array.from({ length: 48 }, (_, i) => (i * 37 + 11) & 0xff)))

test('HB-813 add. 2: five garbage chunks inside the close window call transport.close() exactly once', async () => {
	const rig = makeNoiseRig()
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: () => {
			holder.transport = new NoiseFakeTransport(rig)
			return holder.transport
		},
		initialCreds: registeredRaw(),
		reconnect: { enabled: false }
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	const transport = holder.transport
	const before = transport.closeCalls
	for (let i = 0; i < 5; i += 1) {
		transport.deliverSync(GARBAGE_FRAME())
	}

	assert.equal(transport.closeCalls - before, 1)
	await client.end()
})

// ---- HB-798 add. 1: ReconnectManager bounds socket.connect() --------------------------

class FakeSocket {
	constructor(mode) {
		this.mode = mode
		this.handlers = new Map()
		this.connectCalls = 0
		this.endCalls = 0
	}

	get events() {
		return {
			on: (event, handler) => {
				if (!this.handlers.has(event)) {
					this.handlers.set(event, new Set())
				}

				this.handlers.get(event).add(handler)
				return () => this.handlers.get(event).delete(handler)
			}
		}
	}

	connect() {
		this.connectCalls += 1
		if (this.mode === 'hang') {
			return new Promise(() => {})
		}

		return Promise.resolve()
	}

	end() {
		this.endCalls += 1
		return Promise.resolve()
	}
}

test('HB-798 add. 1: a socket whose connect() never settles no longer parks the retry loop', async () => {
	const sockets = []
	const mgr = createReconnectManager({
		connect: () => {
			const socket = new FakeSocket('hang')
			sockets.push(socket)
			return socket
		},
		connectTimeoutMs: 50,
		sleep: instantSleep
	})
	const startPromise = mgr.start()
	startPromise.catch(() => {})
	await sleep(400)
	assert.ok(mgr.attempts > 1, `attempts kept growing (got ${mgr.attempts})`)
	assert.ok(sockets.length > 1, 'later attempts built fresh sockets')
	const disposeOutcome = await Promise.race([mgr.dispose().then(() => 'settled'), sleep(1000).then(() => 'pending')])
	assert.equal(disposeOutcome, 'settled')
})

test('HB-798 add. 1: control — a socket whose connect() resolves starts cleanly', async () => {
	const mgr = createReconnectManager({
		connect: () => new FakeSocket('ok'),
		connectTimeoutMs: 50,
		sleep: instantSleep
	})
	const startOutcome = await Promise.race([mgr.start().then(() => 'settled'), sleep(500).then(() => 'pending')])
	assert.equal(startOutcome, 'settled')
	await mgr.dispose()
})

// ---- HB-891 add. 2: tracked-send framing failure poisons the session ------------------

test('HB-891 add. 2: an oversized tracked send rejects frame-too-large and poisons the session, mirroring sendNode', async () => {
	const rig = makeNoiseRig()
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		transportFactory: () => {
			holder.transport = new NoiseFakeTransport(rig)
			holder.transport.sendTracked = async (data) => {
				holder.transport.send(data)
			}
			return holder.transport
		},
		initialCreds: registeredRaw(),
		reconnect: { enabled: false }
	})
	let prekeySeen = false
	client.events.on('prekeys.upload', () => {
		prekeySeen = true
	})
	await client.connect()
	await waitFor(() => client.session.state() === 'registered', 'registered state')
	await waitFor(() => prekeySeen, 'prekey upload', 30000)
	const bigNode = { tag: 'iq', attrs: { id: 'hb891-big', type: 'get' }, content: Buffer.alloc(17_000_000) }
	await assert.rejects(() => client.session.sendNodeTracked(bigNode), hasCode('session/frame-too-large'))
	const smallNode = { tag: 'iq', attrs: { id: 'hb891-small', type: 'get' } }
	await assert.rejects(() => client.session.sendNodeTracked(smallNode), hasCode('session/session-poisoned'))
	await client.end()
})

// ---- HB-807 add. 1: sound sticker cap re-checked after the stamp -----------------------

const makeWebp = (total) => {
	const out = new Uint8Array(total)
	const enc = new TextEncoder()
	const setStr = (off, s) => out.set(enc.encode(s), off)
	const setU32 = (off, v) => new DataView(out.buffer).setUint32(off, v, true)
	setStr(0, 'RIFF')
	setU32(4, total - 8)
	setStr(8, 'WEBP')
	setStr(12, 'VP8L')
	// Batch 3.0.25 amendment (item 210): VP8L data carries a
	// byte past the 5-byte header; the XTRA chunk still starts
	// at 26 (no pad byte with an even payload).
	setU32(16, 6)
	out[20] = 0x2f
	const xtraLen = total - 26 - 8
	setStr(26, 'XTRA')
	setU32(30, xtraLen)
	return out
}

// HB-957 addendum 2 fixture amendment: the descriptor hash
// is the SHA-256 of the bytes handed to the port.
// HB-1041 addendum 2: the sound-sticker builder probes the
// audio as a genuine Ogg/Opus stream before upload.
const OGG_CRC_TABLE = (() => {
	const table = new Uint32Array(256)
	for (let i = 0; i < 256; i++) {
		let r = (i << 24) >>> 0
		for (let j = 0; j < 8; j++) {
			r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0
		}

		table[i] = r >>> 0
	}

	return table
})()
const oggCrc = (page) => {
	let crc = 0
	for (let i = 0; i < page.length; i++) {
		crc = (((crc << 8) >>> 0) ^ OGG_CRC_TABLE[((crc >>> 24) & 0xff) ^ page[i]]) >>> 0
	}

	return crc >>> 0
}
const oggPage = (headerType, granule, seq, packet) => {
	const segs = []
	let rem = packet.length
	while (rem >= 255) {
		segs.push(255)
		rem -= 255
	}

	segs.push(rem)
	const page = new Uint8Array(27 + segs.length + packet.length)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[5] = headerType
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, 42, true)
	view.setUint32(18, seq >>> 0, true)
	page[26] = segs.length
	page.set(segs, 27)
	page.set(packet, 27 + segs.length)
	view.setUint32(22, oggCrc(page), true)
	return page
}
const makeOggOpus = () => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = 0x38
	head[11] = 0x01
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	// HB-1041 addendum 3: the granule agrees with preSkip
	// (312) + the one 960-sample packet = 1272; the former
	// 2232 named a second packet this stream does not carry.
	const pages = [oggPage(0x02, 0, 0, head), oggPage(0x00, 0, 1, tags), oggPage(0x04, 1272, 2, new Uint8Array([8, 1, 2, 3]))]
	const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of pages) {
		out.set(p, at)
		at += p.length
	}

	return out
}

// Batch 3.0.25 amendment (item 76): the enc hash is the
// one this mediaKey produces over the uploaded bytes.
const soundDescriptor = (bytes, mediaType) => ({
	url: 'https://mmg.whatsapp.net/direct-path',
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
	fileEncSha256: computeMediaEncSha256(new Uint8Array(32), mediaType, bytes),
	mediaKey: new Uint8Array(32),
	directPath: '/direct-path'
})

test('HB-807 add. 1: an at-cap sound sticker input is refused after the stamp pushes it over the cap', async () => {
	const uploaded = []
	const upload = async (bytes, mediaType) => {
		uploaded.push({ mediaType, len: bytes.length })
		return soundDescriptor(bytes, mediaType)
	}
	await assert.rejects(() => buildSoundSticker(upload, makeWebp(SOUND_STICKER_MAX_STICKER_BYTES), makeOggOpus()), hasCode('service/invalid-request'))
	assert.equal(uploaded.filter((u) => u.mediaType === 'sticker').length, 0, 'nothing was uploaded')
})

test('HB-807 add. 1: control — an input at cap-minus-stamp-delta builds and uploads within the cap', async () => {
	const probe = makeWebp(200)
	const delta = stampSoundSha256IntoWebP(probe, '00'.repeat(32)).length - probe.length
	const uploaded = []
	const upload = async (bytes, mediaType) => {
		uploaded.push({ mediaType, len: bytes.length })
		return soundDescriptor(bytes, mediaType)
	}
	const built = await buildSoundSticker(upload, makeWebp(SOUND_STICKER_MAX_STICKER_BYTES - delta), makeOggOpus())
	const stickerUpload = uploaded.find((u) => u.mediaType === 'sticker')
	assert.ok(stickerUpload)
	assert.ok(stickerUpload.len <= SOUND_STICKER_MAX_STICKER_BYTES)
	assert.equal(built.sticker.fileLength, stickerUpload.len)
})

// ---- HB-866 add. 1: participantsUpdate partial outcomes on any error type ---------------

const makeParticipants = (n) => Array.from({ length: n }, (_, i) => `100000000${String(i).padStart(4, '0')}@s.whatsapp.net`)

const makeBatchPort = (failWith) => {
	let calls = 0
	return {
		calls: () => calls,
		query: async (queriedNode) => {
			calls += 1
			if (calls === 1) {
				const add = queriedNode.content?.[0]
				const batch = add?.content ?? []
				return {
					tag: 'iq',
					attrs: { type: 'result', id: 'q1' },
					content: [
						{
							tag: 'add',
							attrs: {},
							content: batch.map((p) => ({ tag: 'participant', attrs: { jid: p.attrs.jid } }))
						}
					]
				}
			}

			throw failWith
		},
		sendNode: () => {},
		onNode: () => () => {},
		state: () => 'open',
		signal: {},
		identity: {},
		creds: () => undefined
	}
}

test('HB-866 add. 1: a plain-Error failure on batch 2 still carries batch 1 outcomes on a structured error', async () => {
	const port = makeBatchPort(new Error('transport boom'))
	const svc = new GroupsService(port, new TypedBus())
	let thrown = null
	try {
		await svc.participantsUpdate('222100000000000@g.us', makeParticipants(1025), 'add')
	} catch (err) {
		thrown = err
	}

	assert.ok(thrown instanceof KernelError, 'the failure is a structured KernelError')
	assert.equal(thrown.code, 'groups/participants-update-failed')
	assert.equal(thrown.message, 'transport boom', "the original error's message is preserved verbatim")
	assert.equal(thrown.context?.partialOutcomes?.length, 1024)
})

test('HB-866 add. 1: control — a KernelError failure on batch 2 keeps its own code and the partial outcomes', async () => {
	const port = makeBatchPort(new KernelError('iq/error', 'batch 2 rejected', {}))
	const svc = new GroupsService(port, new TypedBus())
	let thrown = null
	try {
		await svc.participantsUpdate('222100000000000@g.us', makeParticipants(1025), 'add')
	} catch (err) {
		thrown = err
	}

	assert.ok(thrown instanceof KernelError)
	assert.equal(thrown.code, 'iq/error')
	assert.equal(thrown.context?.partialOutcomes?.length, 1024)
})

// ---- HB-831 add. 1: ReactionTapWatcher clock hardening ----------------------------------

const RT_T0 = 1_700_000_000_000

const makeReactionSource = () => {
	let handler
	return {
		onReaction: (fn) => {
			handler = fn
			return () => {
				handler = undefined
			}
		},
		emit: (event) => handler(event)
	}
}

const reactionEvent = (timestampMs) => ({
	key: { chat: '628111@s.whatsapp.net', id: 'M1' },
	emoji: '👍',
	reactor: '628222@s.whatsapp.net',
	timestampMs
})

test('HB-831 add. 1: a non-function now is refused at construction with runtime/reaction-tap-invalid-options', () => {
	const source = makeReactionSource()
	assert.throws(
		() =>
			new ReactionTapWatcher(source, () => {}, { now: 42 }),
		hasCode('runtime/reaction-tap-invalid-options')
	)
})

test('HB-831 add. 1: a throwing clock no longer escapes the tap callback raw', () => {
	const source = makeReactionSource()
	let runs = 0
	const watcher = new ReactionTapWatcher(
		source,
		() => {
			runs += 1
		},
		{
			allow: () => true,
			now: () => {
				throw new Error('clock boom')
			}
		}
	)
	source.emit(reactionEvent(RT_T0))
	assert.equal(runs, 0, 'the tap is dropped against the Date.now fallback (stale), not crashed')
	watcher.stop()
})

test('HB-831 add. 1: a NaN clock no longer admits a stale tap (fail-open closed)', () => {
	const source = makeReactionSource()
	let runs = 0
	const watcher = new ReactionTapWatcher(
		source,
		() => {
			runs += 1
		},
		{ allow: () => true, now: () => NaN }
	)
	source.emit(reactionEvent(0))
	assert.equal(runs, 0)
	watcher.stop()
})

test('HB-831 add. 1: an Infinity clock no longer silently kills the watcher — a fresh tap is handled', () => {
	const source = makeReactionSource()
	let runs = 0
	const watcher = new ReactionTapWatcher(
		source,
		() => {
			runs += 1
		},
		{ allow: () => true, now: () => Infinity }
	)
	source.emit(reactionEvent(Date.now()))
	assert.equal(runs, 1)
	watcher.stop()
})

test('HB-831 add. 1: control — a healthy clock admits a fresh tap', () => {
	const source = makeReactionSource()
	let runs = 0
	const watcher = new ReactionTapWatcher(
		source,
		() => {
			runs += 1
		},
		{ allow: () => true, now: () => RT_T0 }
	)
	source.emit(reactionEvent(RT_T0))
	assert.equal(runs, 1)
	watcher.stop()
})

// ---- HB-870 add. 1: signed pre-key id 0 ---------------------------------------------------

test('HB-870 add. 1: generateSignedPreKey refuses id 0; a bundle carrying signed pre-key id 0 is refused', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(() => provider.generateSignedPreKey(0), hasCode('signal/invalid-argument'))
	const control = await provider.generateSignedPreKey(1)
	assert.equal(control.keyId, 1)
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const donorIdentity = await donor.identityKeyPair()
	const donorRegistration = await donor.registrationId()
	const donorSigned = await donor.generateSignedPreKey(1)
	const donorPreKeys = await donor.generatePreKeys(1, 1)
	await assert.rejects(
		() =>
			provider.processPeerBundle('628222', {
				registrationId: donorRegistration,
				identityKey: donorIdentity.publicKey,
				signedPreKey: { keyId: 0, publicKey: donorSigned.keyPair.publicKey, signature: donorSigned.signature },
				oneTimePreKey: { keyId: donorPreKeys[0].keyId, publicKey: donorPreKeys[0].keyPair.publicKey }
			}),
		hasCode('signal/invalid-bundle')
	)
})

// ---- HB-631 add. 1: GroupsService cache writes after dispose ------------------------------

class ParkedPort {
	constructor(reply) {
		this.reply = reply
		this.queries = []
		this.deferred = new Promise((resolve) => {
			this.resolve = resolve
		})
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return this.deferred
	}

	sendNode() {}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net' }, registrationId: 42 }
	}
}

const G631_ID = '120363012345678901@g.us'
const g631GroupNode = () => node('group', { id: G631_ID, subject: 'T', creator: '628111@s.whatsapp.net' })
const flushMicro = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

test('HB-631 add. 1: a createGroup resolving after dispose() does not resurrect the metadata cache', async () => {
	const port = new ParkedPort(iqResult([g631GroupNode()]))
	const svc = new GroupsService(port, new TypedBus())
	const run = svc.createGroup('T', ['628111@s.whatsapp.net'])
	await flushMicro()
	svc.dispose()
	// Batch 3.0.24 item 55 (HB-631 addendum 4): a disposed
	// service refuses getGroupMetadata with service/disposed,
	// so the cache is probed after a restart — and the restart
	// lands BEFORE the parked create resolves, so the probe
	// also proves the generation guard: the pre-dispose write
	// must not resurrect the entry into the new lifecycle.
	svc.start()
	port.resolve(iqResult([g631GroupNode()]))
	await run
	const before = port.queries.length
	await svc.getGroupMetadata(G631_ID)
	assert.equal(port.queries.length - before, 1, 'the post-dispose get re-queries instead of hitting a resurrected cache entry')
	svc.dispose()
})

test('HB-631 add. 1: a fetchAllParticipating resolving after dispose() does not resurrect the metadata cache', async () => {
	const reply = iqResult([node('groups', {}, [g631GroupNode()])])
	const port = new ParkedPort(reply)
	const svc = new GroupsService(port, new TypedBus())
	const run = svc.fetchAllParticipating()
	await flushMicro()
	svc.dispose()
	// Batch 3.0.24 item 55 (HB-631 addendum 4): a disposed
	// service refuses getGroupMetadata with service/disposed,
	// so the cache is probed after a restart — and the restart
	// lands BEFORE the parked bulk resolves, so the epoch
	// guard (not the disposed flag) is what must stale the
	// pre-dispose bulk record.
	svc.start()
	port.resolve(reply)
	await run
	const before = port.queries.length
	// The re-query is the assertion; its reply shape is the bulk
	// response, which the single-fetch parser refuses — swallowed.
	await svc.getGroupMetadata(G631_ID).catch(() => {})
	assert.equal(port.queries.length - before, 1)
	svc.dispose()
})

test('HB-631 add. 1: controls — without dispose the createGroup result is cached; the single-fetch path stays guarded after dispose', async () => {
	const portA = new ParkedPort(iqResult([g631GroupNode()]))
	const svcA = new GroupsService(portA, new TypedBus())
	const runA = svcA.createGroup('T', ['628111@s.whatsapp.net'])
	await flushMicro()
	portA.resolve(iqResult([g631GroupNode()]))
	await runA
	const beforeA = portA.queries.length
	await svcA.getGroupMetadata(G631_ID)
	assert.equal(portA.queries.length - beforeA, 0, 'cache hit without dispose')
	const portB = new ParkedPort(iqResult([g631GroupNode()]))
	const svcB = new GroupsService(portB, new TypedBus())
	const runB = svcB.getGroupMetadata(G631_ID)
	await flushMicro()
	svcB.dispose()
	// Batch 3.0.24 item 55 (HB-631 addendum 4): the disposed
	// latch refuses the probe get, so restart first — the
	// restart lands before the parked fetch resolves, and the
	// retired ticket (not the flag) must keep its write out.
	svcB.start()
	portB.resolve(iqResult([g631GroupNode()]))
	await runB
	const beforeB = portB.queries.length
	await svcB.getGroupMetadata(G631_ID)
	assert.equal(portB.queries.length - beforeB, 1, 'the single-fetch path re-queries after dispose (HB-795 add. 3 guard intact)')
	svcA.dispose()
	svcB.dispose()
})
