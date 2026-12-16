// fix325-g1-approval-record-display-alphabet.test.mjs — batch 3.0.25 G1
// item 207 (HB-1018 addendum 103): approval-request attribute values were copied verbatim — U+202E and C0 controls rode into the host record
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

test('item 207: a bidi/control-bearing attribute value is omitted', async () => {
	const service = makeService({ jid: '628111@s.whatsapp.net', name: 'Bad\u202eName\u0007' })
	const records = await service.communityRequestParticipantsList(GROUP)
	assert.equal(records.length, 1)
	assert.equal(records[0].name, undefined, 'the spoofing name states nothing')
	assert.equal(records[0].jid, '628111@s.whatsapp.net')
	service.dispose()
})

test('item 207 control: a clean attribute value copies', async () => {
	const service = makeService({ jid: '628111@s.whatsapp.net', name: 'Nama Bersih' })
	const records = await service.communityRequestParticipantsList(GROUP)
	assert.equal(records[0].name, 'Nama Bersih')
	service.dispose()
})
