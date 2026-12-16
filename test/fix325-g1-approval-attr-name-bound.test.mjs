// fix325-g1-approval-attr-name-bound.test.mjs — batch 3.0.25 G1
// item 4 (HB-982 addendum 122): an approval-request attribute NAME was copied uncapped into the host record — a 100.000-char name landed whole as a record key
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { CommunitiesService } from '../dist/esm/services/communities.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makeService = (entryAttrs) => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () =>
			node('iq', { type: 'result' }, [
				node('membership_approval_requests', {}, [node('membership_approval_request', entryAttrs)])
			])
	}
	return new CommunitiesService(port, new TypedBus())
}

test('item 4: an overlong attribute name is not copied into the host record', async () => {
	const longName = 'x'.repeat(100_000)
	const service = makeService({ jid: '628111@s.whatsapp.net', [longName]: 'value' })
	const records = await service.communityRequestParticipantsList(GROUP)
	assert.equal(records.length, 1)
	assert.equal(records[0].jid, '628111@s.whatsapp.net')
	assert.ok(Object.keys(records[0]).every((key) => key.length <= 256), 'no host record key exceeds the identifier cap')
	service.dispose()
})

test('item 4: a control/bidi-bearing attribute name is not copied', async () => {
	const service = makeService({ jid: '628111@s.whatsapp.net', ['bad\u202ename']: 'value', ['bel\u0007name']: 'value' })
	const records = await service.communityRequestParticipantsList(GROUP)
	assert.equal(records.length, 1)
	assert.deepEqual(Object.keys(records[0]), ['jid'])
	service.dispose()
})

test('item 4 control: ordinary attribute names copy whole', async () => {
	const service = makeService({ jid: '628111@s.whatsapp.net', name: 'Peminta', t: '1700000000' })
	const records = await service.communityRequestParticipantsList(GROUP)
	assert.deepEqual(records, [{ jid: '628111@s.whatsapp.net', name: 'Peminta', t: '1700000000' }])
	service.dispose()
})
