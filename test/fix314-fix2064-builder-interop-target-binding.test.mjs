// fix2064 (HB-858 addendum 32): the builder interop arm bound
// neither server nor device, so ghost-domain and unkeyable-
// device targets reached the sender port, and canonicalisation
// dropped a named device. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ButtonBuilder } from '../dist/esm/services/message-builder.js'

const makeBuilder = (sent) =>
	new ButtonBuilder({
		send: async (jid) => {
			sent.push(jid)
		}
	})
		.setBody('Pilih aksi.')
		.addReply('Ping', 'ping')

for (const ghost of ['1-628222@newsletter', '1-628222@evil.example', '1-628222@g.us', '1-628222:999@interop']) {
	test(`fix2064: interop ghost ${ghost} is refused before the sender`, async () => {
		const sent = []
		await assert.rejects(makeBuilder(sent).send(ghost), (err) => err.code === 'content/builder-invalid-input')
		assert.deepEqual(sent, [])
	})
}

test('fix2064 control: interop, named-device interop and peer targets send, device preserved', async () => {
	const sent = []
	await makeBuilder(sent).send('1-628222@interop')
	await makeBuilder(sent).send('1-628222:5@interop')
	await makeBuilder(sent).send('628222@s.whatsapp.net')
	assert.deepEqual(sent, ['1-628222@interop', '1-628222:5@interop', '628222@s.whatsapp.net'])
})
