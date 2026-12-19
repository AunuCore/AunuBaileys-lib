// fix1601-devicepairing-length-domain.test.mjs — batch 3.0.32 item 33
// HB-945 addendum 3: devicePairingData judged presence only at
// the proto boundary — a registration with all seven fields
// empty encoded and decoded cleanly, though every field
// carries a recorded exact length (eRegid 4, eKeytype 1,
// eIdent 33, eSkeyId 3, eSkeyVal 33, eSkeySig 64, buildHash 16).

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter, decodeClientPayload, encodeClientPayload } from '../dist/esm/kernel/session/proto.js'

const hasCode = (code) => (err) => err && err.code === code
const EMPTY = new Uint8Array(0)

const validRegistration = () => ({
	eRegid: new Uint8Array([0, 0, 0, 42]),
	eKeytype: new Uint8Array([5]),
	eIdent: new Uint8Array(33).fill(0x11),
	eSkeyId: new Uint8Array([0, 0, 7]),
	eSkeyVal: new Uint8Array(33).fill(0x22),
	eSkeySig: new Uint8Array(64).fill(0x33),
	buildHash: new Uint8Array(16).fill(0x44),
	deviceProps: {}
})

test('HB-945 add. 3: encode refuses empty and off-length registration fields', () => {
	const empty = { eRegid: EMPTY, eKeytype: EMPTY, eIdent: EMPTY, eSkeyId: EMPTY, eSkeyVal: EMPTY, eSkeySig: EMPTY, buildHash: EMPTY, deviceProps: {} }
	assert.throws(() => encodeClientPayload({ devicePairingData: empty }), hasCode('session/bad-protobuf-value'))

	for (const field of ['eRegid', 'eKeytype', 'eIdent', 'eSkeyId', 'eSkeyVal', 'eSkeySig', 'buildHash']) {
		const registration = validRegistration()
		registration[field] = new Uint8Array(registration[field].length + 1)
		assert.throws(() => encodeClientPayload({ devicePairingData: registration }), hasCode('session/bad-protobuf-value'), field)
	}
})

test('HB-945 add. 3: decode refuses empty registration fields', () => {
	const registration = new ProtoWriter()
		.bytesField(1, EMPTY)
		.bytesField(2, EMPTY)
		.bytesField(3, EMPTY)
		.bytesField(4, EMPTY)
		.bytesField(5, EMPTY)
		.bytesField(6, EMPTY)
		.bytesField(7, EMPTY)
		.bytesField(8, EMPTY)
		.finish()
	const payload = new ProtoWriter().bytesField(19, registration).finish()
	assert.throws(() => decodeClientPayload(payload), hasCode('session/bad-client-payload'))
})

test('HB-945 add. 3: recorded lengths round-trip', () => {
	const decoded = decodeClientPayload(encodeClientPayload({ devicePairingData: validRegistration() }))
	assert.equal(decoded.devicePairingData.eIdent.length, 33)
	assert.equal(decoded.devicePairingData.eSkeySig.length, 64)
	assert.deepEqual([...decoded.devicePairingData.eRegid], [0, 0, 0, 42])
})
