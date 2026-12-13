// fix320-g37.test.mjs — batch 3.0.20 group G37 (run-2741, focus 6
// auth-state/store) regressions: the single-file temp opened 'w'
// through a pre-planted symlink, call-site `then` pre-reads
// defeating the kernel thenable helpers' single read, the
// version file chain drop orphaning an in-flight sibling, the
// app-state MAC trailer wrapping at a 255-byte keyId, the patch
// spec snapshot draining a hostile index iterator and an
// uncapped actionInner, the SQL list enumeration counting
// foreign rows in a shared table, and the version file write
// without fsync. Fully offline against fake ports and temp dirs.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { createVersionStore } from '../dist/esm/services/version-store.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'
import { SingleFileKeyValueStore, SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

const execFileAsync = promisify(execFile)

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const tempDir = async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix320-g37-'))
	t.after(async () => {
		await fs.rm(dir, { recursive: true, force: true })
	})
	return dir
}

const deferred = () => {
	let resolve
	const promise = new Promise((r) => {
		resolve = r
	})
	return { promise, resolve }
}

// ---- HB-1036 addendum 1: single-file temp symlink ---------------------------

test('HB-1036 addendum 1: a pre-planted symlink at the predictable temp name is never written through', async (t) => {
	const dir = await tempDir(t)
	const authFile = path.join(dir, 'auth.json')
	const victim = path.join(dir, 'victim.txt')
	await fs.writeFile(victim, 'ORIGINAL', 'utf8')
	const store = new SingleFileKeyValueStore(authFile)
	t.after(() => store.dispose?.())
	await store.set('k1', 'v1')
	// White-box next temp name under the old counter scheme: the
	// name an attacker observing the directory listing predicts.
	// Pre-fix the next write opened it 'w', followed the symlink,
	// and overwrote the victim with the creds JSON.
	const planted = `${authFile}.tmp-${process.pid}-${store.instanceId}-2`
	await fs.symlink(victim, planted)
	await store.set('k2', 'v2')
	assert.equal(await fs.readFile(victim, 'utf8'), 'ORIGINAL', 'the victim file is untouched')
	assert.equal((await fs.lstat(authFile)).isSymbolicLink(), false, 'the auth file is a regular file, not the planted symlink')
	assert.equal((await fs.lstat(planted)).isSymbolicLink(), true, 'the planted symlink itself was never written through')
	assert.equal(await store.get('k2'), 'v2', 'the write still lands')
	assert.equal(await store.get('k1'), 'v1', 'earlier keys survive')
})

// ---- HB-676 addendum 88: call-site then pre-reads ---------------------------

// A thenable whose `then` getter answers a rejecting function
// exactly once, then a non-thenable: a call-site pre-read
// consumes the rejecting answer and the helper's own read sees
// a plain value, so the rejection vanishes.
const makeFlip = () => {
	let accesses = 0
	let thenCalls = 0
	const obj = {}
	Object.defineProperty(obj, 'then', {
		get() {
			accesses += 1
			if (accesses === 1) {
				return (onFulfilled, onRejected) => {
					thenCalls += 1
					onRejected(new Error('flip-reject'))
				}
			}

			return undefined
		}
	})
	return { obj, stats: () => ({ accesses, thenCalls }) }
}

test('HB-676 addendum 88: bus emit adopts a flipping thenable with a single then read', async () => {
	const flip = makeFlip()
	const errors = []
	const bus = new TypedBus((err) => errors.push(err instanceof Error ? err.message : String(err)))
	bus.on('x', () => flip.obj)
	bus.emit('x', {})
	await sleep(30)
	assert.deepEqual(errors, ['flip-reject'], 'the rejection reaches the error hook')
	assert.equal(flip.stats().thenCalls, 1, 'then() ran once')
	assert.equal(flip.stats().accesses, 1, 'then was read exactly once')
	bus.dispose()
})

test('HB-676 addendum 88: bus reportError adopts a flipping hook result with a single then read', async () => {
	const flip = makeFlip()
	const bus = new TypedBus(() => flip.obj)
	bus.on('x', () => {
		throw new Error('listener-boom')
	})
	bus.emit('x', {})
	await sleep(30)
	assert.equal(bus.listenerErrorCount, 1, 'the hook rejection counts like a synchronous throw')
	assert.equal(flip.stats().thenCalls, 1, 'then() ran once')
	assert.equal(flip.stats().accesses, 1, 'then was read exactly once')
	bus.dispose()
})

test('HB-676 addendum 88: memory-store eviction hook settles a flipping thenable with a single then read', async () => {
	const flip = makeFlip()
	let hookCalls = 0
	const store = new InMemorySignalStore({
		onEvict: () => {
			hookCalls += 1
			return flip.obj
		}
	})
	const peerKey = Buffer.alloc(33, 7)
	peerKey[0] = 0x05
	for (let i = 0; i < 10001; i += 1) {
		await store.savePeerIdentity(`peer-${i}`, peerKey)
	}

	await sleep(30)
	assert.ok(hookCalls >= 1, 'the eviction hook ran')
	assert.equal(flip.stats().thenCalls, 1, 'then() ran once')
	assert.equal(flip.stats().accesses, 1, 'then was read exactly once')
})

// ---- HB-1000 addendum 2: version chain drop ---------------------------------

test('HB-1000 addendum 2: dropping the file chain never orphans an in-flight sibling resolve', async (t) => {
	const dir = await tempDir(t)
	const file = path.join(dir, 'version.json')
	const fetchB = deferred()
	const fetchC = deferred()
	const storeA = createVersionStore({ file, fetchLatest: async () => [2, 3000, 100] })
	const storeB = createVersionStore({ file, fetchLatest: () => fetchB.promise })
	const resolveB = storeB.resolve()
	await storeA.resolve()
	await sleep(20)
	// Pre-fix A's settled tail dropped the map entry here while
	// B was still fetching, so C built a fresh chain and the
	// two commits raced unserialized.
	const storeC = createVersionStore({ file, fetchLatest: () => fetchC.promise })
	fetchB.resolve([2, 3000, 300])
	fetchC.resolve([2, 3000, 200])
	await Promise.all([resolveB, storeC.resolve()])
	assert.deepEqual(await storeA.remembered(), [2, 3000, 300], 'the older fetch answer landing last does not regress the remembered version')
})

test('HB-1000 addendum 2: an idle instance constructed before the drop still joins the live chain', async (t) => {
	const dir = await tempDir(t)
	const file = path.join(dir, 'version.json')
	const fetchIdle = deferred()
	const fetchD = deferred()
	const storeA = createVersionStore({ file, fetchLatest: async () => [2, 3000, 100] })
	const storeIdle = createVersionStore({ file, fetchLatest: () => fetchIdle.promise })
	await storeA.resolve()
	await sleep(20)
	const storeD = createVersionStore({ file, fetchLatest: () => fetchD.promise })
	const resolveIdle = storeIdle.resolve()
	const resolveD = storeD.resolve()
	fetchIdle.resolve([2, 3000, 300])
	fetchD.resolve([2, 3000, 200])
	await Promise.all([resolveIdle, resolveD])
	assert.deepEqual(await storeA.remembered(), [2, 3000, 300], 'construction-time chain capture does not split the commit order')
})

// ---- HB-593 addendum 5: app-state keyId trailer ------------------------------

const readVarint = (buf, off) => {
	let value = 0
	let shift = 0
	let pos = off
	for (;;) {
		const byte = buf[pos]
		pos += 1
		value += (byte & 0x7f) * 2 ** shift
		if ((byte & 0x80) === 0) {
			break
		}

		shift += 7
	}

	return [value, pos]
}

const fieldsOf = (buf) => {
	const out = new Map()
	let pos = 0
	while (pos < buf.length) {
		const [tag, p1] = readVarint(buf, pos)
		pos = p1
		const field = Math.floor(tag / 8)
		const wire = tag % 8
		if (wire === 0) {
			const [v, p2] = readVarint(buf, pos)
			pos = p2
			out.set(field, v)
		} else if (wire === 2) {
			const [len, p2] = readVarint(buf, pos)
			pos = p2
			out.set(field, buf.subarray(pos, pos + len))
			pos += len
		} else {
			throw new Error(`wire ${wire}`)
		}
	}

	return out
}

const makePatcher = (keyId) =>
	new AppStatePatcher(
		{ query: async () => ({ tag: 'iq', attrs: {}, content: [] }) },
		{
			keys: () => ({
				keyId,
				indexKey: Buffer.alloc(32, 11),
				valueEncryptionKey: Buffer.alloc(32, 12),
				valueMacKey: Buffer.alloc(32, 13),
				snapshotMacKey: Buffer.alloc(32, 14),
				patchMacKey: Buffer.alloc(32, 15)
			})
		}
	)

const specBase = {
	collection: 'regular_low',
	index: ['archive', '628123@s.whatsapp.net'],
	apiVersion: 2,
	operation: 'SET',
	actionField: 17,
	actionInner: Buffer.from([0x08, 0x01]),
	timestampMs: 1700000000000
}

const macMatchesSpec = (patcher, keyId) => {
	const node = patcher.buildPatchNode(specBase)
	const patchBytes = node.content[0].content[0].content[0].content
	const patch = fieldsOf(Buffer.from(patchBytes))
	const mutation = fieldsOf(patch.get(2))
	const record = fieldsOf(mutation.get(2))
	const value = fieldsOf(record.get(2))
	const encAndMac = value.get(1)
	const encValue = encAndMac.subarray(0, encAndMac.length - 32)
	const valueMac = encAndMac.subarray(encAndMac.length - 32)
	const keyData = Buffer.concat([Buffer.from([0x01]), keyId])
	const trailer = Buffer.alloc(8)
	trailer.writeBigUInt64BE(BigInt(keyData.length))
	const expected = createHmac('sha512', Buffer.alloc(32, 13))
		.update(Buffer.concat([keyData, encValue, trailer]))
		.digest()
		.subarray(0, 32)
	return Buffer.from(expected).equals(Buffer.from(valueMac))
}

test('HB-593 addendum 5: the value MAC trailer carries the full keyData length past 255 bytes', () => {
	const longKeyId = Buffer.alloc(300, 7)
	assert.equal(macMatchesSpec(makePatcher(longKeyId), longKeyId), true, 'a 300-byte keyId MACs with the full 8-byte BE trailer')
	const shortKeyId = Buffer.from([1, 2, 3, 4])
	assert.equal(macMatchesSpec(makePatcher(shortKeyId), shortKeyId), true, 'a short keyId still MACs identically')
})

test('HB-593 addendum 5: a keyId past the written cap is refused at the key gate', () => {
	const hugeKeyId = Buffer.alloc(1025, 7)
	assert.throws(() => makePatcher(hugeKeyId).buildPatchNode(specBase), hasCode('service/requires-app-state-keys'))
	const atCapKeyId = Buffer.alloc(1024, 7)
	assert.equal(macMatchesSpec(makePatcher(atCapKeyId), atCapKeyId), true, 'a keyId at the cap still patches')
})

// ---- HB-982 addendum 90: spec snapshot caps ----------------------------------

test('HB-982 addendum 90: the index snapshot pulls at most cap+1 elements from a hostile iterator', () => {
	let pulls = 0
	const hostileIndex = new Proxy(['seed'], {
		get(target, prop, receiver) {
			if (prop === Symbol.iterator) {
				return function* () {
					for (let i = 0; i < 100000; i += 1) {
						pulls += 1
						yield 'x'
					}
				}
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	assert.throws(() => makePatcher(Buffer.from([1, 2, 3, 4])).buildPatchNode({ ...specBase, index: hostileIndex }), hasCode('service/invalid-request'))
	assert.ok(pulls <= 17, `the snapshot stopped at the cap instead of draining the iterator (pulled ${pulls})`)
})

test('HB-982 addendum 90: actionInner past the written cap is refused at the computePatch boundary', () => {
	const patcher = makePatcher(Buffer.from([1, 2, 3, 4]))
	assert.throws(
		() => patcher.buildPatchNode({ ...specBase, actionInner: Buffer.alloc(3 * 1024 * 1024, 1) }),
		hasCode('service/invalid-request'),
		'a 3 MiB actionInner no longer builds a multi-megabyte patch'
	)
	assert.throws(() => patcher.buildPatchNode({ ...specBase, actionInner: Buffer.alloc(65537, 1) }), hasCode('service/invalid-request'), 'one byte past the cap refuses')
	const atCap = patcher.buildPatchNode({ ...specBase, actionInner: Buffer.alloc(65536, 1) })
	assert.ok(atCap, 'an actionInner at the cap still builds')
})

// ---- HB-982 addendum 91: SQL list foreign rows --------------------------------

const sqlClient = (listRows) => {
	const captured = []
	return {
		captured,
		execute: async () => {},
		query: async (sql, params) => {
			captured.push({ sql, params })
			if (sql.includes('v AS v')) {
				return []
			}

			return listRows
		}
	}
}

test('HB-982 addendum 91: foreign rows in a shared table do not wedge the SQL list', async () => {
	const rows = []
	for (let i = 0; i < 50001; i += 1) {
		rows.push({ k: `foreign:${i}` })
	}

	rows.push({ k: 'default:creds' })
	const client = sqlClient(rows)
	const store = new SqlKeyValueStore(client, 'sqlite')
	assert.deepEqual(await store.list('default:'), ['default:creds'], 'the one own key lists despite 50,001 foreign rows')
	const listQuery = client.captured.find((entry) => entry.sql.includes('SELECT k AS k'))
	assert.ok(listQuery.sql.includes('WHERE k LIKE'), 'the prefix filter runs in the query')
	assert.ok(listQuery.sql.includes('ESCAPE'), 'the LIKE pattern carries an explicit escape')
	assert.deepEqual(listQuery.params, ['default:%'], 'the pattern is the escaped prefix plus the wildcard')
})

test('HB-982 addendum 91: LIKE wildcards in the prefix are escaped in the query pattern', async () => {
	const client = sqlClient([{ k: 'a_%:creds' }])
	const store = new SqlKeyValueStore(client, 'postgres')
	assert.deepEqual(await store.list('a_%:'), ['a_%:creds'])
	const listQuery = client.captured.find((entry) => entry.sql.includes('SELECT k AS k'))
	assert.deepEqual(listQuery.params, ['a\\_\\%:%'], 'underscore and percent in the prefix match literally')
	assert.ok(listQuery.sql.includes('$1'), 'the postgres placeholder binds the pattern')
})

test('HB-982 addendum 91: the enumeration cap still binds rows carrying the prefix', async () => {
	const rows = []
	for (let i = 0; i < 50001; i += 1) {
		rows.push({ k: `default:key-${i}` })
	}

	const store = new SqlKeyValueStore(sqlClient(rows), 'sqlite')
	await assert.rejects(() => store.list('default:'), hasCode('auth-state/corrupt-record'), '50,001 own keys still refuse')
})

// ---- HB-365 addendum (version-store facet): fsync ------------------------------

test(
	'HB-365 addendum (version-store facet): a version file write fsyncs the temp file and the directory',
	{ skip: process.platform !== 'linux' && 'strace-based durability check is linux-only' },
	async (t) => {
		try {
			await execFileAsync('strace', ['-V'])
		} catch {
			t.skip('strace is not available in this environment')
			return
		}

		const dir = await tempDir(t)
		const file = path.join(dir, 'version.json')
		const trace = path.join(dir, 'trace.log')
		const child = path.join(dir, 'child.mjs')
		await fs.writeFile(
			child,
			`import { createVersionStore } from ${JSON.stringify(new URL('../dist/esm/services/version-store.js', import.meta.url).href)}\n` +
				`const store = createVersionStore({ file: process.argv[2], fetchLatest: async () => [2, 3000, 100] })\n` +
				`await store.resolve()\n`,
			'utf8'
		)
		// One resolve() in a traced child: pre-fix the trace
		// contains ZERO fsync/fdatasync calls; the fix syncs
		// the temp file before the rename and the directory
		// after it.
		await execFileAsync('strace', ['-f', '-e', 'trace=fsync,fdatasync', '-o', trace, process.execPath, child, file], { timeout: 30000 })
		const log = await fs.readFile(trace, 'utf8')
		const syncs = log.match(/^(?:\d+\s+)?(?:fsync|fdatasync)\(/gm) ?? []
		assert.ok(syncs.length >= 2, `expected at least 2 fsync/fdatasync calls (temp file + directory), traced ${syncs.length}`)
		const onDisk = JSON.parse(await fs.readFile(file, 'utf8'))
		assert.deepEqual(onDisk.version, [2, 3000, 100], 'the synced write still lands as a valid version file')
	}
)
