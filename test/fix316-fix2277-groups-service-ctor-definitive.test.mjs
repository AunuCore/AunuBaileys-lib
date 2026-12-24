// fix2277 (HB-975 addendum 98): a GroupsService port, bus,
// query, on or emit carrying a definitive refusal field
// beside its lawful material constructed and bound as if
// issued. Each now takes the service/invalid-request
// verdict an error-only port takes, before any binding or
// subscription. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService } from '../dist/esm/services/groups.js'

const invalidRequest = (err) => err.code === 'service/invalid-request'
const lawfulPort = () => ({ query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) })
const lawfulBus = () => ({ on: () => () => {}, emit: () => {} })

test('fix2277 control: a lawful port and bus construct', () => {
	const svc = new GroupsService(lawfulPort(), lawfulBus())
	assert.equal(svc.name, 'groups')
	svc.dispose()
})

test('fix2277 control: an empty error field states nothing', () => {
	const port = lawfulPort()
	port.error = 0
	const svc = new GroupsService(port, lawfulBus())
	assert.equal(svc.name, 'groups')
	svc.dispose()
})

test('fix2277: a definitive port, query, bus, on or emit refuses construction', () => {
	const portWithError = lawfulPort()
	portWithError.error = 'not issued'
	assert.throws(() => new GroupsService(portWithError, lawfulBus()), invalidRequest)

	const portWithQueryError = lawfulPort()
	portWithQueryError.query.error = 'not issued'
	assert.throws(() => new GroupsService(portWithQueryError, lawfulBus()), invalidRequest)

	const busUnacknowledged = lawfulBus()
	busUnacknowledged.acknowledged = false
	assert.throws(() => new GroupsService(lawfulPort(), busUnacknowledged), invalidRequest)

	const busWithOnError = lawfulBus()
	busWithOnError.on.error = 'not issued'
	assert.throws(() => new GroupsService(lawfulPort(), busWithOnError), invalidRequest)

	const busWithEmitError = lawfulBus()
	busWithEmitError.emit.error = 'not issued'
	assert.throws(() => new GroupsService(lawfulPort(), busWithEmitError), invalidRequest)
})

test('fix2277 contrast: an error-only port refuses the same way', () => {
	assert.throws(() => new GroupsService({ error: 'not issued' }), invalidRequest)
})
