// fix320-g47.test.mjs — batch 3.0.20 group G47 (run-2751, focus 2
// socket connection/pairing) regressions, items 651-655: the
// performEnd quiescence bound losing to the serialized creds-save
// chain (HB-944 addendum 2), a version pin inside a multi-line
// block comment or a string literal slipping the comment screen
// (HB-609 addendum 62), a never-settling injected ReconnectManager
// sleep parking the loop past dispose (HB-798 addendum 2), a
// never-settling VersionStore storage write parking the commit
// chain forever (HB-1000 addendum 3), and throwing getters at the
// creds boundary escaping raw (HB-1004 addendum 174). Fully
// offline: the fake-server rig and scripted ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { fetchLatestBaileysVersion } from '../dist/esm/client/wa-version.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { createVersionStore } from '../dist/esm/services/version-store.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const waitFor = async (pred, timeoutMs = 8000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (pred()) {
			return true
		}

		await sleep(5)
	}

	return pred()
}
const settledWithin = async (promise, ms) => {
	let settled = false
	void Promise.resolve(promise).then(
		() => {
			settled = true
		},
		() => {
			settled = true
		}
	)
	const deadline = Date.now() + ms
	while (!settled && Date.now() < deadline) {
		await sleep(5)
	}

	return settled
}

let unhandledCount = 0
process.on('unhandledRejection', () => {
	unhandledCount += 1
})

// ---- HB-944 add. 2: quiescence bound vs serialized save chain -----------------

const registeredCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const runQuiescenceCase = async (marks) => {
	const replyIq = (node, content = []) => ({
		tag: 'iq',
		attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
		content
	})
	const script = (node) => {
		if (node.tag !== 'iq' || !node.attrs?.id) {
			return undefined
		}

		const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
		if (child === 'digest') {
			return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
		}

		if (child === 'count') {
			return replyIq(node, [{ tag: 'count', attrs: { value: '50' } }])
		}

		if (child === 'props') {
			return replyIq(node, [{ tag: 'props', attrs: { hash: 'hash-1' } }])
		}

		return replyIq(node)
	}
	const rig = await startFakeServer({ script })
	let stored
	let landed = 0
	let endReturned = false
	let landedAfterEnd = 0
	const store = {
		load: async () => stored,
		save: async (creds) => {
			// 300 ms per save against a 350 ms budget: one save fits
			// the budget, the serialized chain of three does not.
			await sleep(300)
			stored = creds
			landed += 1
			if (endReturned) {
				landedAfterEnd += 1
			}
		},
		clear: async () => {
			stored = undefined
		},
		peek: () => stored,
		writeSuccessor: () => {
			stored = { successorMarker: 'successor-2751' }
		}
	}
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: store,
		initialCreds: registeredCreds(),
		credsLoadTimeoutMs: 350,
		keepAliveIntervalMs: 60000,
		reconnect: { enabled: false },
		payloadOptions: { appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 } }
	})
	try {
		await client.connect()
		// HB-1035 add. 22: housekeeping (and its save) launches
		// behind the server success stanza.
		await waitFor(() => rig.clientPayloads.length >= 1)
		rig.sendNode({ tag: 'success', attrs: { t: '1700000000' }, content: [] })
		// Let the initial housekeeping save land so the chain is clean.
		assert.equal(await waitFor(() => landed >= 1), true)
		await sleep(100)
		const landedBefore = landed
		const cleanCount = () => rig.receivedNodes.filter((n) => n.tag === 'iq' && n.content?.[0]?.tag === 'clean').length
		const cleansBefore = cleanCount()
		// HB-1035 add. 14: marks in one stanza coalesce onto
		// the newest, and a first-ever mark only persists (no
		// previous sync to vouch for). Space the marks so each
		// draws its own clean + persist save: mark 1 persists,
		// mark 2 cleans with mark 1 and persists, mark 3
		// queues behind mark 2's save — the serialized chain
		// end() must wait out.
		const sendMark = (ts) =>
			rig.connections.at(-1).sendNode({
				tag: 'ib',
				attrs: {},
				content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: String(ts) } }]
			})
		sendMark(marks[0])
		assert.equal(await waitFor(() => landed - landedBefore >= 1), true, 'first mark persists')
		if (marks.length > 1) {
			sendMark(marks[1])
			assert.equal(await waitFor(() => cleanCount() >= cleansBefore + 1), true, 'second mark cleans with the first')
		}

		if (marks.length > 2) {
			sendMark(marks[2])
		}

		await sleep(60)
		await client.end()
		endReturned = true
		const landedAtEnd = landed - landedBefore
		store.writeSuccessor()
		await sleep(700)
		return {
			landedAtEnd,
			landedAfterEnd,
			successorSurvives: store.peek()?.successorMarker === 'successor-2751'
		}
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
}

test('HB-944 add. 2: end() waits out the serialized save chain — no save lands over the successor', async () => {
	const result = await runQuiescenceCase([1001, 1002, 1003])
	// Two persist saves (marks 2 and 3) chain behind the
	// first mark's save: 2 x 300 ms against the 350 ms
	// budget — end() returns only after both land.
	assert.equal(result.landedAtEnd, 2)
	assert.equal(result.landedAfterEnd, 0)
	assert.equal(result.successorSurvives, true)
})

test('HB-944 add. 2 control: a single in-flight save still lands before end() returns', async () => {
	const result = await runQuiescenceCase([2001])
	assert.equal(result.landedAtEnd, 1)
	assert.equal(result.landedAfterEnd, 0)
	assert.equal(result.successorSurvives, true)
})

// ---- HB-609 add. 62: pin in block comment / string literal --------------------

const fetchWith = (body) => async () => ({ ok: true, status: 200, text: async () => body })
// HB-1012 add. 7 (batch 3.0.23): candidates below the baked
// floor [2,3000,1056665813] are gated out, so the real pin
// fixture sits above the floor.
const REAL_PIN = 'const version = [2, 3000, 1059000000]'
const FAKE_PIN = 'const version = [2, 3000, 4000000000]'

test('HB-609 add. 62: a pin in a multi-line block comment without a star lead never wins', async () => {
	const result = await fetchLatestBaileysVersion({ fetchImpl: fetchWith(`/*\n${FAKE_PIN}\n*/\n${REAL_PIN}\n`) })
	assert.deepEqual(result.version, [2, 3000, 1059000000])
	assert.equal(result.isLatest, true)
})

test('HB-609 add. 62: a pin inside a string literal never wins', async () => {
	for (const body of [
		`const example = "${FAKE_PIN}"\n${REAL_PIN}\n`,
		`const example = '${FAKE_PIN}'\n${REAL_PIN}\n`,
		'const example = `' + FAKE_PIN + '`\n' + REAL_PIN + '\n',
		`const example = "a\\" ${FAKE_PIN}"\n${REAL_PIN}\n`
	]) {
		const result = await fetchLatestBaileysVersion({ fetchImpl: fetchWith(body) })
		assert.deepEqual(result.version, [2, 3000, 1059000000])
		assert.equal(result.isLatest, true)
	}
})

test('HB-609 add. 62: a real pin after a block comment closes on the same line still counts', async () => {
	const result = await fetchLatestBaileysVersion({ fetchImpl: fetchWith(`/* note */ ${REAL_PIN}\n`) })
	assert.deepEqual(result.version, [2, 3000, 1059000000])
	assert.equal(result.isLatest, true)
})

test('HB-609 add. 62 controls: line comment, same-line block, and star-lead pins stay screened; a comment opener inside a string opens nothing', async () => {
	for (const body of [
		`// ${FAKE_PIN}\n${REAL_PIN}\n`,
		`/* ${FAKE_PIN} */\n${REAL_PIN}\n`,
		`/*\n * ${FAKE_PIN}\n */\n${REAL_PIN}\n`,
		`const opener = "/*"\n${REAL_PIN}\n`
	]) {
		const result = await fetchLatestBaileysVersion({ fetchImpl: fetchWith(body) })
		assert.deepEqual(result.version, [2, 3000, 1059000000])
		assert.equal(result.isLatest, true)
	}
})

test('HB-609 add. 62: a pin inside an unterminated block comment falls back to the bundled floor', async () => {
	const result = await fetchLatestBaileysVersion({ fetchImpl: fetchWith(`/*\n${FAKE_PIN}\n`) })
	assert.equal(result.isLatest, false)
})

// ---- HB-798 add. 2: never-settling injected sleep ------------------------------

const failingSocket = () => ({
	events: { on: () => () => {} },
	connect: async () => {
		throw new Error('connect refused (rig)')
	},
	end: async () => {}
})

test('HB-798 add. 2: dispose() wakes a loop parked in a never-settling sleep and start() settles', async () => {
	let attempts = 0
	const manager = createReconnectManager({
		connect: () => {
			attempts += 1
			return failingSocket()
		},
		sleep: () => new Promise(() => {}),
		antiBan: false
	})
	const started = manager.start()
	assert.equal(await waitFor(() => attempts >= 1), true)
	await sleep(80)
	await manager.dispose()
	assert.equal(await settledWithin(started, 400), true)
	assert.equal(manager.running, false)
})

test('HB-798 add. 2: a never-settling sleep hits its bound and the loop gives up observably', async () => {
	const giveUps = []
	let attempts = 0
	const manager = createReconnectManager({
		connect: () => {
			attempts += 1
			return failingSocket()
		},
		sleep: () => new Promise(() => {}),
		sleepTimeoutMs: 60,
		onGiveUp: (code) => giveUps.push(code),
		antiBan: false
	})
	const started = manager.start()
	assert.equal(await settledWithin(started, 3000), true)
	assert.equal(attempts, 1)
	assert.equal(giveUps.length, 1)
	assert.equal(manager.running, false)
	await manager.dispose()
})

test('HB-798 add. 2 control: a healthy injected sleep still drives the backoff budget', async () => {
	const giveUps = []
	let attempts = 0
	const manager = createReconnectManager({
		connect: () => {
			attempts += 1
			return failingSocket()
		},
		sleep: async () => {
			await sleep(5)
		},
		maxAttempts: 3,
		onGiveUp: (code) => giveUps.push(code),
		antiBan: false
	})
	await manager.start()
	assert.equal(attempts, 3)
	assert.equal(giveUps.length, 1)
	assert.equal(manager.running, false)
	await manager.dispose()
})

test('HB-798 add. 2: an invalid sleepTimeoutMs is refused at construction', () => {
	assert.throws(
		() =>
			createReconnectManager({
				connect: () => failingSocket(),
				sleepTimeoutMs: -5
			}),
		hasCode('runtime/reconnect-invalid-options')
	)
})

// ---- HB-1000 add. 3: VersionStore port bounds ----------------------------------

test('HB-1000 add. 3: a stuck storage write times out and the next resolve commits normally', async () => {
	let writes = 0
	let storedText
	const storage = {
		read: async () => storedText,
		// Batch 3.0.25 amendment (HB-1000 add. 9): the
		// returned version now joins the in-process floor as
		// pending, and the next resolve persists it through
		// the chained floor repair, which re-reads storage
		// to confirm the landing — so the fake persists like
		// real storage instead of answering "nothing stored"
		// forever (which kept the floor pending and retried
		// a repair on every remembered()).
		write: async (text) => {
			writes += 1
			if (writes === 1) {
				return new Promise(() => {})
			}

			storedText = text
		}
	}
	const store = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 1050000001], portTimeoutMs: 60 })
	const first = store.resolve()
	assert.equal(await settledWithin(first, 2000), true)
	assert.deepEqual(await first, [2, 3000, 1050000001])
	const second = store.resolve()
	assert.equal(await settledWithin(second, 2000), true)
	assert.deepEqual(await second, [2, 3000, 1050000001])
	assert.equal(writes, 2)
})

test('HB-1000 add. 3: a stuck storage read times out as nothing stored and resolve proceeds', async () => {
	let reads = 0
	let writes = 0
	const storage = {
		read: async () => {
			reads += 1
			if (reads === 1) {
				return new Promise(() => {})
			}

			return undefined
		},
		write: async () => {
			writes += 1
		}
	}
	const store = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 1050000002], portTimeoutMs: 60 })
	const resolved = store.resolve()
	assert.equal(await settledWithin(resolved, 2000), true)
	assert.deepEqual(await resolved, [2, 3000, 1050000002])
	assert.equal(writes, 1)
})

test('HB-1000 add. 3: a stuck fetchLatest times out onto the remembered floor', async () => {
	const storage = {
		read: async () => JSON.stringify({ version: [2, 3000, 1050000003] }),
		write: async () => {}
	}
	const store = createVersionStore({ storage, fetchLatest: () => new Promise(() => {}), portTimeoutMs: 60 })
	const resolved = store.resolve()
	assert.equal(await settledWithin(resolved, 2000), true)
	assert.deepEqual(await resolved, [2, 3000, 1050000003])
})

test('HB-1000 add. 3 controls: healthy ports persist and a rejecting write stays best-effort', async () => {
	let storedText
	const healthy = createVersionStore({
		storage: {
			read: async () => storedText,
			write: async (text) => {
				storedText = text
			}
		},
		fetchLatest: async () => [2, 3000, 1050000004],
		portTimeoutMs: 60
	})
	assert.deepEqual(await healthy.resolve(), [2, 3000, 1050000004])
	assert.deepEqual(await healthy.remembered(), [2, 3000, 1050000004])

	const rejecting = createVersionStore({
		storage: {
			read: async () => undefined,
			write: async () => {
				throw new Error('write refused (rig)')
			}
		},
		fetchLatest: async () => [2, 3000, 1050000005],
		portTimeoutMs: 60
	})
	assert.deepEqual(await rejecting.resolve(), [2, 3000, 1050000005])
})

test('HB-1000 add. 3: an invalid portTimeoutMs is refused at construction', () => {
	assert.throws(
		() =>
			createVersionStore({
				storage: { read: async () => undefined, write: async () => {} },
				portTimeoutMs: 0
			}),
		hasCode('runtime/version-invalid-options')
	)
})

// ---- HB-1004 add. 174: throwing getters at the creds boundary ------------------

const goodRawPair = () => {
	const pair = generateX25519KeyPair()
	return { public: pair.publicKey, private: pair.privateKey }
}

const goodStoredPair = () => {
	const pair = generateX25519KeyPair()
	return { publicKey: pair.publicKey, privateKey: pair.privateKey }
}

test('HB-1004 add. 174: a throwing identityKey getter on initialCreds is a structured config refusal', () => {
	const raw = { noiseKey: goodRawPair(), registrationId: 4242 }
	Object.defineProperty(raw, 'identityKey', {
		get() {
			throw new Error('hostile identityKey getter')
		}
	})
	assert.throws(() => createClient({ url: 'ws://127.0.0.1:9', initialCreds: raw }), hasCode('config/bad-client-options'))
})

test('HB-1004 add. 174: a throwing pair-material getter on initialCreds is a structured config refusal', () => {
	const pair = { private: new Uint8Array(32) }
	Object.defineProperty(pair, 'public', {
		get() {
			throw new Error('hostile public getter')
		}
	})
	assert.throws(
		() => createClient({ url: 'ws://127.0.0.1:9', initialCreds: { identityKey: pair, noiseKey: goodRawPair(), registrationId: 4242 } }),
		hasCode('config/bad-client-options')
	)
})

test('HB-1004 add. 174: a throwing identityKey getter on store output is a structured bad-credentials refusal', async () => {
	const stored = { noiseKey: goodStoredPair(), registrationId: 4242 }
	Object.defineProperty(stored, 'identityKey', {
		get() {
			throw new Error('hostile stored identityKey getter')
		}
	})
	const store = { load: async () => stored, save: async () => {}, clear: async () => {} }
	const client = createClient({ url: 'ws://127.0.0.1:9', credsStore: store, reconnect: { enabled: false } })
	await assert.rejects(() => client.connect(), hasCode('session/bad-credentials'))
	await client.end()
})

test('HB-1004 add. 174: throwing pair and provisional-marker getters on store output are structured refusals', async () => {
	const pair = { privateKey: new Uint8Array(32) }
	Object.defineProperty(pair, 'publicKey', {
		get() {
			throw new Error('hostile stored publicKey getter')
		}
	})
	const pairStore = {
		load: async () => ({ identityKey: pair, noiseKey: goodStoredPair(), registrationId: 4242 }),
		save: async () => {},
		clear: async () => {}
	}
	const pairClient = createClient({ url: 'ws://127.0.0.1:9', credsStore: pairStore, reconnect: { enabled: false } })
	await assert.rejects(() => pairClient.connect(), hasCode('session/bad-credentials'))
	await pairClient.end()

	const marked = { identityKey: goodStoredPair(), noiseKey: goodStoredPair(), registrationId: 4242, me: { id: '6212345@s.whatsapp.net' } }
	Object.defineProperty(marked, 'pairingCode', {
		get() {
			throw new Error('hostile pairingCode getter')
		}
	})
	const markedStore = { load: async () => marked, save: async () => {}, clear: async () => {} }
	const markedClient = createClient({ url: 'ws://127.0.0.1:9', credsStore: markedStore, reconnect: { enabled: false } })
	await assert.rejects(() => markedClient.connect(), hasCode('session/bad-credentials'))
	await markedClient.end()
})

test('HB-1004 add. 174 controls: ordinary corrupt creds keep their structured verdicts', async () => {
	const client = createClient({
		url: 'ws://127.0.0.1:9',
		initialCreds: { identityKey: goodRawPair(), noiseKey: goodRawPair(), registrationId: 99999 },
		reconnect: { enabled: false }
	})
	await assert.rejects(() => client.connect(), hasCode('session/bad-credentials'))
	await client.end()

	const store = { load: async () => ({ registrationId: 4242 }), save: async () => {}, clear: async () => {} }
	const storeClient = createClient({ url: 'ws://127.0.0.1:9', credsStore: store, reconnect: { enabled: false } })
	await assert.rejects(() => storeClient.connect(), hasCode('session/bad-credentials'))
	await storeClient.end()
})

test('G47: no unhandled rejections leaked from the bounded ports', async () => {
	await sleep(50)
	assert.equal(unhandledCount, 0)
})
