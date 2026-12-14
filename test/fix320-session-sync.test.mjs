// fix320-session-sync.test.mjs — HB-1035 addendum 6 regression tests.
//
// Field evidence (12 Dec 2026): the diag.1 registered session died
// at ~55 s with the ping unanswered even after the JID-pair ping
// addressing fix, while the healthy 2.9.0 flight answered every
// ping. The flight's post-login wire flow fires init queries
// (props, blocklist, privacy) within ~1.5 s of open and answers
// ib/dirty with the clean iq; v3 fired neither. The client core
// now runs the init queries on registration and answers dirty
// marks the recorded way (account_sync: clean with the previous
// persisted mark, then persist the new one; groups: participating
// fetch, then clean). Fully offline against the fake-server rig;
// every assertion reads frames the real client emitted.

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
		me: { id: '12345@s.whatsapp.net', name: 'Rig User' },
		...extra
	}
}

const waitFor = async (predicate, label, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

const rigScript = (node) => {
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

const startRegistered = async (credsExtra = {}, options = {}) => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(credsExtra),
		reconnect: { enabled: false },
		...options
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	// HB-1035 add. 22: housekeeping launches behind the server
	// success stanza.
	await pushNode(rig, { tag: 'success', attrs: { t: '1700000000' }, content: [] })
	return { rig, client }
}

const findIq = (rig, xmlns) =>
	rig.receivedNodes.find((node) => node.tag === 'iq' && node.attrs?.xmlns === xmlns)

const findClean = (rig, type) =>
	rig.receivedNodes.find(
		(node) =>
			node.tag === 'iq' &&
			node.attrs?.xmlns === 'urn:xmpp:whatsapp:dirty' &&
			node.content?.[0]?.tag === 'clean' &&
			node.content[0].attrs?.type === type
	)

test('HB-1035 add.6: registration fires props, blocklist and privacy init queries; props hash persists', async () => {
	const { rig, client } = await startRegistered()
	try {
		await waitFor(() => findIq(rig, 'abt'), 'props init query')
		const props = findIq(rig, 'abt')
		assert.equal(props.attrs.type, 'get')
		assert.equal(props.attrs.to, 's.whatsapp.net', 'HB-1035 addendum 14: server iq `to` is the dictionary-token form')
		assert.equal(props.content?.[0]?.tag, 'props')
		assert.equal(props.content[0].attrs?.protocol, '1')
		assert.equal(props.content[0].attrs?.hash, undefined)
		await waitFor(() => findIq(rig, 'blocklist'), 'blocklist init query')
		assert.equal(findIq(rig, 'blocklist').attrs.type, 'get')
		await waitFor(() => findIq(rig, 'privacy'), 'privacy init query')
		assert.equal(findIq(rig, 'privacy').content?.[0]?.tag, 'privacy')
		await waitFor(() => client.creds()?.lastPropHash === 'hash-1', 'props hash persisted')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.6: stored props hash is echoed on the next props query', async () => {
	const { rig, client } = await startRegistered({ lastPropHash: 'hash-0' })
	try {
		await waitFor(() => findIq(rig, 'abt'), 'props init query')
		assert.equal(findIq(rig, 'abt').content[0].attrs?.hash, 'hash-0')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.6: fireInitQueries false suppresses the core init queries', async () => {
	const { rig, client } = await startRegistered({}, { fireInitQueries: false })
	try {
		await waitFor(() => findIq(rig, 'passive'), 'passive housekeeping still runs')
		assert.equal(findIq(rig, 'abt'), undefined)
		assert.equal(findIq(rig, 'blocklist'), undefined)
		assert.equal(findIq(rig, 'privacy'), undefined)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.6: dirty account_sync cleans with the previous mark, then persists the new one', async () => {
	const { rig, client } = await startRegistered({ lastAccountSyncTimestamp: 111 })
	try {
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '222' } }]
		})
		await waitFor(() => findClean(rig, 'account_sync'), 'account_sync clean iq')
		const clean = findClean(rig, 'account_sync')
		assert.equal(clean.attrs.type, 'set')
		assert.equal(clean.attrs.to, 's.whatsapp.net')
		assert.equal(clean.content[0].attrs?.timestamp, '111')
		await waitFor(() => client.creds()?.lastAccountSyncTimestamp === 222, 'new sync mark persisted')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.6: first dirty mark only persists; the next one cleans with it', async () => {
	const { rig, client } = await startRegistered()
	try {
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '333' } }]
		})
		await waitFor(() => client.creds()?.lastAccountSyncTimestamp === 333, 'first mark persisted')
		assert.equal(findClean(rig, 'account_sync'), undefined)
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '444' } }]
		})
		await waitFor(() => findClean(rig, 'account_sync'), 'second mark clean iq')
		assert.equal(findClean(rig, 'account_sync').content[0].attrs?.timestamp, '333')
		await waitFor(() => client.creds()?.lastAccountSyncTimestamp === 444, 'second mark persisted')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.6: dirty groups runs the participating fetch before the clean', async () => {
	const { rig, client } = await startRegistered()
	try {
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'groups' } }]
		})
		await waitFor(() => findClean(rig, 'groups'), 'groups clean iq')
		const participatingIndex = rig.receivedNodes.findIndex(
			(node) => node.tag === 'iq' && node.attrs?.xmlns === 'w:g2' && node.content?.[0]?.tag === 'participating'
		)
		const cleanIndex = rig.receivedNodes.indexOf(findClean(rig, 'groups'))
		assert.ok(participatingIndex >= 0, 'participating fetch emitted')
		assert.ok(participatingIndex < cleanIndex, 'participating fetch precedes the clean')
		assert.equal(findClean(rig, 'groups').content[0].attrs?.timestamp, undefined)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.6: malformed dirty marks draw no clean and persist nothing', async () => {
	const { rig, client } = await startRegistered({ lastAccountSyncTimestamp: 111 })
	try {
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: 'not-a-number' } }]
		})
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'something_else', timestamp: '999' } }]
		})
		// Give the receive loop a beat, then assert nothing was sent
		// or persisted for either malformed mark.
		await new Promise((resolve) => setTimeout(resolve, 150))
		assert.equal(findClean(rig, 'account_sync'), undefined)
		assert.equal(client.creds()?.lastAccountSyncTimestamp, 111)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
