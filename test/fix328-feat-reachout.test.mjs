// fix328-feat-reachout — batch 3.0.28 feature
// allocation (run-2995 delta): the account
// reachout-timelock. The fetch rides the recorded Mex
// query (id 23983697327930364, path
// xwa2_fetch_account_reachout_timelock); the push
// operation NotificationUserReachoutTimelockUpdate
// parses through the same normaliser in the
// notifications service. Inactive reads as DEFAULT;
// active without a stated expiry defaults to now+60s.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ReachoutTimelockService, parseReachoutTimelockPayload } from '../dist/esm/services/reachout.js'

const mexResultNode = (data) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'result', attrs: {}, content: new TextEncoder().encode(JSON.stringify({ data })) }]
})

test('feat: parseReachoutTimelockPayload normalises fetch and push payloads', () => {
	assert.deepEqual(parseReachoutTimelockPayload({ is_active: false }, 1000), {
		isActive: false,
		enforcementType: 'DEFAULT'
	})
	const active = parseReachoutTimelockPayload(
		{ is_active: true, time_enforcement_ends: '1893456000', enforcement_type: 'BIZ_QUALITY' },
		1000
	)
	assert.equal(active.isActive, true)
	assert.equal(active.timeEnforcementEndsMs, 1893456000000)
	assert.equal(active.enforcementType, 'BIZ_QUALITY')
	// '0' and absent expiry both take the recorded now+60s default.
	assert.equal(parseReachoutTimelockPayload({ is_active: true, time_enforcement_ends: '0' }, 5000).timeEnforcementEndsMs, 65000)
	assert.equal(parseReachoutTimelockPayload({ is_active: true }, 5000).timeEnforcementEndsMs, 65000)
	// An unrecorded enforcement category reads as DEFAULT, never verbatim.
	assert.equal(parseReachoutTimelockPayload({ is_active: true, enforcement_type: 'MADE_UP' }, 0).enforcementType, 'DEFAULT')
	assert.throws(() => parseReachoutTimelockPayload('nope'), /reachout/)
})

test('feat: fetchAccountReachoutTimelock queries the recorded Mex operation and emits', async () => {
	const seen = []
	const emitted = []
	const port = {
		query: async (node) => {
			seen.push(node)
			return mexResultNode({
				xwa2_fetch_account_reachout_timelock: { is_active: true, time_enforcement_ends: '1893456000', enforcement_type: 'WEB_COMPANION_ONLY' }
			})
		}
	}
	const bus = { emit: (event, payload) => emitted.push([event, payload]) }
	const service = new ReachoutTimelockService(port, bus, () => 1000)
	service.start()
	const state = await service.fetchAccountReachoutTimelock()
	assert.equal(state.enforcementType, 'WEB_COMPANION_ONLY')
	assert.equal(state.timeEnforcementEndsMs, 1893456000000)
	assert.equal(seen[0].content[0].attrs.query_id, '23983697327930364')
	assert.deepEqual(emitted, [['reachout-timelock.update', state]])
	service.dispose()
	await assert.rejects(service.fetchAccountReachoutTimelock(), /disposed/)
})
