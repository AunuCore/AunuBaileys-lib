// fix2391 (HB-975 addendum 117): a lawful ClientEventBridge
// bus or on/emit slot carrying a definitive refusal field
// was accepted and the emit slot bound. Each now takes the
// service/invalid-request verdict an error-only bus takes.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ClientEventBridge } from '../dist/esm/services/event-bridge.js'

const invalidRequest = (err) => err && err.code === 'service/invalid-request'
const lawfulClientBus = () => ({ on: () => () => {} })
const lawfulServiceBus = () => ({ emit: () => {} })

test('fix2391 control: lawful buses with empty error spellings construct', () => {
	const clientBus = lawfulClientBus()
	clientBus.error = 0
	const serviceBus = lawfulServiceBus()
	serviceBus.emit.error = ''
	const bridge = new ClientEventBridge(clientBus, serviceBus)
	assert.equal(bridge.name, 'event-bridge')
	bridge.dispose()
})

test('fix2391: a definitive client bus or on slot refuses construction', () => {
	for (const extra of [{ error: 'not issued' }, { acknowledged: false }, { errors: ['not issued'] }]) {
		const clientBus = Object.assign(lawfulClientBus(), extra)
		assert.throws(() => new ClientEventBridge(clientBus, lawfulServiceBus()), invalidRequest, JSON.stringify(extra))

		const onBus = lawfulClientBus()
		Object.assign(onBus.on, extra)
		assert.throws(() => new ClientEventBridge(onBus, lawfulServiceBus()), invalidRequest, JSON.stringify(extra))
	}
})

test('fix2391: a definitive service bus or emit slot refuses construction', () => {
	for (const extra of [{ error: 'not issued' }, { acknowledged: false }, { errors: ['not issued'] }]) {
		const serviceBus = Object.assign(lawfulServiceBus(), extra)
		assert.throws(() => new ClientEventBridge(lawfulClientBus(), serviceBus), invalidRequest, JSON.stringify(extra))

		const emitBus = lawfulServiceBus()
		Object.assign(emitBus.emit, extra)
		assert.throws(() => new ClientEventBridge(lawfulClientBus(), emitBus), invalidRequest, JSON.stringify(extra))
	}
})

test('fix2391 contrast: an error-only bus refuses the same way', () => {
	assert.throws(() => new ClientEventBridge({ error: 'not issued' }, lawfulServiceBus()), invalidRequest)
	assert.throws(() => new ClientEventBridge(lawfulClientBus(), { error: 'not issued' }), invalidRequest)
})
