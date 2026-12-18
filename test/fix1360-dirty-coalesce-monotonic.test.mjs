// fix1360-dirty-coalesce-monotonic.test.mjs — HB-1035
// addendum 48 (batch 3.0.29 item 93): the dirty coalesce
// windows (account_sync + groups/communities) compared
// wall-clock stamps. A backward jump read a second dirty
// mark as still inside the window and coalesced its sync
// away; a forward jump split a legitimate coalesce. The
// windows are durations and now run on the monotonic
// clock. Fully offline against the fake-server rig.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const realNow = Date.now
const realPerfNow = performance.now.bind(performance)
let wallOffset = 0
let monoOffset = 0

const waitFor = async (predicate, label, timeoutMs = 8000) => {
	const deadline = realNow() + timeoutMs
	while (realNow() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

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

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

const pushNode = async (rig, node) => {
	const deadline = realNow() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode(node)
			return
		} catch (err) {
			if (realNow() > deadline) {
				throw err
			}

			await sleep(20)
		}
	}
}

const openClient = async (rig) => {
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	await client.connect()
	await waitFor(() => client['isOpen'] === true, 'session open')
	return client
}

const startRig = () =>
	startFakeServer({
		script: (node) => {
			if (node.tag !== 'iq' || !node.attrs?.id) {
				return undefined
			}

			const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
			if (child === 'participating') {
				return replyIq(node, [{ tag: 'participating', attrs: {}, content: [] }])
			}

			return replyIq(node)
		}
	})

const syncIqCount = (rig) =>
	rig.receivedNodes.filter((node) => {
		if (node.tag !== 'iq') {
			return false
		}

		const xmlns = String(node.attrs?.xmlns ?? '')
		const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
		return xmlns.includes('sync') || child === 'sync' || child === 'clean' || xmlns.includes('dirty')
	}).length

const groupFetchCount = (rig) =>
	rig.receivedNodes.filter((node) => node.tag === 'iq' && String(node.attrs?.xmlns ?? '') === 'w:g2').length

const dirtyMark = (type, timestamp) => ({
	tag: 'ib',
	attrs: { from: '@s.whatsapp.net' },
	content: [{ tag: 'dirty', attrs: { type, timestamp: String(timestamp) } }]
})

const MARK = 1700000000

const firstAccountSync = async (rig, client) => {
	await pushNode(rig, dirtyMark('account_sync', MARK))
	await waitFor(() => client['dirtyAccountSyncCleanedMark'] !== undefined, 'first account_sync clean')
	await sleep(30)
	return syncIqCount(rig)
}

test('fix1360: a forward wall jump no longer splits the account_sync coalesce', async () => {
	Date.now = () => realNow() + wallOffset
	const rig = await startRig()
	const client = await openClient(rig)
	try {
		const afterFirst = await firstAccountSync(rig, client)
		// Control: an identical replay inside the window coalesces.
		await pushNode(rig, dirtyMark('account_sync', MARK))
		await sleep(600)
		assert.equal(syncIqCount(rig) - afterFirst, 0, 'control: the replay inside the window draws no second sync')
		// A +120s wall jump must not end the window early.
		wallOffset += 120000
		await pushNode(rig, dirtyMark('account_sync', MARK))
		await sleep(600)
		assert.equal(syncIqCount(rig) - afterFirst, 0, 'the forward wall jump leaves the coalesce intact')
	} finally {
		Date.now = realNow
		wallOffset = 0
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('fix1360: monotonic expiry reopens the account_sync window under a backward wall jump', async () => {
	Date.now = () => realNow() + wallOffset
	performance.now = () => realPerfNow() + monoOffset
	const rig = await startRig()
	const client = await openClient(rig)
	try {
		const afterFirst = await firstAccountSync(rig, client)
		// The window has monotonically expired; the wall
		// clock jumping backwards must not resurrect it.
		client['dirtyAccountSyncCleanedMonoAt'] = performance.now() - 31000
		wallOffset -= 120000
		await pushNode(rig, dirtyMark('account_sync', MARK))
		await waitFor(() => syncIqCount(rig) - afterFirst >= 1, 'second sync after monotonic expiry')
		assert.ok(syncIqCount(rig) - afterFirst >= 1, 'the second mark syncs again')
	} finally {
		Date.now = realNow
		performance.now = realPerfNow
		wallOffset = 0
		monoOffset = 0
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('fix1360: the groups coalesce follows the monotonic clock, not the wall clock', async () => {
	Date.now = () => realNow() + wallOffset
	performance.now = () => realPerfNow() + monoOffset
	const rig = await startRig()
	const client = await openClient(rig)
	try {
		await pushNode(rig, dirtyMark('groups', MARK))
		await waitFor(() => groupFetchCount(rig) >= 1, 'first groups fetch')
		await waitFor(() => client['dirtyGroupsFetchInFlight'] === false, 'groups fetch settles')
		await sleep(30)
		const afterFirst = groupFetchCount(rig)
		wallOffset += 120000
		await pushNode(rig, dirtyMark('groups', MARK))
		await sleep(600)
		assert.equal(groupFetchCount(rig) - afterFirst, 0, 'a forward wall jump draws no refetch inside the window')
		monoOffset += 31000
		await pushNode(rig, dirtyMark('groups', MARK))
		await waitFor(() => groupFetchCount(rig) - afterFirst >= 1, 'refetch after monotonic expiry')
		assert.ok(groupFetchCount(rig) - afterFirst >= 1, 'monotonic expiry refetches')
	} finally {
		Date.now = realNow
		performance.now = realPerfNow
		wallOffset = 0
		monoOffset = 0
		await client.end().catch(() => {})
		await rig.close()
	}
})
