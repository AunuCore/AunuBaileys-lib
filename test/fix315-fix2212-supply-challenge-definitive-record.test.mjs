// fix2212 (HB-982 addendum 258): a lawful pairing
// challenge carrying a definitive refusal record
// (acknowledged:false or a non-empty error) still charged
// the reissue budget and emitted qr as a live challenge.
// It now refuses with session/bad-challenge before any
// charge or emit. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { startFakeServer } from './helpers/fake-server.mjs'

import { createClient } from '../dist/esm/client/index.js'

const runSupply = async (challenge) => {
	const rig = await startFakeServer({
		script: (node) =>
			node.tag === 'iq' && node.attrs?.id
				? { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
				: undefined
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		qrTimeoutMs: 5000,
		reconnect: { enabled: false },
		fetchLatestVersion: async () => [2, 3000, 1056665813]
	})
	const qrs = []
	client.events.on('qr', (payload) => qrs.push(payload.value))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		let thrown
		try {
			client.supplyChallenge(challenge)
		} catch (err) {
			thrown = err
		}
		return { thrown, qrs: [...qrs], state: client.session.state(), client, rig }
	} catch (err) {
		await client.end().catch(() => {})
		await rig.close()
		throw err
	}
}

const finish = async ({ client, rig }) => {
	await client.end().catch(() => {})
	await rig.close()
}

test('fix2212 control: a lawful challenge emits qr', async () => {
	const result = await runSupply({ kind: 'qr', value: 'qr-value-1', acknowledged: true, error: '' })
	try {
		assert.equal(result.thrown, undefined)
		assert.deepEqual(result.qrs, ['qr-value-1'])
	} finally {
		await finish(result)
	}
})

for (const [label, challenge] of [
	['challenge+error', { kind: 'qr', value: 'qr-value-1', error: 'challenge refused' }],
	['challenge+acknowledged-false', { kind: 'qr', value: 'qr-value-1', acknowledged: false }],
	['error-only contrast', { error: 'challenge refused' }]
]) {
	test(`fix2212: ${label} refuses bad-challenge, no emit`, async () => {
		const result = await runSupply(challenge)
		try {
			assert.equal(result.thrown?.code, 'session/bad-challenge')
			assert.deepEqual(result.qrs, [])
			assert.equal(result.state, 'awaiting-scan')
			// The refusal charged nothing: a lawful challenge
			// still issues on the same awaiting client.
			result.client.supplyChallenge({ kind: 'qr', value: 'qr-value-2' })
		} finally {
			await finish(result)
		}
	})
}
