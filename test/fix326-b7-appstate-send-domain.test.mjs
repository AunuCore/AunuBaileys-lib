// fix326-b7-appstate-send-domain — batch 3.0.26 item 79
// (HB-974 addendum 61): the patch builder accepted
// timestampMs 0 and actionField 1, which the receive
// side refuses/skips. The send domain now matches the
// receive domain. Trials fail without the fix; the
// control builds a healthy patch.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { AppStatePatcher, SYNC_ACTION_FIELD } from '../dist/esm/services/appstate.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

class FakePort {
	async query() {
		throw new Error('no responder')
	}

	onNode() {
		return () => {}
	}

	sendNode() {}

	creds() {
		return { me: { id: '628111@s.whatsapp.net' } }
	}
}

const testKeys = () => ({
	keyId: new Uint8Array([1, 2, 3]),
	indexKey: new Uint8Array(32).fill(1),
	valueEncryptionKey: new Uint8Array(32).fill(2),
	valueMacKey: new Uint8Array(32).fill(3),
	snapshotMacKey: new Uint8Array(32).fill(4),
	patchMacKey: new Uint8Array(32).fill(5)
})

const baseSpec = {
	collection: 'regular',
	index: ['archive', '628222@s.whatsapp.net'],
	apiVersion: 1,
	operation: 'SET',
	actionField: SYNC_ACTION_FIELD.archive,
	actionInner: new Uint8Array([8, 1])
}

test('item 79: timestampMs 0 and actionField 1 refuse at the builder', () => {
	const patcher = new AppStatePatcher(new FakePort(), { keys: () => testKeys() })
	assert.throws(() => patcher.buildPatchNode({ ...baseSpec, timestampMs: 0 }), hasCode('service/invalid-request'))
	assert.throws(() => patcher.buildPatchNode({ ...baseSpec, actionField: 1 }), hasCode('service/invalid-request'))
})

test('item 79: control — timestampMs 1 and a recorded actionField build', () => {
	const patcher = new AppStatePatcher(new FakePort(), { keys: () => testKeys() })
	const built = patcher.buildPatchNode({ ...baseSpec, timestampMs: 1 })
	assert.equal(built.tag, 'iq')
})
