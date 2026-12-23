// fix1962 (HB-858 addendum 31): broadcast arms accepted device
// suffixes no status/list address carries, in the send queue,
// the relay gate, and the keep key. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { sendViewOnceText, validateKeepMessageKey } from '../dist/esm/services/relay-extras.js'
import { createSendQueue } from '../dist/esm/services/send-queue.js'

for (const ghost of ['status:5@broadcast', '123456789:999@broadcast', '123456789:5@broadcast']) {
	test(`fix1962: queue refuses ${ghost}`, async () => {
		let portCalls = 0
		const queue = createSendQueue(async () => { portCalls += 1 })
		await assert.rejects(queue.send(ghost, { text: 'halo' }), (err) => typeof err.code === 'string')
		assert.equal(portCalls, 0)
		await queue.dispose()
	})

	test(`fix1962: view-once relay refuses ${ghost}`, async () => {
		let sent = 0
		await assert.rejects(
			sendViewOnceText(async () => { sent += 1 }, ghost, 'halo'),
			(err) => err.code === 'service/invalid-request'
		)
		assert.equal(sent, 0)
	})
}

test('fix1962: keep key refuses a device-suffixed list address', () => {
	assert.throws(
		() => validateKeepMessageKey({ chat: '123456789:999@broadcast', id: 'M1' }),
		(err) => err.code === 'service/keep-in-chat-invalid-key'
	)
})

test('fix1962 control: bare status and list addresses still pass', async () => {
	let portCalls = 0
	const queue = createSendQueue(async () => { portCalls += 1 })
	await queue.send('status@broadcast', { text: 'halo' })
	await queue.send('123456789@broadcast', { text: 'halo' })
	assert.equal(portCalls, 2)
	await queue.dispose()
	const built = await sendViewOnceText(async () => {}, 'status@broadcast', 'halo')
	assert.ok(built.protoBytes.length > 0)
	assert.equal(validateKeepMessageKey({ chat: '123456789@broadcast', id: 'M1' }).chat, '123456789@broadcast')
})

// The messages send gate carries the same broadcast arm
// (HB-858 addendum 31): a device-suffixed broadcast target
// is an invalid target there, while the bare spelling
// passes the gate to the broadcast verdict behind it.
import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'

test('fix1962: the messages send gate refuses a device-suffixed broadcast target', async () => {
	const signal = {
		encryptForPeer: async (_peer, body) => ({ kind: 'msg', body }),
		encryptForGroup: async (_group, body) => body,
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([0x0a, 0]),
		decryptFromGroup: async () => new Uint8Array([0x0a, 0]),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const sent = []
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => {
			sent.push(node)
		},
		onNode: () => () => {},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } }),
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const svc = new MessagesService(port, new TypedBus(), { sleep: async () => {} })
	svc.start()
	try {
		for (const ghost of ['status:5@broadcast', '123456789:999@broadcast']) {
			await assert.rejects(svc.send(ghost, { text: 'halo' }), (err) => err.code === 'messages/invalid-target')
		}
		assert.equal(sent.length, 0, 'no frame behind a ghost broadcast target')
		await assert.rejects(
			svc.send('status@broadcast', { text: 'halo' }),
			(err) => err.code === 'messages/broadcast-unsupported',
			'the bare spelling passes the gate to the broadcast verdict'
		)
	} finally {
		svc.dispose()
	}
})
