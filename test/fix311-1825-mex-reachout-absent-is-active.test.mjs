// fix311-1825 — HB-856 addendum 4: a reachout payload with
// no is_active fact parsed as inactive and won the stanza,
// shadowing a stated active update behind it. A fact-less
// payload is now only a fallback (mirrors quota-less
// capping); an explicit false still wins. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const update = (payload) => node(
	'update',
	{ op_name: 'NotificationUserReachoutTimelockUpdate' },
	new TextEncoder().encode(JSON.stringify({ data: { xwa2_notify_account_reachout_timelock: payload } }))
)
const run = async (updates) => {
	let handler
	const port = {
		sendNode() {},
		async query() { throw new Error('no responder') },
		onNode(tag, fn) {
			handler = fn
			return () => {}
		},
		state() { return 'registered' },
		creds() { return { me: { id: '628111@s.whatsapp.net' } } }
	}
	const bus = new TypedBus()
	const events = []
	bus.on('reachout-timelock.update', (payload) => events.push(payload))
	const service = new NotificationsService(port, bus)
	service.start()
	handler(node('notification', { from: 's.whatsapp.net', id: 'N1', t: '1700000000', type: 'mex' }, updates))
	await new Promise((resolve) => setImmediate(resolve))
	service.dispose()
	return events
}

test('fix1825: a fact-less reachout payload does not shadow a stated active one', async () => {
	const events = await run([update({}), update({ is_active: true, time_enforcement_ends: '1893456000' })])
	assert.equal(events.length, 1)
	assert.equal(events[0].isActive, true, 'the stated active fact wins')
})

test('fix1825 control: explicit false wins and fact-less alone falls back inactive', async () => {
	const explicit = await run([update({}), update({ is_active: false })])
	assert.equal(explicit.length, 1)
	assert.equal(explicit[0].isActive, false)
	const fallback = await run([update({})])
	assert.equal(fallback.length, 1)
	assert.equal(fallback[0].isActive, false, 'the recorded inactive fallback stands')
})
