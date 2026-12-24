// fix2279 (HB-775 addendum 38): a NotificationsService
// port, bus, onNode, emit or callback carrying a definitive
// refusal field beside its lawful material constructed and
// bound/snapshotted as if issued. Each now takes the
// service/invalid-request verdict an error-only port takes,
// before any binding. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NotificationsService } from '../dist/esm/services/notifications.js'

const invalidRequest = (err) => err.code === 'service/invalid-request'
const lawfulPort = () => ({ onNode: () => () => {} })
const lawfulBus = () => ({ emit: () => {} })
const lawfulOptions = () => ({ onAppStateDirty: () => {} })
const construct = (port = lawfulPort(), bus = lawfulBus(), options = lawfulOptions()) =>
	new NotificationsService(port, bus, options)

test('fix2279 control: lawful port, bus and callback construct', () => {
	assert.equal(construct().name, 'notifications')
})

test('fix2279 control: an empty error field states nothing', () => {
	const port = lawfulPort()
	port.error = 0
	assert.equal(construct(port).name, 'notifications')
})

test('fix2279: a definitive port, bus or slot refuses construction', () => {
	const portWithError = lawfulPort()
	portWithError.error = 'not issued'
	assert.throws(() => construct(portWithError), invalidRequest)

	const portWithOnNodeError = lawfulPort()
	portWithOnNodeError.onNode.error = 'not issued'
	assert.throws(() => construct(portWithOnNodeError), invalidRequest)

	const busUnacknowledged = lawfulBus()
	busUnacknowledged.acknowledged = false
	assert.throws(() => construct(lawfulPort(), busUnacknowledged), invalidRequest)

	const busWithEmitErrors = lawfulBus()
	busWithEmitErrors.emit.errors = ['not issued']
	assert.throws(() => construct(lawfulPort(), busWithEmitErrors), invalidRequest)

	const optionsWithCallbackError = lawfulOptions()
	optionsWithCallbackError.onAppStateDirty.error = 'not issued'
	assert.throws(() => construct(lawfulPort(), lawfulBus(), optionsWithCallbackError), invalidRequest)
})

test('fix2279 contrast: an error-only port refuses the same way', () => {
	assert.throws(() => construct({ error: 'not issued' }), invalidRequest)
})
