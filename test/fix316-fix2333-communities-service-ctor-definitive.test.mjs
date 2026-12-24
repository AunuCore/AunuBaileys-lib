// fix2333 (HB-975 addendum 111): a CommunitiesService
// port, bus, query or emit slot carrying a definitive
// refusal field beside its lawful material constructed as
// if issued, unlike the groups/chats/notifications
// constructors. Each now takes the service/invalid-request
// verdict an error-only port takes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'

const invalidRequest = (err) => err.code === 'service/invalid-request'
const lawfulPort = () => ({ query: async () => ({ tag: 'iq', attrs: {} }) })
const lawfulBus = () => ({ emit: () => {} })

test('fix2333 control: lawful port and bus construct', () => {
	const service = new CommunitiesService(lawfulPort(), lawfulBus())
	assert.equal(service.name, 'communities')
	service.dispose()
})

test('fix2333 control: an empty error field states nothing', () => {
	const port = lawfulPort()
	port.error = 0
	const service = new CommunitiesService(port, lawfulBus())
	assert.equal(service.name, 'communities')
	service.dispose()
})

test('fix2333: a definitive port, bus or slot refuses construction', () => {
	for (const extra of [{ error: 'not issued' }, { acknowledged: false }]) {
		const port = Object.assign(lawfulPort(), extra)
		assert.throws(() => new CommunitiesService(port, lawfulBus()), invalidRequest, JSON.stringify(extra))

		const queryPort = lawfulPort()
		Object.assign(queryPort.query, extra)
		assert.throws(() => new CommunitiesService(queryPort, lawfulBus()), invalidRequest, JSON.stringify(extra))

		const bus = Object.assign(lawfulBus(), extra)
		assert.throws(() => new CommunitiesService(lawfulPort(), bus), invalidRequest, JSON.stringify(extra))

		const emitBus = lawfulBus()
		Object.assign(emitBus.emit, extra)
		assert.throws(() => new CommunitiesService(lawfulPort(), emitBus), invalidRequest, JSON.stringify(extra))
	}
})

test('fix2333 contrast: an error-only port refuses the same way', () => {
	assert.throws(() => new CommunitiesService({ error: 'not issued' }, lawfulBus()), invalidRequest)
})
