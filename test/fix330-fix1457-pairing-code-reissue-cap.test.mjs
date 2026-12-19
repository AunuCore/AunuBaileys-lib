// fix1457 (HB-1028 addendum 2): the real
// requestPairingCode path never dispatched
// challenge-reissued, so the spec Bagian 10 reissue cap
// (initial + 3) bound only supplyChallenge — a
// request→cancel loop issued pairing codes and
// companion-hello queries without bound in one attempt.
// The issuance now counts at the manager's issuance
// gate, before the query leaves: the fifth issuance in
// one attempt refuses structured and no query is sent.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const PHONE = '6281234567890'

const isHello = (node) =>
	node.tag === 'iq' &&
	Array.isArray(node.content) &&
	node.content.some((child) => child.tag === 'link_code_companion_reg' && child.attrs?.stage === 'companion_hello')

const helloResult = (node) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' },
	content: [
		{
			tag: 'link_code_companion_reg',
			attrs: { stage: 'companion_hello' },
			content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-pairing-01', 'utf-8') }]
		}
	]
})

const replyIq = (node) => ({ tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] })

test('fix1457: request→cancel issues at most the initial code plus three reissues per attempt', async () => {
	let hellos = 0
	const rig = await startFakeServer({
		script: (node) => {
			if (isHello(node)) {
				hellos += 1
				return helloResult(node)
			}

			return node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined
		}
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')

		const codes = []
		for (let i = 0; i < 4; i += 1) {
			codes.push(await client.requestPairingCode(PHONE))
			assert.equal(await client.cancelPairingCode(), true)
		}

		assert.equal(codes.length, 4, 'the initial issuance plus three reissues succeed')
		assert.equal(hellos, 4)

		const err = await client.requestPairingCode(PHONE).then(
			() => undefined,
			(e) => e
		)
		assert.equal(err?.code, 'session/challenge-reissue-exhausted')
		assert.equal(hellos, 4, 'the refused issuance sent no companion-hello query')
		assert.equal(client.session.state(), 'awaiting-code', 'the attempt itself stays alive on a spent budget')

		// The host-supplied channel shares the same spent
		// budget — switching surfaces cannot launder it.
		assert.throws(
			() => client.supplyChallenge({ kind: 'code', value: 'ABCD1234' }),
			(e) => e?.code === 'session/challenge-reissue-exhausted'
		)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
