// fix327-c5-pdo.test.mjs — batch 3.0.27 cluster C5-recv:
// HB-1063 add.4 (snapshot canonical), HB-1004 add.324
// (verdict.kind guard), HB-1063 add.5 (decodeFailed
// boolean), HB-1063 add.6 (shadowed payload length),
// HB-1063 add.7 (proxy-trap payload copy).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { buildPdoUnrecoverableEvent, classifyPdoResponse, correlatePdoResponse } from '../dist/esm/services/pdo-resend.js'

const SELF = '628111@s.whatsapp.net'
const pendingWith = (key) => new Map([['req-1', key]])
const goodKey = { remoteJid: '628222@s.whatsapp.net', id: 'MSG1', fromMe: false }
const classify = (overrides = {}) =>
	classifyPdoResponse({
		responseFrom: SELF,
		ownJids: [SELF],
		requestId: 'req-1',
		pending: pendingWith(goodKey),
		payloadBytes: new Uint8Array([1, 2, 3]),
		...overrides
	})

const shadowLength = (bytes, claimed) => {
	Object.defineProperty(bytes, 'length', { value: claimed, configurable: true })
	return bytes
}

test('HB-1063 add.4: pending-key snapshot canonicalises remote and participant spellings', () => {
	const key = correlatePdoResponse(
		'req-1',
		pendingWith({ remoteJid: '0123@hosted', id: 'MSG1', fromMe: false, participant: '0456@hosted.lid' })
	)
	assert.deepEqual(key, { remoteJid: '123@s.whatsapp.net', id: 'MSG1', fromMe: false, participant: '456@lid' })
	const verdict = classify({
		pending: pendingWith({ remoteJid: '0123@hosted', id: 'MSG1', fromMe: false })
	})
	assert.equal(verdict.kind, 'accepted')
	assert.equal(verdict.key.remoteJid, '123@s.whatsapp.net')
})

test('HB-1004 add.324: buildPdoUnrecoverableEvent guards the verdict kind read', () => {
	const revoked = Proxy.revocable({ kind: 'unrecoverable', reason: 'empty-response' }, {})
	revoked.revoke()
	assert.throws(
		() => buildPdoUnrecoverableEvent(revoked.proxy),
		(error) => error?.code === 'pdo-resend/invalid-input'
	)
	const throwingKind = {}
	Object.defineProperty(throwingKind, 'kind', {
		get() {
			throw new Error('kind getter boom')
		}
	})
	assert.throws(
		() => buildPdoUnrecoverableEvent(throwingKind),
		(error) => error?.code === 'pdo-resend/invalid-input'
	)
	// Control: a genuine unrecoverable verdict still builds.
	assert.deepEqual(buildPdoUnrecoverableEvent({ kind: 'unrecoverable', reason: 'empty-response', key: goodKey }, 'req-1'), {
		reason: 'empty-response',
		key: goodKey,
		requestId: 'req-1'
	})
})

test('HB-1063 add.5: a truthy non-boolean decodeFailed fails closed', () => {
	for (const decodeFailed of [1, 'yes', {}]) {
		const verdict = classify({ decodeFailed })
		assert.equal(verdict.kind, 'unrecoverable', `decodeFailed=${String(decodeFailed)}`)
		assert.equal(verdict.reason, 'decode-failed')
	}
	// Controls: false/absent still accept, true still fails.
	assert.equal(classify({ decodeFailed: false }).kind, 'accepted')
	assert.equal(classify({}).kind, 'accepted')
	assert.equal(classify({ decodeFailed: true }).reason, 'decode-failed')
})

test('HB-1063 add.6: payload length is judged intrinsically, not by a shadowed claim', () => {
	const emptyClaimingFive = classify({ payloadBytes: shadowLength(new Uint8Array(0), 5) })
	assert.equal(emptyClaimingFive.kind, 'unrecoverable')
	assert.equal(emptyClaimingFive.reason, 'empty-response')
	const realClaimingZero = classify({ payloadBytes: shadowLength(new Uint8Array([7, 8, 9]), 0) })
	assert.equal(realClaimingZero.kind, 'accepted')
	assert.deepEqual([...realClaimingZero.payloadBytes], [7, 8, 9])
	// Controls.
	assert.equal(classify({ payloadBytes: new Uint8Array(0) }).reason, 'empty-response')
	assert.equal(classify({}).kind, 'accepted')
})

test('HB-1063 add.7: a proxy payload whose index trap throws takes a structured verdict', () => {
	// A proxy that claims the Uint8Array prototype (so
	// instanceof passes) but whose index reads throw: the
	// unguarded copy constructor walks the indices and
	// the trap escapes raw.
	const hostile = new Proxy(
		{},
		{
			getPrototypeOf() {
				return Uint8Array.prototype
			},
			get(object, property) {
				if (property === 'length') {
					return 3
				}
				if (property === '0' || property === '1' || property === '2') {
					throw new TypeError('index trap boom')
				}
				return Reflect.get(object, property)
			}
		}
	)
	let verdict
	assert.doesNotThrow(() => {
		verdict = classify({ payloadBytes: hostile })
	})
	// The copy reads intrinsic bytes without the trap: the
	// payload either lands whole or the verdict is the
	// structured unrecoverable — never a raw throw.
	assert.ok(
		verdict.kind === 'unrecoverable' || (verdict.kind === 'accepted' && verdict.payloadBytes.length === 3),
		`unexpected verdict ${verdict.kind}`
	)
	// Control: a revoked payload already took the structured path.
	const revoked = Proxy.revocable(new Uint8Array([1]), {})
	revoked.revoke()
	assert.equal(classify({ payloadBytes: revoked.proxy }).kind, 'unrecoverable')
})
