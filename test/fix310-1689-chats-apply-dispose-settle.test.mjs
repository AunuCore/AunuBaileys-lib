// fix310-1689-chats-apply-dispose-settle.test.mjs —
// HB-631 addendum 35 (batch 3.1.0 G3 item 21): a
// chatModify parked on the patcher query outlived
// dispose until the query settled — the epoch checks
// only spoke after the answer. The apply await now
// races dispose at both the service and the patcher,
// settling the caller with the disposed verdict. Fully
// offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { ChatsService } from '../dist/esm/services/chats.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)

const testKeys = () => {
	const seed = (label) => new Uint8Array(createHash('sha256').update(label).digest())
	return {
		keyId: new Uint8Array(Buffer.from('a2V5LWlk', 'base64')),
		indexKey: seed('index'),
		valueEncryptionKey: seed('enc'),
		valueMacKey: seed('vmac'),
		snapshotMacKey: seed('smac'),
		patchMacKey: seed('pmac')
	}
}

const settleWithin = async (promise, ms) => {
	let settled = false
	let outcome
	promise.then(
		(value) => { settled = true; outcome = { ok: true, value } },
		(err) => { settled = true; outcome = { ok: false, code: err && typeof err.code === 'string' ? err.code : 'NONE' } }
	)
	await sleep(ms)
	return settled ? outcome : { ok: false, code: 'PENDING' }
}

test('fix1689: dispose settles a chatModify parked on the patcher query', async () => {
	const keepalive = setInterval(() => {}, 1000)
	try {
		let resolveQuery
		const port = {
			query() {
				return new Promise((resolve) => { resolveQuery = resolve })
			},
			sendNode() {},
			onNode() { return () => {} },
			state() { return 'registered' },
			creds() { return undefined }
		}
		const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
		const chats = new ChatsService(port, new TypedBus(), patcher)
		chats.start()
		const pending = chats.chatModify('628111@s.whatsapp.net', { archive: true })
		await sleep(50)
		chats.dispose()
		patcher.dispose()
		const settled = await settleWithin(pending, 250)
		assert.equal(settled.ok, false, 'the parked caller settles at dispose, not at the query')
		assert.equal(settled.code, 'service/disposed')
		// The late query answer is consumed, never an
		// unhandled rejection or a late commit.
		resolveQuery(iqResult([]))
		await sleep(30)
	} finally {
		clearInterval(keepalive)
	}
})

test('fix1689: a host-injected patcher apply also settles at service dispose', async () => {
	const keepalive = setInterval(() => {}, 1000)
	try {
		let resolvePatch
		let emitCount = 0
		const bus = new TypedBus()
		bus.on('chats.update', () => { emitCount += 1 })
		const port = {
			query() { return Promise.resolve(iqResult([])) },
			sendNode() {},
			onNode() { return () => {} },
			state() { return 'registered' },
			creds() { return undefined }
		}
		const hostPatcher = {
			applyPatch() {
				return new Promise((resolve) => { resolvePatch = resolve })
			}
		}
		const chats = new ChatsService(port, bus, hostPatcher)
		chats.start()
		const pending = chats.chatModify('628111@s.whatsapp.net', { archive: true })
		await sleep(50)
		chats.dispose()
		const settled = await settleWithin(pending, 250)
		assert.equal(settled.code, 'service/disposed', 'the service waiter settles the caller without disposing the host patcher')
		resolvePatch()
		await sleep(30)
		assert.equal(emitCount, 0, 'nothing publishes from the disposed service')
	} finally {
		clearInterval(keepalive)
	}
})
