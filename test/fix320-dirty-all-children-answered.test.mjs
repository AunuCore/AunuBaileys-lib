// fix320-dirty-all-children-answered.test.mjs — HB-1035 addendum 9
// + HB-520 addendum 3 regressions.
//
// Add. 9: handleIb answered only the first dirty child; a stanza
// carrying account_sync + groups marks left the second uncleaned.
// Add. 3: housekeeping trusted iq error replies — a refused
// participating fetch still drew the groups clean, a refused
// account_sync clean still persisted the new mark, and a props
// hash was read from an error reply.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const registeredCreds = (extra = {}) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' },
		...extra
	}
}

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

const errorIq = (node, code = '463') => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'error', from: node.attrs.to ?? '@s.whatsapp.net' },
	content: [{ tag: 'error', attrs: { code, text: 'refused' } }]
})

const childTag = (node) => (Array.isArray(node.content) ? node.content[0]?.tag : undefined)
const cleanType = (node) =>
	childTag(node) === 'clean' ? node.content[0].attrs?.type : undefined

const waitFor = async (predicate, label, timeoutMs = 6000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}

const pushNode = async (rig, node) => {
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode(node)
			return
		} catch (err) {
			if (Date.now() > deadline) {
				throw err
			}
			await new Promise((resolve) => setTimeout(resolve, 20))
		}
	}
}

const startRegistered = async ({ script, creds = registeredCreds() }) => {
	const rig = await startFakeServer({ script })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: creds,
		reconnect: { enabled: false }
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	// HB-1035 add. 22: housekeeping launches behind the server
	// success stanza.
	await pushNode(rig, { tag: 'success', attrs: { t: '1700000000' }, content: [] })
	return { rig, client }
}

const baseScript = (overrides = {}) => (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id) {
		return undefined
	}
	const child = childTag(node)
	if (child === 'digest') {
		return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
	}
	if (child === 'count') {
		return replyIq(node, [{ tag: 'count', attrs: { value: '50' } }])
	}
	if (child === 'props') {
		return overrides.props ? overrides.props(node) : replyIq(node, [{ tag: 'props', attrs: { hash: 'hash-1' } }])
	}
	if (child === 'participating') {
		return overrides.participating ? overrides.participating(node) : replyIq(node)
	}
	if (child === 'clean') {
		return overrides.clean ? overrides.clean(node) : replyIq(node)
	}
	return replyIq(node)
}

test('HB-1035 add. 9: one ib with two dirty marks answers both', async () => {
	const { rig, client } = await startRegistered({
		script: baseScript(),
		creds: registeredCreds({ lastAccountSyncTimestamp: 111 })
	})
	try {
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [
				{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '222' } },
				{ tag: 'dirty', attrs: { type: 'groups' } }
			]
		})
		await waitFor(
			() => rig.receivedNodes.some((node) => cleanType(node) === 'account_sync'),
			'account_sync clean'
		)
		await waitFor(() => rig.receivedNodes.some((node) => cleanType(node) === 'groups'), 'groups clean')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-520 add. 3: a refused participating fetch draws no groups clean', async () => {
	const { rig, client } = await startRegistered({
		script: baseScript({ participating: (node) => errorIq(node) })
	})
	try {
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'groups' } }]
		})
		await waitFor(
			() => rig.receivedNodes.some((node) => childTag(node) === 'participating'),
			'participating query'
		)
		await new Promise((resolve) => setTimeout(resolve, 300))
		assert.equal(rig.receivedNodes.some((node) => cleanType(node) === 'groups'), false)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-520 add. 3: a refused account_sync clean does not persist the new mark', async () => {
	const { rig, client } = await startRegistered({
		script: baseScript({ clean: (node) => errorIq(node) }),
		creds: registeredCreds({ lastAccountSyncTimestamp: 111 })
	})
	try {
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '222' } }]
		})
		await waitFor(
			() => rig.receivedNodes.some((node) => cleanType(node) === 'account_sync'),
			'account_sync clean attempt'
		)
		await new Promise((resolve) => setTimeout(resolve, 300))
		assert.equal(client.creds().lastAccountSyncTimestamp, 111, 'mark stays at the previous value')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-520 add. 3: a props hash is never read from an error reply', async () => {
	const { rig, client } = await startRegistered({
		script: baseScript({
			props: (node) => ({
				tag: 'iq',
				attrs: { id: node.attrs.id, type: 'error', from: '@s.whatsapp.net' },
				content: [
					{ tag: 'error', attrs: { code: '463' } },
					{ tag: 'props', attrs: { hash: 'hash-bad' } }
				]
			})
		})
	})
	try {
		await waitFor(
			() => rig.receivedNodes.some((node) => childTag(node) === 'props'),
			'props query'
		)
		await new Promise((resolve) => setTimeout(resolve, 300))
		assert.equal(client.creds().lastPropHash, undefined)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
