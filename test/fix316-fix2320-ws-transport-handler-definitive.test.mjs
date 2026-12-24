// fix2320 (HB-975 addendum 109): lawful WsTransport handlers
// (onData/onClose/onError) carrying definitive failure fields
// were accepted and counted. They now refuse
// transport/bad-handler at registration, like a non-function
// handler. Fully offline; no socket is opened.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { WsTransport } from '../dist/esm/kernel/transport/ws-transport.js'

const isBadHandler = (err) => err instanceof KernelError && err.code === 'transport/bad-handler'
const withFields = (value, fields) => Object.assign(value, fields)

test('fix2320 control: lawful handlers register and release', () => {
	const transport = new WsTransport({ url: 'wss://example.invalid/ws' })
	try {
		const offData = transport.onData(() => {})
		const offClose = transport.onClose(() => {})
		// Legacy no-data fields stay lawful in this domain.
		const offError = transport.onError(withFields(() => {}, { error: 0, errors: [] }))
		assert.equal(transport.handlerCount, 3)
		offData()
		offClose()
		offError()
		assert.equal(transport.handlerCount, 0)
	} finally {
		transport.dispose()
	}
})

for (const [label, register] of [
	['onData error', (t) => t.onData(withFields(() => {}, { error: 'refused' }))],
	['onClose errors', (t) => t.onClose(withFields(() => {}, { errors: ['refused'] }))],
	['onError acknowledged-false', (t) => t.onError(withFields(() => {}, { acknowledged: false }))],
	['non-function contrast', (t) => t.onData('refused')]
]) {
	test(`fix2320: ${label} refuses registration`, () => {
		const transport = new WsTransport({ url: 'wss://example.invalid/ws' })
		try {
			assert.throws(() => register(transport), isBadHandler)
			assert.equal(transport.handlerCount, 0)
		} finally {
			transport.dispose()
		}
	})
}
