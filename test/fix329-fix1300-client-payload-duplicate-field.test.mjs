// fix329-fix1300 — batch 3.0.29 item 33 (HB-609 addendum 131):
// the client-payload decoders (decodeClientPayload and its
// nested userAgent/devicePairingData/appVersion/deviceProps/
// historySyncConfig/webInfo arms) kept the FIRST copy of a
// duplicated known field silently — the handshake decoders'
// assertSingleField discipline (addenda 113/114) never reached
// this family, so a peer could smuggle a second interpretation
// of the same payload past the decoder. Duplicates now refuse
// structured; single copies decode exactly as before.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeClientPayload, encodeClientPayload } from '../dist/esm/kernel/session/proto.js'

const varint = (value) => {
	const out = []
	let x = BigInt(value)
	do {
		let byte = Number(x & 0x7fn)
		x >>= 7n
		if (x > 0n) {
			byte |= 0x80
		}

		out.push(byte)
	} while (x > 0n)
	return Buffer.from(out)
}
const tag = (field, wire) => varint((field << 3) | wire)
const bytesField = (field, bytes) => Buffer.concat([tag(field, 2), varint(bytes.length), Buffer.from(bytes)])
const varintField = (field, value) => Buffer.concat([tag(field, 0), varint(value)])
const cat = (...parts) => Buffer.concat(parts)

const isBadPayload = (err) => err?.code === 'session/bad-client-payload'

test('fix1300: a duplicated username refuses instead of first-wins', () => {
	assert.throws(() => decodeClientPayload(cat(varintField(1, 628111), varintField(1, 628222))), isBadPayload)
	assert.throws(() => decodeClientPayload(cat(varintField(1, 628222), varintField(1, 628111))), isBadPayload)
})

test('fix1300: a duplicated nested userAgent field refuses', () => {
	const uaDup = cat(varintField(1, 5), varintField(1, 9))
	assert.throws(() => decodeClientPayload(bytesField(5, uaDup)), isBadPayload)
	const avDup = cat(varintField(1, 2), varintField(1, 3))
	assert.throws(() => decodeClientPayload(bytesField(5, bytesField(2, avDup))), isBadPayload)
})

test('fix1300: a duplicated devicePairingData field refuses', () => {
	const regDup = cat(
		bytesField(1, Buffer.from([1])),
		bytesField(2, Buffer.from([2])),
		bytesField(3, Buffer.from([0xaa])),
		bytesField(3, Buffer.from([0xbb])),
		bytesField(4, Buffer.from([4])),
		bytesField(5, Buffer.from([5])),
		bytesField(6, Buffer.from([6])),
		bytesField(7, Buffer.from([7])),
		bytesField(8, cat(bytesField(1, Buffer.from('x')), bytesField(2, varintField(1, 2)), varintField(3, 1)))
	)
	assert.throws(() => decodeClientPayload(bytesField(19, regDup)), isBadPayload)
})

test('fix1300: a duplicated webInfo field refuses', () => {
	assert.throws(() => decodeClientPayload(bytesField(6, cat(varintField(4, 1), varintField(4, 2)))), isBadPayload)
})

test('fix1300 control: single copies still decode and round-trip', () => {
	const payload = {
		username: 628111,
		passive: true,
		userAgent: { platform: 5, appVersion: { primary: 2, secondary: 3000, tertiary: 1 }, mcc: '510' },
		webInfo: { webSubPlatform: 1 },
		pushName: 'Rig',
		// Batch 3.0.32 integration (HB-945 addendum 3): the
		// proto boundary now enforces each field's recorded
		// exact length (spec/noise-session.md: eRegid 4,
		// eKeytype 1, eIdent 33, eSkeyId 3, eSkeyVal 33,
		// eSkeySig 64, buildHash 16), so the single-copy
		// control carries donor-shaped fields instead of
		// one-byte stand-ins.
		devicePairingData: {
			eRegid: Buffer.alloc(4, 1),
			eKeytype: Buffer.from([2]),
			eIdent: Buffer.alloc(33, 3),
			eSkeyId: Buffer.alloc(3, 4),
			eSkeyVal: Buffer.alloc(33, 5),
			eSkeySig: Buffer.alloc(64, 6),
			buildHash: Buffer.alloc(16, 7),
			deviceProps: { os: 'RigOS', version: { primary: 1, secondary: 0, tertiary: 0 }, platformType: 1 }
		}
	}
	const decoded = decodeClientPayload(encodeClientPayload(payload))
	assert.equal(decoded.username, 628111)
	assert.equal(decoded.userAgent.platform, 5)
	assert.equal(decoded.userAgent.appVersion.secondary, 3000)
	assert.equal(decoded.devicePairingData.eIdent[0], 3)
	assert.equal(decoded.webInfo.webSubPlatform, 1)
})
