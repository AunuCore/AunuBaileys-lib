// fix314-g2-auth.test.mjs — Batch G2 regression tests for release
// 3.0.14 (heartbeat run-2545, auth-state/store focus):
// - HB-732 add. 1: the pairing-window monotonic guard was
//   check-then-await-then-write with no serialization, so two
//   concurrent fire-and-forget saves both passed the guard and
//   the stale attempts=1 write landing last refunded the budget.
// - HB-1014: clearAll() did not join the serializeCollection
//   chains, so queued collection saves landed after the clear
//   resolved and resurrected a logged-out session.
// - HB-1004 add. 46: StatusStore content/author getters and
//   plain-object aliases defeated the HB-855 guard and desynced
//   the store key from the stored entry; extractStatusEntry
//   re-read id/timestamp after validation; VersionStore
//   validated one storage.read/write read and snapshotted a
//   second.
// - HB-1015: malformed backend return values leaked verbatim or
//   threw raw TypeErrors (SQL/Mongo/Redis rows, documents, keys;
//   adapter get/list), and an oversized pre-key id suffix in the
//   namespace surfaced as Infinity from preKeyIds.
// Fully offline; in-memory fakes only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { extractStatusEntry, makeStatusStore } from '../dist/esm/services/status-store.js'
import { createVersionStore } from '../dist/esm/services/version-store.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MongoKeyValueStore, RedisKeyValueStore, SqlKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

// HB-625 addendum 19: saves prove the record shape, so valid
// saves below carry a genuine serialized session.
const genuineSessionText = async () => {
	const sa = new InMemorySignalStore()
	const sb = new InMemorySignalStore()
	const a = new EngineSignalProvider(sa)
	const b = new EngineSignalProvider(sb)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('628222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	await a.encryptForPeer('628222', new TextEncoder().encode('seed'))
	return sa.loadSession('628222.1')
}
const SESSION_TEXT = await genuineSessionText()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const hasCode = (code) => (error) => error?.code === code

/** Backend whose set() lands after a per-value delay (async DB-like). */
const delayedBackend = (delayFor) => {
	const map = new Map()
	return {
		map,
		async get(key) {
			return map.get(key)
		},
		async set(key, value) {
			const delay = delayFor(key, value)
			if (delay) {
				await sleep(delay)
			}

			map.set(key, value)
		},
		async delete(key) {
			map.delete(key)
		},
		async list(prefix) {
			return [...map.keys()].filter((key) => key.startsWith(prefix))
		}
	}
}

test('HB-732 add. 1: concurrent pairing-window saves cannot refund the attempt budget', async () => {
	// attempts=1 is issued first but its backend set lands last;
	// attempts=2 is issued in between. Serialized, the second save
	// reads the first one's landed window and wins.
	const backend = delayedBackend((key, value) => (key.endsWith('pairing-window') && value.includes('"attempts":1') ? 40 : 0))
	const auth = makeAuthStateFromStore(backend)
	const first = auth.credsStore.savePairingWindow({ attempts: 1, windowStartedAt: 1000 })
	const second = auth.credsStore.savePairingWindow({ attempts: 2, windowStartedAt: 1000 })
	await Promise.all([first, second])
	assert.equal((await auth.credsStore.loadPairingWindow())?.attempts, 2)

	// Control: the sequential stale write stays blocked by the guard.
	const sequential = makeAuthStateFromStore(delayedBackend(() => 0))
	await sequential.credsStore.savePairingWindow({ attempts: 2, windowStartedAt: 1000 })
	await sequential.credsStore.savePairingWindow({ attempts: 1, windowStartedAt: 1000 })
	assert.equal((await sequential.credsStore.loadPairingWindow())?.attempts, 2)

	// A clear issued after a save is not overtaken by that save.
	const clearing = makeAuthStateFromStore(delayedBackend((key) => (key.endsWith('pairing-window') ? 30 : 0)))
	const save = clearing.credsStore.savePairingWindow({ attempts: 3, windowStartedAt: 1000 })
	const clear = clearing.credsStore.clearPairingWindow()
	await Promise.all([save, clear])
	assert.equal(await clearing.credsStore.loadPairingWindow(), undefined)
})

test('HB-1014: clearAll waits out queued collection saves instead of being resurrected by them', async () => {
	const backend = delayedBackend((key) => (key.includes('session:') ? 40 : 0))
	const auth = makeAuthStateFromStore(backend)
	const first = auth.signalStore.saveSession('111.1', SESSION_TEXT)
	const second = auth.signalStore.saveSession('222.1', SESSION_TEXT)
	// HB-1014 addendum 4: a save whose serialized turn comes
	// after the epoch bump rejects structured instead of
	// reporting a success whose record was dropped. clearAll
	// bumps synchronously, before either save's turn, so both
	// reject. The rejection handlers attach now so neither
	// rejection is ever unhandled while clearAll runs.
	const firstRejects = assert.rejects(first, (err) => err.code === 'auth-state/cleared')
	const secondRejects = assert.rejects(second, (err) => err.code === 'auth-state/cleared')
	await auth.clearAll()
	assert.deepEqual(await auth.signalStore.sessionAddresses(), [])
	await firstRejects
	await secondRejects
	assert.deepEqual(await auth.signalStore.sessionAddresses(), [])

	// Control: clearAll after saves settle empties the namespace,
	// and a save issued after the clear still lands normally.
	await auth.signalStore.saveSession('333.1', SESSION_TEXT)
	await auth.clearAll()
	assert.deepEqual(await auth.signalStore.sessionAddresses(), [])
	await auth.signalStore.saveSession('444.1', SESSION_TEXT)
	assert.deepEqual(await auth.signalStore.sessionAddresses(), ['444.1'])
})

test('HB-1004 add. 46: StatusStore snapshots getter fields and never aliases caller objects', () => {
	// Batch 3.0.26 amendment (item 114, HB-974 add. 63):
	// a status author is a user address — the getter/alias
	// fixtures ride digit user addresses instead of the
	// old bare names the store now refuses.
	// Content getter: a content object during validation,
	// undefined afterwards — the validated snapshot is stored.
	const store = makeStatusStore()
	let contentReads = 0
	const entry = { id: 's1', author: '628111@s.whatsapp.net', timestamp: 5 }
	Object.defineProperty(entry, 'content', {
		get() {
			contentReads += 1
			return contentReads === 1 ? { text: 'x' } : undefined
		}
	})
	assert.deepEqual(store.saveStatus(entry)?.content, { text: 'x' })
	assert.deepEqual(store.getStatuses()[0]?.content, { text: 'x' })

	// Control: plain undefined content is still refused (HB-855).
	assert.throws(
		() => makeStatusStore().saveStatus({ id: 's1', author: '628111@s.whatsapp.net', timestamp: 5, content: undefined }),
		hasCode('service/invalid-request')
	)

	// Author getter: the entry is filed under the author it
	// carries, so a plain re-save replaces instead of duplicating.
	const store2 = makeStatusStore()
	let authorReads = 0
	const entry2 = { id: 's1', timestamp: 5, content: { text: 'x' } }
	Object.defineProperty(entry2, 'author', {
		get() {
			authorReads += 1
			return authorReads === 1 ? '628111@s.whatsapp.net' : '628222@s.whatsapp.net'
		}
	})
	store2.saveStatus(entry2)
	store2.saveStatus({ id: 's1', author: '628111@s.whatsapp.net', timestamp: 6, content: { text: 'y' } })
	assert.equal(store2.size, 1)
	assert.equal(store2.getStatuses('628111@s.whatsapp.net').length, 1)
	assert.deepEqual(store2.getStatuses('628111@s.whatsapp.net')[0]?.content, { text: 'y' })

	// Plain alias: mutating the saved object (or a returned
	// entry) afterwards does not rewrite the store.
	const store3 = makeStatusStore()
	const plain = { id: 's1', author: '628111@s.whatsapp.net', timestamp: 5, content: { text: 'x' } }
	const returned = store3.saveStatus(plain)
	plain.author = '628222@s.whatsapp.net'
	plain.content.text = 'mutated'
	returned.author = '628222@s.whatsapp.net'
	returned.content.text = 'mutated'
	store3.getStatuses()[0].content.text = 'mutated'
	assert.deepEqual(
		store3.getStatuses().map((stored) => `${stored.author}:${stored.content.text}`),
		['628111@s.whatsapp.net:x']
	)
	store3.saveStatus({ id: 's1', author: '628111@s.whatsapp.net', timestamp: 6, content: { text: 'y' } })
	assert.equal(store3.size, 1)

	// extractStatusEntry snapshots id/timestamp before validating.
	let idReads = 0
	let timestampReads = 0
	const message = { chatId: 'status@broadcast', from: '628111@s.whatsapp.net', content: { text: 'x' } }
	Object.defineProperty(message, 'id', {
		get() {
			idReads += 1
			return idReads === 1 ? 's1' : ''
		}
	})
	Object.defineProperty(message, 'timestamp', {
		get() {
			timestampReads += 1
			return timestampReads === 1 ? 5 : Number.NaN
		}
	})
	const extracted = extractStatusEntry(message)
	assert.equal(extracted?.id, 's1')
	assert.equal(extracted?.timestamp, 5)
	message.content.text = 'mutated'
	assert.deepEqual(extracted?.content, { text: 'x' })
})

test('HB-1004 add. 46: VersionStore validates the storage methods it actually binds', async () => {
	// storage.read answers a function once, then a non-function:
	// the validated function is the one remembered() calls.
	let readReads = 0
	const storage = { async write() {} }
	Object.defineProperty(storage, 'read', {
		get() {
			readReads += 1
			return readReads === 1 ? async () => JSON.stringify({ version: [2, 3000, 9] }) : 42
		}
	})
	const store = createVersionStore({ storage })
	assert.deepEqual(await store.remembered(), [2, 3000, 9])
	assert.equal(readReads, 1)

	// A plain non-function read is refused at construction (HB-802).
	assert.throws(() => createVersionStore({ storage: { read: 42, async write() {} } }), hasCode('runtime/version-invalid-options'))
})

test('HB-1015: malformed backend returns are structured corrupt-record refusals, never raw TypeErrors or leaks', async () => {
	const corrupt = hasCode('auth-state/corrupt-record')

	const sql = new SqlKeyValueStore(
		{
			async execute() {},
			async query() {
				return [null]
			}
		},
		'sqlite'
	)
	// HB-982 add. 126 (batch 3.0.25): a list row without a
	// string k is a foreign row on a shared table — list
	// steps over it (the Mongo add. 120 tolerance below);
	// get on the same malformed row stays corrupt-record.
	assert.deepEqual(await sql.list('default:'), [])
	await assert.rejects(sql.get('default:creds'), corrupt)

	const sqlBadValue = new SqlKeyValueStore(
		{
			async execute() {},
			async query() {
				return [{ k: 'default:creds', v: 42 }]
			}
		},
		'sqlite'
	)
	await assert.rejects(sqlBadValue.get('default:creds'), corrupt)

	const mongo = new MongoKeyValueStore({
		async findOne() {
			return { _id: 'k', value: 42 }
		},
		async updateOne() {},
		async deleteOne() {},
		find() {
			return {
				async toArray() {
					return [null]
				}
			}
		}
	})
	await assert.rejects(mongo.get('k'), corrupt)
	// HB-982 add. 120 (batch 3.0.24): foreign rows without a string _id
	// are skipped by Mongo list (shared-collection tolerance), so a
	// null row lists empty instead of wedging; get stays corrupt-record.
	assert.deepEqual(await mongo.list('default:'), [])

	const redis = new RedisKeyValueStore({
		async get() {
			return 42
		},
		async set() {},
		async del() {},
		async keys() {
			return [42]
		}
	})
	await assert.rejects(redis.get('k'), corrupt)
	await assert.rejects(redis.list('default:'), corrupt)

	// Adapter over a backend whose list/get answer non-strings.
	const badList = makeAuthStateFromStore({
		async get() {
			return undefined
		},
		async set() {},
		async delete() {},
		async list() {
			return [42]
		}
	})
	await assert.rejects(badList.signalStore.preKeyIds(), corrupt)
	await assert.rejects(badList.clearAll(), corrupt)

	const badGet = makeAuthStateFromStore({
		async get() {
			return 42
		},
		async set() {},
		async delete() {},
		async list() {
			return []
		}
	})
	await assert.rejects(badGet.signalStore.loadSession('111.1'), corrupt)

	// Control: a plain string session round-trips, and the
	// null-means-absent answers of the document/redis clients
	// still read as undefined.
	const ok = makeAuthStateFromStore(delayedBackend(() => 0))
	await ok.signalStore.saveSession('111.1', SESSION_TEXT)
	assert.equal(await ok.signalStore.loadSession('111.1'), SESSION_TEXT)
	const mongoAbsent = new MongoKeyValueStore({
		async findOne() {
			return null
		},
		async updateOne() {},
		async deleteOne() {},
		find() {
			return {
				async toArray() {
					return []
				}
			}
		}
	})
	assert.equal(await mongoAbsent.get('k'), undefined)
	const redisAbsent = new RedisKeyValueStore({
		async get() {
			return null
		},
		async set() {},
		async del() {},
		async keys() {
			return []
		}
	})
	assert.equal(await redisAbsent.get('k'), undefined)
})

test('HB-1015: oversized pre-key id suffixes are skipped, never surfaced as Infinity', async () => {
	const backend = {
		async get() {
			return undefined
		},
		async set() {},
		async delete() {},
		async list(prefix) {
			const keys = [`default:pre-key:${'9'.repeat(400)}`, 'default:pre-key:5', `default:signed-pre-key:${'9'.repeat(400)}`, 'default:signed-pre-key:7']
			return keys.filter((key) => key.startsWith(prefix))
		}
	}
	const auth = makeAuthStateFromStore(backend)
	assert.deepEqual(await auth.signalStore.preKeyIds(), [5])
	assert.deepEqual(await auth.signalStore.signedPreKeyIds(), [7])
})
