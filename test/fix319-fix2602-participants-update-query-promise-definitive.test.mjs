// fix2602 (HB-975 addendum 135): a lawful participants outcome inside a
// query Promise carrying a definitive refusal field must
// take the iq/invalid-response verdict a definitive answer
// node takes — the node was judged, the Promise carrying it
// is judged before adoption too, and nothing is emitted or
// cached from a refused answer. Empty error spellings stay
// lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP_ID = '12345@g.us'
const invalidResponse = (err) => err && err.code === 'iq/invalid-response'
const iqAnswer = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{
		tag: 'add',
		attrs: {},
		content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' }, content: [] }]
	}]
})

const makeService = (query) => {
	const events = []
	const service = new GroupsService({ query }, { on: () => () => {}, emit: (name) => events.push(name) })
	return { service, events }
}
const emptySpellings = (promise, error) => {
	promise.error = error
	promise.errors = []
	promise.acknowledged = true
	return promise
}
const definitiveSpellings = [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]

test('fix2602 control: a lawful answer Promise with empty error spellings resolves', async () => {
	for (const error of [0, '']) {
		const { service, events } = makeService(() => emptySpellings(Promise.resolve(iqAnswer()), error))
		const outcomes = await service.participantsUpdate(GROUP_ID, ['628111@s.whatsapp.net'], 'add')
		assert.equal(outcomes.length, 1)
		assert.equal(outcomes[0].status, '200')
		assert.equal(events.length, 1)
		service.dispose()
	}
})

test('fix2602: a definitive answer Promise refuses and emits nothing', async () => {
	for (const extra of definitiveSpellings) {
		const { service, events } = makeService(() => Object.assign(Promise.resolve(iqAnswer()), extra))
		await assert.rejects(service.participantsUpdate(GROUP_ID, ['628111@s.whatsapp.net'], 'add'), invalidResponse, JSON.stringify(extra))
		assert.equal(events.length, 0, 'nothing refused was emitted')
		service.dispose()
	}
})

test('fix2602: a definitive answer thenable refuses the same way', async () => {
	const { service, events } = makeService(() => ({
		error: 'refused',
		then: (resolve) => resolve(iqAnswer())
	}))
	await assert.rejects(service.participantsUpdate(GROUP_ID, ['628111@s.whatsapp.net'], 'add'), invalidResponse)
	assert.equal(events.length, 0)
	service.dispose()
})

test('fix2602 contrast: a definitive answer node refuses the same way', async () => {
	const { service, events } = makeService(async () => ({ ...iqAnswer(), acknowledged: false }))
	await assert.rejects(service.participantsUpdate(GROUP_ID, ['628111@s.whatsapp.net'], 'add'), invalidResponse)
	assert.equal(events.length, 0)
	service.dispose()
})
