// fix2268 (HB-513 addendum 4): a lawful payload beside a
// definitive refusal field — the payload record or its
// nested userAgent/appVersion/webInfo records — still
// encoded in full. It now refuses with
// session/bad-protobuf-value before writing fields, the
// encoder's structured refusal for malformed material.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { encodeClientPayload } from '../dist/esm/kernel/session/proto.js'

const isBadValue = (err) => err instanceof KernelError && err.code === 'session/bad-protobuf-value'
const payload = () => ({
	username: 628111000001,
	passive: true,
	userAgent: {
		platform: 14,
		appVersion: { primary: 2, secondary: 3000, tertiary: 1056665999 },
		mcc: '000',
		mnc: '000',
		osVersion: '0.1',
		device: 'Desktop',
		osBuildNumber: '0.1',
		releaseChannel: 0,
		localeLanguageIso6391: 'en',
		localeCountryIso31661Alpha2: 'US'
	},
	webInfo: { webSubPlatform: 0 },
	connectType: 1,
	connectReason: 1,
	device: 3,
	pull: true,
	lidDbMigrated: false
})

test('fix2268 control: a lawful payload encodes, an empty record encodes empty', () => {
	assert.ok(encodeClientPayload(payload()).length > 0)
	assert.equal(encodeClientPayload({}).length, 0)
	// Legacy no-data fields stay lawful in this domain.
	assert.ok(encodeClientPayload({ ...payload(), error: 0 }).length > 0)
})

for (const [label, mutate] of [
	['payload error', (p) => { p.error = 'refused' }],
	['userAgent acknowledged-false', (p) => { p.userAgent = { ...p.userAgent, acknowledged: false } }],
	['appVersion error', (p) => { p.userAgent.appVersion = { ...p.userAgent.appVersion, error: 'refused' } }],
	['webInfo acknowledged-false', (p) => { p.webInfo = { ...p.webInfo, acknowledged: false } }],
	['error-only record', (p) => { for (const key of Object.keys(p)) delete p[key]; p.error = 'refused' }]
]) {
	test(`fix2268: ${label} refuses encoding`, () => {
		const candidate = payload()
		mutate(candidate)
		assert.throws(() => encodeClientPayload(candidate), isBadValue)
	})
}
