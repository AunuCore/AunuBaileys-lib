// fix328-fix1170 — batch 3.0.28 item 4 (HB-912 addendum 13):
// a second identical description-delete statement in one
// stanza was deduped by statementOnce, and the failed
// condition fell through to the set branch — which emitted
// the very body the delete had just declared gone,
// resurrecting it in the merge cache. A delete statement
// is now terminal for its child. Trials fail without the
// fix; controls pin the single delete, the lawful
// delete-then-set toggle, and set dedupe.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const descChild = (attrs) => ({
	tag: 'description',
	attrs,
	content: [{ tag: 'body', attrs: {}, content: 'GhostBody' }]
})

const run = async (children) => {
	const handlers = new Map()
	const port = {
		sendNode() {},
		async query() {
			throw new Error('no responder')
		},
		onNode(tag, handler) {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		state: () => 'registered',
		creds: () => ({ me: { id: '628999@s.whatsapp.net' } })
	}
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(payload))
	const service = new NotificationsService(port, bus, {})
	service.start()
	for (const handler of [...(handlers.get('notification') ?? [])]) {
		handler({ tag: 'notification', attrs: { from: '123@g.us', id: 'k1', type: 'w:gp2' }, content: children })
	}

	await new Promise((resolve) => setTimeout(resolve, 10))
	service.dispose()
	return events.map((payload) => payload.groups[0]).map((group) => (group.description === null ? 'DELETE' : `SET:${group.description}`))
}

test('fix1170: a deduped second delete does not resurrect the body', async () => {
	assert.deepEqual(await run([descChild({ id: 'd1', delete: 'true' }), descChild({ id: 'd1', delete: 'true' })]), ['DELETE'])
})

test('fix1170 controls: single delete, lawful toggle and set dedupe stand', async () => {
	assert.deepEqual(await run([descChild({ id: 'd1', delete: 'true' })]), ['DELETE'])
	assert.deepEqual(await run([descChild({ id: 'd1', delete: 'true' }), descChild({ id: 'd1' })]), ['DELETE', 'SET:GhostBody'])
	assert.deepEqual(await run([descChild({ id: 'd1' }), descChild({ id: 'd1' })]), ['SET:GhostBody'])
})
