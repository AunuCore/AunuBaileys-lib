// Fix-post regression tests for the media/appstate/business/calls batch:
// HB-592, HB-522 addendum, HB-593, HB-594, HB-520 facets (appstate error
// child, calls missing response), HB-595, HB-596. Fully offline — stub
// SessionPorts and stub fetches only; every failing-path test asserts a
// structured KernelError, never a raw TypeError and never a fabricated
// success.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { AppStatePatcher, boolAction } from '../dist/esm/services/appstate.js'
import { BusinessService } from '../dist/esm/services/business.js'
import { CallsService } from '../dist/esm/services/calls.js'
import { MediaService } from '../dist/esm/services/media.js'
import { MexTransportService } from '../dist/esm/services/mex-transport.js'
import { KernelError } from '../dist/esm/kernel/errors.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const text = (tag, value) => node(tag, {}, new TextEncoder().encode(value))
const iqResult = (content) => node('iq', { type: 'result' }, content)

const isKernelWith = (code) => (err) => {
	assert.ok(err instanceof KernelError, `expected a KernelError, got ${err?.constructor?.name}: ${err?.message}`)
	assert.equal(err.code, code)
	return true
}

// ---- HB-592: uploadMedia media-type lookup must not see prototype members --

const mediaConnResult = (hostnames) =>
	iqResult([node('media_conn', { auth: 'auth-token', ttl: '3600' }, hostnames.map((hostname) => node('host', { hostname })))])

const makeMediaRig = () => {
	const fetched = []
	const port = {
		queries: [],
		async query(n) {
			this.queries.push(n)
			return mediaConnResult(['media.example.test'])
		},
		onNode: () => () => {},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const fetchFn = async (url) => {
		fetched.push(url)
		// HB-638: the upload path reads the body bounded and
		// JSON.parses it, so the fake must carry the JSON bytes
		// through arrayBuffer like a real Response.
		const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/mms/image/abc' }))
		return {
			ok: true,
			status: 200,
			json: async () => JSON.parse(new TextDecoder().decode(body)),
			arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
			body: null
		}
	}
	return { media: new MediaService(port, undefined, { fetch: fetchFn }), fetched }
}

test('HB-592: prototype-inherited names are not media types for uploadMedia', async () => {
	for (const mediaType of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
		const { media, fetched } = makeMediaRig()
		await assert.rejects(
			() => media.uploadMedia(new TextEncoder().encode('hello media world'), { mediaType }),
			isKernelWith('service/unsupported'),
			`mediaType ${mediaType} must be rejected as unsupported`
		)
		assert.equal(fetched.length, 0, `no fetch may leave for mediaType ${mediaType}`)
	}
})

test('HB-592: controls — a pathless real type stays unsupported and a real type uploads', async () => {
	const pathless = makeMediaRig()
	await assert.rejects(
		() => pathless.media.uploadMedia(new TextEncoder().encode('hello media world'), { mediaType: 'product' }),
		isKernelWith('service/unsupported')
	)
	assert.equal(pathless.fetched.length, 0)

	const real = makeMediaRig()
	const uploaded = await real.media.uploadMedia(new TextEncoder().encode('hello media world'), { mediaType: 'image' })
	assert.equal(uploaded.directPath, '/mms/image/abc')
	assert.equal(real.fetched.length, 1)
})

// ---- HB-522 addendum: mediaHost must be parsed, not suffix-matched raw -----

test('HB-522 addendum: mediaHost values carrying URL metacharacters are rejected before any fetch', async () => {
	for (const mediaHost of [
		'evil.example.test#@mmg.whatsapp.net',
		'evil.example.test?@mmg.whatsapp.net',
		'evil.example.test/@mmg.whatsapp.net',
		'evil.example.test\\@mmg.whatsapp.net',
		'user@mmg.whatsapp.net',
		'mmg.whatsapp.net:8443',
		'not a host'
	]) {
		const { media, fetched } = makeMediaRig()
		await assert.rejects(
			() =>
				media.downloadMedia({
					directPath: '/mms/image/abc',
					mediaKey: new Uint8Array(32),
					mediaType: 'image',
					mediaHost
				}),
			isKernelWith('service/invalid-request'),
			`mediaHost ${mediaHost} must be rejected`
		)
		assert.equal(fetched.length, 0, `no fetch may leave for mediaHost ${mediaHost}`)
	}
})

test('HB-522 addendum: controls — an allowlisted mediaHost is used and a plain foreign one falls back to the default host', async () => {
	const fetched = []
	const fetchFn = async (url) => {
		fetched.push(url)
		return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(4), body: null }
	}
	const port = {
		async query() {
			return mediaConnResult(['media.example.test'])
		},
		onNode: () => () => {},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const media = new MediaService(port, undefined, { fetch: fetchFn })
	// The stub body is too short to decrypt; the assertion is on the URL
	// that was fetched, which is the allowlist decision under test.
	await assert.rejects(() =>
		media.downloadMedia({ directPath: '/mms/image/abc', mediaKey: new Uint8Array(32), mediaType: 'image', mediaHost: 'mmg.whatsapp.net' })
	)
	assert.equal(fetched.at(-1), 'https://mmg.whatsapp.net/mms/image/abc')

	await assert.rejects(() =>
		media.downloadMedia({ directPath: '/mms/image/abc', mediaKey: new Uint8Array(32), mediaType: 'image', mediaHost: 'evil.example.test' })
	)
	assert.equal(fetched.at(-1), 'https://mmg.whatsapp.net/mms/image/abc')
})

// ---- appstate shared fixtures ----------------------------------------------

const seed = (label) => new Uint8Array(createHash('sha256').update(label).digest())
const appKeys = {
	keyId: seed('key-id'),
	indexKey: seed('index'),
	valueEncryptionKey: seed('enc'),
	valueMacKey: seed('vmac'),
	snapshotMacKey: seed('smac'),
	patchMacKey: seed('pmac')
}
const patchSpec = {
	collection: 'regular_low',
	index: ['628222@s.whatsapp.net'],
	apiVersion: 3,
	operation: 'SET',
	actionField: 56,
	actionInner: boolAction(true)
}
const okPort = { query: async () => iqResult([]) }
const validSnapshot = () => ({ version: 1, hash: new Uint8Array(128), indexValueMap: new Map() })

// ---- HB-593: the collection budget and adopted-state validation ------------

test('HB-593: resyncCollection enforces the same collection budget as the build path', () => {
	const patcher = new AppStatePatcher(okPort, { keys: () => appKeys })
	for (let i = 0; i < 16; i++) {
		patcher.resyncCollection(`coll-${i}`, validSnapshot())
	}

	assert.throws(() => patcher.resyncCollection('coll-16', validSnapshot()), isKernelWith('service/invalid-request'))
	assert.equal(patcher.collectionState('coll-16'), undefined)
	// Replacing a collection that is already tracked stays allowed at the cap.
	patcher.resyncCollection('coll-0', { version: 9, hash: new Uint8Array(128), indexValueMap: new Map() })
	assert.equal(patcher.collectionState('coll-0')?.version, 9)
})

test('HB-593: a corrupt provider state is rejected, not silently normalised, when adopted', () => {
	const corruptHash = {
		keys: () => appKeys,
		state: () => ({ version: 5, hash: new Uint8Array(10).fill(0xff), indexValueMap: new Map() })
	}
	assert.throws(
		() => new AppStatePatcher(okPort, corruptHash).buildPatchNode(patchSpec),
		isKernelWith('service/invalid-request')
	)

	const nanVersion = {
		keys: () => appKeys,
		state: () => ({ version: Number.NaN, hash: new Uint8Array(128), indexValueMap: new Map() })
	}
	assert.throws(
		() => new AppStatePatcher(okPort, nanVersion).buildPatchNode(patchSpec),
		isKernelWith('service/invalid-request')
	)

	const notAMap = {
		keys: () => appKeys,
		state: () => ({ version: 5, hash: new Uint8Array(128), indexValueMap: {} })
	}
	assert.throws(
		() => new AppStatePatcher(okPort, notAMap).buildPatchNode(patchSpec),
		isKernelWith('service/invalid-request')
	)
})

test('HB-593: control — a well-formed provider state is adopted verbatim', async () => {
	const provider = {
		keys: () => appKeys,
		state: () => ({ version: 5, hash: new Uint8Array(128).fill(0xab), indexValueMap: new Map() })
	}
	const patcher = new AppStatePatcher(okPort, provider)
	// HB-593 addendum 4: a preview (buildPatchNode) no longer
	// consumes the collection slot; adoption happens on apply.
	await patcher.applyPatch(patchSpec)
	const adopted = patcher.collectionState('regular_low')
	// The provider base (version 5) was adopted and the
	// applied patch advanced it by one.
	assert.equal(adopted?.version, 6)
	assert.equal(adopted?.hash.length, 128)
})

// ---- HB-594: an unknown operation is a structured error ---------------------

test('HB-594: an invalid patch operation throws a KernelError, never a raw TypeError', () => {
	const patcher = new AppStatePatcher(okPort, { keys: () => appKeys })
	assert.throws(() => patcher.buildPatchNode({ ...patchSpec, operation: 'DELETE' }), isKernelWith('service/invalid-request'))
	// Controls: the recorded operations still build.
	assert.ok(patcher.buildPatchNode({ ...patchSpec, operation: 'SET' }))
	assert.ok(patcher.buildPatchNode({ ...patchSpec, operation: 'REMOVE' }))
})

// ---- HB-520 facet: an <error> child must not advance app-state --------------

test('HB-520 facet: applyPatch does not commit state when a result stanza carries an <error> child', async () => {
	const port = { query: async () => node('iq', { type: 'result' }, [node('error', { code: '404', text: 'item-not-found' })]) }
	const patcher = new AppStatePatcher(port, { keys: () => appKeys })
	await assert.rejects(() => patcher.applyPatch(patchSpec), isKernelWith('iq/error'))
	assert.equal(patcher.collectionState('regular_low')?.version ?? 0, 0)
})

test('HB-520 facet: controls — a type=error stanza rejects and a clean result commits', async () => {
	const errorPort = { query: async () => node('iq', { type: 'error' }, [node('error', { code: '404', text: 'x' })]) }
	const errorPatcher = new AppStatePatcher(errorPort, { keys: () => appKeys })
	await assert.rejects(() => errorPatcher.applyPatch(patchSpec), isKernelWith('iq/error'))
	assert.equal(errorPatcher.collectionState('regular_low')?.version ?? 0, 0)

	const cleanPatcher = new AppStatePatcher(okPort, { keys: () => appKeys })
	await cleanPatcher.applyPatch(patchSpec)
	assert.equal(cleanPatcher.collectionState('regular_low')?.version, 1)
})

// ---- HB-595: Mex variables that JSON cannot serialise ------------------------

test('HB-595: circular or BigInt Mex variables become a structured error before any stanza is sent', async () => {
	const circular = { a: 1 }
	circular.self = circular
	for (const variables of [circular, { count: 10n }]) {
		let queries = 0
		const port = {
			query: async () => {
				queries++
				return iqResult([node('result', {}, new TextEncoder().encode(JSON.stringify({ data: { myOp: { ok: true } } })))])
			}
		}
		const svc = new MexTransportService(port)
		await assert.rejects(() => svc.executeMexQuery(variables, '12345', 'myOp'), isKernelWith('service/invalid-request'))
		assert.equal(queries, 0)
	}
})

test('HB-595: control — plain Mex variables still resolve with the payload', async () => {
	const port = {
		query: async () =>
			iqResult([node('result', {}, new TextEncoder().encode(JSON.stringify({ data: { myOp: { ok: true } } })))])
	}
	const svc = new MexTransportService(port)
	assert.deepEqual(await svc.executeMexQuery({ jid: '628123@s.whatsapp.net', limit: 10 }, '12345', 'myOp'), { ok: true })
})

// ---- HB-596: an order without a price node is not a zero-total order --------

const makeBusinessPort = (responder) => ({
	queries: [],
	async query(n) {
		this.queries.push(n)
		return responder(n)
	},
	onNode: () => () => {},
	creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
})

test('HB-596: getOrderDetails rejects an order response with no <price> node', async () => {
	const port = makeBusinessPort(() => iqResult([node('order', {}, [node('product', {}, [text('id', 'p1')])])]))
	await assert.rejects(() => new BusinessService(port).getOrderDetails('order-1'), isKernelWith('service/invalid-response'))
})

test('HB-596: control — a present price node is parsed', async () => {
	const port = makeBusinessPort(() =>
		iqResult([node('order', {}, [node('price', {}, [text('total', '42000'), text('currency', 'IDR')])])])
	)
	const out = await new BusinessService(port).getOrderDetails('order-1')
	assert.equal(out.price.total, 42000)
	assert.equal(out.price.currency, 'IDR')
})

// ---- HB-520 facet: rejectCall needs a usable iq response ---------------------

const makeCallsRig = (reply) => {
	const emitted = []
	// Batch 3.0.25 amendment (HB-899 add. 18, item 164):
	// CallsService snapshots its port slots at construction
	// and requires a live sendNode beside query/onNode.
	const port = {
		async query() {
			return reply
		},
		sendNode: () => {},
		onNode: () => () => {},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const bus = { emit: (name, payload) => emitted.push({ name, payload }), on: () => () => {} }
	return { calls: new CallsService(port, bus), emitted }
}

test('HB-520 facet: rejectCall rejects a missing or non-iq response and emits nothing', async () => {
	for (const reply of [undefined, node('call', { type: 'result' })]) {
		const { calls, emitted } = makeCallsRig(reply)
		await assert.rejects(() => calls.rejectCall('628222@s.whatsapp.net', 'call-1'), isKernelWith('service/invalid-response'))
		assert.equal(emitted.length, 0)
	}
})

test('HB-520 facet: controls — a clean iq result resolves and emits, an iq error rejects', async () => {
	const ok = makeCallsRig(iqResult([]))
	await ok.calls.rejectCall('628222@s.whatsapp.net', 'call-1')
	assert.equal(ok.emitted.length, 1)

	const failing = makeCallsRig(node('iq', { type: 'error' }, [node('error', { code: '404', text: 'nope' })]))
	await assert.rejects(() => failing.calls.rejectCall('628222@s.whatsapp.net', 'call-1'), isKernelWith('iq/error'))
	assert.equal(failing.emitted.length, 0)
})
