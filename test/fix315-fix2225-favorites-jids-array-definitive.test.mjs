// fix2225 (HB-857 addendum 1): a favorites jids array
// carrying a definitive refusal field beside lawful ids
// still sent the SET/REMOVE patch and emitted the update.
// It now takes the invalid-request verdict an unreadable
// list takes, before any patch. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChatsService } from '../dist/esm/services/chats.js'

const A = '628111@s.whatsapp.net'

const setup = () => {
	const events = []
	const patches = []
	const bus = {
		on: () => () => {},
		emit: (event, payload) => {
			events.push([event, payload])
		}
	}
	const patcher = {
		applyPatch: async (spec) => {
			patches.push(spec.operation)
		}
	}
	const port = { query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) }
	const svc = new ChatsService(port, bus, patcher)
	svc.start()
	return { svc, events, patches }
}

const definitiveList = (extra) => Object.assign([A], extra)

test('fix2225 control: lawful lists patch and emit in both directions', async () => {
	const { svc, events, patches } = setup()
	try {
		await svc.addToFavorites([A])
		await svc.removeFromFavorites(definitiveList({ error: '' }))
		assert.deepEqual(patches, ['SET', 'REMOVE'])
		assert.deepEqual(
			events.map(([, payload]) => payload.chats),
			[[{ id: A, favorite: true }], [{ id: A, favorite: false }]]
		)
	} finally {
		svc.dispose()
	}
})

test('fix2225: a definitive jids array refuses before any patch or emit', async () => {
	const { svc, events, patches } = setup()
	try {
		await assert.rejects(
			svc.addToFavorites(definitiveList({ error: 'not landed' })),
			(err) => err.code === 'service/invalid-request'
		)
		await assert.rejects(
			svc.removeFromFavorites(definitiveList({ acknowledged: false })),
			(err) => err.code === 'service/invalid-request'
		)
		await assert.rejects(
			svc.addToFavorites(definitiveList({ errors: ['not landed'] })),
			(err) => err.code === 'service/invalid-request'
		)
		assert.deepEqual(patches, [])
		assert.deepEqual(events, [])
	} finally {
		svc.dispose()
	}
})

test('fix2225 contrast: an error-only list refuses the same way', async () => {
	const { svc, events, patches } = setup()
	try {
		await assert.rejects(
			svc.addToFavorites(Object.assign([], { error: 'not landed' })),
			(err) => err.code === 'service/invalid-request'
		)
		assert.deepEqual(patches, [])
		assert.deepEqual(events, [])
	} finally {
		svc.dispose()
	}
})
