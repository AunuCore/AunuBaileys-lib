// fix320-g29.test.mjs — batch 3.0.20 group G29 (run-2734, focus 6
// auth-state/store) regressions: an unverified participant_alt claim
// displacing a verified identity mapping after one-sided eviction,
// the single-file lock release unlinking a stealer's lock, raw host
// errors escaping the identity/migration snapshot boundaries, the
// auth-state trim counting non-canonical numeric ghost keys, the
// in-memory message store filing unvalidated snapshots, accepting a
// foreign chatId, copying content without budgets, and storing
// out-of-domain timestamps, an app-state preview consuming a
// collection slot, and a leading-zero me.id the creds boundary
// accepted while the identity map refused it. Fully offline.

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import test from 'node:test'

import { IdentityMap, resolveOutboundAddress } from '../dist/esm/identity/identity.js'
import { MemoryCredsStore, normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { applyMigration } from '../dist/esm/migration/convert.js'
import { AppStatePatcher, boolAction } from '../dist/esm/services/appstate.js'
import { MemoryMessageStore } from '../dist/esm/services/messages.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'
import { MemoryAuthKeyValueStore, SingleFileKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const codeOf = async (fn) => {
	try {
		await fn()
		return 'RESOLVED'
	} catch (err) {
		return err && err.code ? err.code : `NONE:${err && err.constructor ? err.constructor.name : typeof err}:${err && err.message ? err.message : ''}`
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// HB-1039: a refused claim refreshed only the PN side of the old
// dual-map shape, so eviction dropped the LID side of a verified
// pair while the PN side survived; a later unverified claim naming
// the orphaned LID displaced the verified mapping.
test('HB-1039 identity-unverified-claim-cannot-displace-after-one-sided-eviction', () => {
	const m = new IdentityMap(2)
	m.link('628111@s.whatsapp.net', '628111@lid')
	m.link('628222@s.whatsapp.net', '628222@lid')
	assert.equal(m.linkAltClaim('628111@s.whatsapp.net', '628999@lid'), false)
	m.link('628333@s.whatsapp.net', '628333@lid')
	assert.equal(m.linkAltClaim('628999@s.whatsapp.net', '628111@lid'), false)
	assert.equal(m.pnFor('628111@lid'), '628111@s.whatsapp.net')
	assert.equal(m.lidFor('628111@s.whatsapp.net'), '628111@lid')
	// A genuinely new pair is still recordable after eviction pressure.
	assert.equal(m.linkAltClaim('628444@s.whatsapp.net', '628444@lid'), true)
	assert.equal(m.pnFor('628444@lid'), '628444@s.whatsapp.net')
})

// HB-1004 addendum 160: snapshot reads and the constructor's bound
// rendering escaped raw on throwing host accessors.
test('HB-1004 addendum 160 identity-outbound-throwing-getter-structured', async () => {
	const evil = {
		get address() {
			throw new Error('boom-addr')
		},
		contentKind: 'text'
	}
	assert.equal(await codeOf(() => resolveOutboundAddress(evil)), 'identity/invalid-outbound-input')
})

test('HB-1004 addendum 160 identity-map-ctor-throwing-tostring-structured', async () => {
	const code = await codeOf(
		() =>
			new IdentityMap({
				toString() {
					throw new Error('boom-ctor')
				}
			})
	)
	assert.match(code, /invalid-max-entries/)
	assert.doesNotMatch(code, /boom-ctor/)
})

// HB-982 addendum 82: non-canonical numeric ghost keys counted
// toward the trim cap and aged as freshest, permanently stealing a
// slot from legitimate records.
test('HB-982 addendum 82 auth-state-trim-ignores-noncanonical-numeric-keys', async () => {
	const spkRecord = (keyId) => {
		const pair = generateX25519KeyPair()
		const pub = new Uint8Array(33)
		pub[0] = 0x05
		pub.set(pair.publicKey, 1)
		return { keyId, keyPair: { publicKey: pub, privateKey: new Uint8Array(pair.privateKey) }, signature: new Uint8Array(64).fill(7) }
	}
	const backend = new MemoryAuthKeyValueStore()
	const state = makeAuthStateFromStore(backend)
	for (let id = 1; id <= 1000; id += 1) {
		await state.signalStore.saveSignedPreKey(spkRecord(id))
	}

	await backend.set('default:signed-pre-key:007', 'ghost')
	await backend.set('default:signed-pre-key:0', 'ghost')
	await state.signalStore.saveSignedPreKey(spkRecord(1001))
	const ids = await state.signalStore.signedPreKeyIds()
	assert.equal(ids.length, 1000)
	assert.equal(ids.includes(2), true)
	assert.equal(ids.includes(1001), true)
	assert.equal(state.evictionCounts().signedPreKey, 1)
})

// HB-1004 addendum 161: the store key and the stored record came
// from re-reads of a changing getter, filing the record under an id
// that was never validated.
test('HB-1004 addendum 161 memory-message-store-upsert-files-validated-snapshot', () => {
	const store = new MemoryMessageStore()
	let reads = 0
	const flip = {
		get id() {
			reads += 1
			return reads === 1 ? 'A' : reads === 2 ? 'B' : 'C'
		},
		chatId: '628111@s.whatsapp.net',
		from: '628222@s.whatsapp.net',
		fromMe: false,
		timestamp: 1700000000000,
		content: { text: 'hi' }
	}
	store.upsert('628111@s.whatsapp.net', flip)
	assert.equal(store.get('628111@s.whatsapp.net', 'A')?.id, 'A')
	assert.equal(store.get('628111@s.whatsapp.net', 'B'), undefined)
	assert.equal(store.get('628111@s.whatsapp.net', 'C'), undefined)
})

// HB-1015 addendum 18: a record whose own chatId names another chat
// was filed under the parameter chat, unfindable through its claim.
test('HB-1015 addendum 18 memory-message-store-upsert-rejects-chatid-mismatch', async () => {
	const store = new MemoryMessageStore()
	const code = await codeOf(() =>
		store.upsert('628111@s.whatsapp.net', {
			id: 'M1',
			chatId: '628999@s.whatsapp.net',
			from: '628222@s.whatsapp.net',
			fromMe: false,
			timestamp: 1,
			content: { text: 'x' }
		})
	)
	assert.equal(code, 'messages/invalid-input')
	store.upsert('628111@s.whatsapp.net', {
		id: 'M1',
		chatId: '628111@s.whatsapp.net',
		from: '628222@s.whatsapp.net',
		fromMe: false,
		timestamp: 1,
		content: { text: 'x' }
	})
	assert.equal(store.get('628111@s.whatsapp.net', 'M1')?.chatId, '628111@s.whatsapp.net')
})

// HB-982 addendum 83: the recursive copy had no depth/node/byte
// budgets and no guarded reads — deep content blew the stack as a
// raw RangeError and hostile accessors escaped raw.
test('HB-982 addendum 83 memory-message-store-deep-content-structured-refusal', async () => {
	const store = new MemoryMessageStore()
	let deep = { leaf: 1 }
	for (let i = 0; i < 200000; i += 1) {
		deep = { a: deep }
	}

	const code = await codeOf(() =>
		store.upsert('628111@s.whatsapp.net', {
			id: 'D1',
			chatId: '628111@s.whatsapp.net',
			from: '628222@s.whatsapp.net',
			fromMe: false,
			timestamp: 1,
			content: deep
		})
	)
	assert.equal(code, 'messages/invalid-input')
	const proxyView = new Proxy(new Uint8Array(32).fill(3), {})
	const proxyCode = await codeOf(() =>
		store.upsert('628111@s.whatsapp.net', {
			id: 'D2',
			chatId: '628111@s.whatsapp.net',
			from: '628222@s.whatsapp.net',
			fromMe: false,
			timestamp: 1,
			content: { blob: proxyView }
		})
	)
	assert.equal(proxyCode, 'messages/invalid-input')
	let shallow = { leaf: 1 }
	for (let i = 0; i < 10; i += 1) {
		shallow = { a: shallow }
	}

	store.upsert('628111@s.whatsapp.net', {
		id: 'D3',
		chatId: '628111@s.whatsapp.net',
		from: '628222@s.whatsapp.net',
		fromMe: false,
		timestamp: 1,
		content: shallow
	})
	assert.notEqual(store.get('628111@s.whatsapp.net', 'D3'), undefined)
})

// HB-974 addendum 26: out-of-domain timestamps were stored verbatim.
test('HB-974 addendum 26 memory-message-store-timestamp-epoch-domain', async () => {
	const store = new MemoryMessageStore()
	const base = { chatId: '628111@s.whatsapp.net', from: '628222@s.whatsapp.net', fromMe: false, content: { text: 'x' } }
	assert.equal(await codeOf(() => store.upsert('628111@s.whatsapp.net', { ...base, id: 'T1', timestamp: 1e308 })), 'messages/invalid-input')
	assert.equal(await codeOf(() => store.upsert('628111@s.whatsapp.net', { ...base, id: 'T2', timestamp: 1.5 })), 'messages/invalid-input')
	assert.equal(await codeOf(() => store.upsert('628111@s.whatsapp.net', { ...base, id: 'T3', timestamp: 4102444800001 })), 'messages/invalid-input')
	store.upsert('628111@s.whatsapp.net', { ...base, id: 'T4', timestamp: 1700000000000 })
	assert.equal(store.get('628111@s.whatsapp.net', 'T4')?.timestamp, 1700000000000)
})

// HB-1004 addendum 162: applyMigration's snapshot reads escaped raw
// on throwing getters and Proxy-wrapped key views.
test('HB-1004 addendum 162 apply-migration-throwing-targets-getter-structured', async () => {
	const a = generateX25519KeyPair()
	const b = generateX25519KeyPair()
	const result = {
		creds: {
			identityKey: { publicKey: new Uint8Array(a.publicKey), privateKey: new Uint8Array(a.privateKey) },
			noiseKey: { publicKey: new Uint8Array(b.publicKey), privateKey: new Uint8Array(b.privateKey) },
			registrationId: 42
		},
		preKeys: [],
		sessions: [],
		peerIdentities: [],
		senderKeys: [],
		lidMappings: [],
		appStateSyncKeys: [],
		appStateSyncVersions: []
	}
	const evilTargets = {
		get credsStore() {
			throw new Error('boom-targets')
		},
		signalStore: new InMemorySignalStore()
	}
	assert.equal(await codeOf(() => applyMigration(result, evilTargets)), 'migration/bad-targets')
})

test('HB-1004 addendum 162 apply-migration-proxy-key-view-structured', async () => {
	const a = generateX25519KeyPair()
	const b = generateX25519KeyPair()
	const proxyView = new Proxy(new Uint8Array(32).fill(3), {})
	const result = {
		creds: {
			identityKey: { publicKey: new Uint8Array(a.publicKey), privateKey: new Uint8Array(a.privateKey) },
			noiseKey: { publicKey: new Uint8Array(b.publicKey), privateKey: new Uint8Array(b.privateKey) },
			registrationId: 42
		},
		preKeys: [{ keyId: 1, keyPair: { publicKey: proxyView, privateKey: new Uint8Array(32).fill(4) } }],
		sessions: [],
		peerIdentities: [],
		senderKeys: [],
		lidMappings: [],
		appStateSyncKeys: [],
		appStateSyncVersions: []
	}
	const code = await codeOf(() => applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() }))
	assert.equal(code, 'migration/bad-result')
})

// HB-593 addendum 4: a "pure" preview stored fresh collection state
// and permanently consumed one of the sixteen collection slots.
test('HB-593 addendum 4 appstate-preview-does-not-consume-collection-slot', async () => {
	const port = { query: async () => ({ tag: 'iq', attrs: {}, content: [] }) }
	const keys = {
		keyId: new Uint8Array([1, 2, 3]),
		indexKey: new Uint8Array(32).fill(1),
		valueEncryptionKey: new Uint8Array(32).fill(2),
		valueMacKey: new Uint8Array(32).fill(3),
		snapshotMacKey: new Uint8Array(32).fill(4),
		patchMacKey: new Uint8Array(32).fill(5)
	}
	const patcher = new AppStatePatcher(port, { keys: () => keys })
	const spec = (collection) => ({ collection, index: ['star', 'msg1'], apiVersion: 1, operation: 'SET', actionField: 17, actionInner: boolAction(true) })
	patcher.buildPatchNode(spec('prev1'))
	assert.equal(patcher.collectionState('prev1'), undefined)
	for (let i = 2; i <= 16; i += 1) {
		patcher.buildPatchNode(spec(`prev${i}`))
	}

	await patcher.applyPatch(spec('real1'))
	assert.equal(patcher.collectionState('real1')?.version, 1)
})

// HB-755 addendum 5: releasing a stolen lock unlinked the stealer's
// live lock, reopening the two-writer clobber window.
test('HB-755 addendum 5 single-file-lock-release-keeps-foreign-lock', async () => {
	const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'g29-lock-'))
	try {
		const seedEntries = {}
		const bigVal = 'x'.repeat(16384)
		for (let i = 0; i < 3000; i += 1) {
			seedEntries[`seed:${i}`] = bigVal
		}

		let verdict = 'inconclusive'
		for (let attempt = 1; attempt <= 3 && verdict === 'inconclusive'; attempt += 1) {
			const file = path.join(dir, `auth${attempt}.json`)
			await fsp.writeFile(file, JSON.stringify({ version: 1, entries: seedEntries }))
			const store = new SingleFileKeyValueStore(file)
			let settled = false
			const pending = store.set('probe:key', 'v').then(
				() => {
					settled = true
				},
				() => {
					settled = true
				}
			)
			const lockPath = `${file}.lock`
			let swapped = false
			let inoC = -1
			for (let i = 0; i < 5000 && !settled; i += 1) {
				if (fs.existsSync(lockPath)) {
					try {
						fs.unlinkSync(lockPath)
						fs.writeFileSync(lockPath, 'C')
						inoC = fs.statSync(lockPath).ino
						swapped = !settled
					} catch {
						// raced the release; retry on the next attempt
					}

					break
				}

				await sleep(1)
			}

			await pending
			if (!swapped) {
				store.dispose()
				continue
			}

			const lockAfter = fs.existsSync(lockPath)
			const inoAfter = lockAfter ? fs.statSync(lockPath).ino : -1
			verdict = lockAfter && inoAfter === inoC ? 'foreign-lock-survived' : 'foreign-lock-unlinked'
			store.dispose()
		}

		assert.equal(verdict, 'foreign-lock-survived')
		const control = new SingleFileKeyValueStore(path.join(dir, 'auth-control.json'))
		await control.set('k', 'v')
		assert.equal(fs.existsSync(`${path.join(dir, 'auth-control.json')}.lock`), false)
		assert.equal(await control.get('k'), 'v')
		control.dispose()
	} finally {
		await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
	}
})

// HB-1027 addendum 6: the creds boundary accepted a leading-zero
// me.id the identity map refuses, so the own LID mapping was
// silently never recorded.
test('HB-1027 addendum 6 creds-me-id-leading-zero-refused', async () => {
	const a = generateX25519KeyPair()
	const b = generateX25519KeyPair()
	const raw = (meId) => ({
		identityKey: { public: a.publicKey, private: a.privateKey },
		noiseKey: { public: b.publicKey, private: b.privateKey },
		registrationId: 7,
		me: { id: meId }
	})
	const code = await codeOf(() => normalizeCredentials(raw('00123@s.whatsapp.net')))
	assert.match(code, /session\//)
	const ok = normalizeCredentials(raw('628123@s.whatsapp.net'))
	assert.equal(ok.me?.id, '628123@s.whatsapp.net')
})

test('HB-1039 g29 no unhandled rejections', async () => {
	await sleep(60)
	assert.equal(unhandled, 0)
})
