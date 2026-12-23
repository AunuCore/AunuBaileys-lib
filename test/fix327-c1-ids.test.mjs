// fix327-c1-ids.test.mjs — batch 3.0.27 C1 items 65
// (HB-1027 add.9, fix1131), 66 (HB-849 add.33,
// fix1132) and 71 (HB-729 add.47, fix1137): peer-id
// validation accepted the ghost user "0" and 33-digit
// users, group-id validation accepted 33-digit
// segments, and the group holders list accepted
// ghost ids (a channel JID, a leading-zero spelling,
// "0") verbatim beside the canonical spellings they
// shadow.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore, parsePeerId } from '../dist/esm/signal/index.js'

const GROUP = '120363001@g.us'
const enc = new TextEncoder()

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

test('item 65: peer-id user "0" is refused', () => {
	for (const peerId of ['0', '0.1', '0.5', '00', '000.2']) {
		assert.throws(
			() => parsePeerId(peerId),
			(err) => err instanceof SignalError && err.code === 'signal/invalid-peer-id',
			`peerId ${peerId} must be refused`
		)
	}
})

test('item 65: a 33-digit peer-id user is refused', () => {
	assert.throws(
		() => parsePeerId('123456789012345678901234567890123'),
		(err) => err instanceof SignalError && err.code === 'signal/invalid-peer-id'
	)
	assert.throws(
		() => parsePeerId('123456789012345678901234567890123.1'),
		(err) => err instanceof SignalError && err.code === 'signal/invalid-peer-id'
	)
})

test('item 65 control: canonical peer ids still parse', () => {
	assert.equal(parsePeerId('628222').address, '628222.0')
	assert.equal(parsePeerId('628222.5').address, '628222.5')
	assert.equal(parsePeerId('12345678901234567890123456789012').address, '12345678901234567890123456789012.0')
	assert.equal(parsePeerId('00628222.1').address, '628222.1')
	assert.equal(parsePeerId('peer_name-1').address, 'peer_name-1.0')
})

test('item 65: no ghost session can be built for user "0"', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	assert.equal(
		await codeOf(() => provider.encryptForPeer('0', enc.encode('x'))),
		'signal/invalid-peer-id'
	)
})

test('item 66: a 33-digit group-id segment is refused', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	assert.equal(
		await codeOf(() => provider.createGroupSession('123456789012345678901234567890123@g.us')),
		'signal/invalid-group-id'
	)
	assert.equal(
		await codeOf(() => provider.createGroupSession('123-123456789012345678901234567890123@g.us')),
		'signal/invalid-group-id'
	)
})

test('item 66 control: 32-digit group-id segments still parse', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	assert.equal(await codeOf(() => provider.createGroupSession('12345678901234567890123456789012@g.us')), 'NO-THROW')
	assert.equal(await codeOf(() => provider.createGroupSession('123-456@g.us')), 'NO-THROW')
})

test('item 71: ghost holder ids are refused at save', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const dist = await provider.createGroupSession(GROUP)
	for (const holders of [
		['999@newsletter'],
		['00628222.1'],
		['0'],
		['628222.1', '00628222.1'],
		['123456789012345678901234567890123.1']
	]) {
		assert.equal(
			await codeOf(() => provider.saveGroupSenderKeyHolders(GROUP, { keyId: dist.keyId, holders })),
			'signal/invalid-argument',
			`holders ${JSON.stringify(holders)} must be refused`
		)
	}
})

test('item 71: ghost holder accounts are refused at save', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const dist = await provider.createGroupSession(GROUP)
	assert.equal(
		await codeOf(() =>
			provider.saveGroupSenderKeyHolders(GROUP, { keyId: dist.keyId, holders: [], holderAccounts: ['0'] })
		),
		'signal/invalid-argument'
	)
	assert.equal(
		await codeOf(() =>
			provider.saveGroupSenderKeyHolders(GROUP, { keyId: dist.keyId, holders: [], holderAccounts: ['628222.1'] })
		),
		'signal/invalid-argument'
	)
})

test('item 71 control: canonical holder ids save and load back', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const dist = await provider.createGroupSession(GROUP)
	await provider.saveGroupSenderKeyHolders(GROUP, {
		keyId: dist.keyId,
		holders: ['628222.1', '628333.2'],
		previousHolders: ['628444.1'],
		holderAccounts: ['628222', '628333', '628444'] // fix1969: holderAccounts must also cover the previous holder account
	})
	const loaded = await provider.loadGroupSenderKeyHolders(GROUP)
	assert.deepEqual(loaded?.holders, ['628222.1', '628333.2'])
	assert.deepEqual(loaded?.holderAccounts, ['628222', '628333', '628444'])
})
