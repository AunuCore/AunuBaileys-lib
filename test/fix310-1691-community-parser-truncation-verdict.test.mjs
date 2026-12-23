// fix310-1691-community-parser-truncation-verdict.test.mjs
// — HB-897 addendum 17 (batch 3.1.0 G3 item 23): the
// community parser's budget stop judged only the
// roster, publishing fabricated field defaults, and
// its settled-fields break never judged the roster
// against the stated size, publishing a partial roster
// as complete. The stop now continues as a bounded
// field-only scan with a two-proof verdict (mirrors
// the group parser fix1558). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService, parseCommunityNode } from '../dist/esm/services/communities.js'

const X = '120363000000000001@g.us'
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)
const junk = (count) => Array.from({ length: count }, () => node('junk'))
const participant = (n) => node('participant', { jid: `628${100000 + n}@s.whatsapp.net` })

test('fix1691: fields behind the budget stop settle instead of fabricating defaults', () => {
	const parsed = parseCommunityNode(
		node('community', { id: X.split('@')[0], subject: 'S', size: '1' }, [
			participant(1),
			...junk(8200),
			node('announcement'),
			node('member_add_mode', {}, 'all_member_add')
		])
	)
	assert.equal(parsed.announce, true, 'the stated announcement behind the junk is read')
	assert.equal(parsed.memberAddMode, 'all_member', 'the stated member-add mode behind the junk is read')
})

test('fix1691: a partial roster past the budget stop is withheld from the bulk emit', async () => {
	const fields = [
		node('announcement'),
		node('locked'),
		node('membership_approval_mode', {}, [node('community_join', { state: 'on' })]),
		node('parent'),
		node('default_sub_community'),
		node('description', { id: 'd1' }, [node('body', {}, 'desc')]),
		node('member_add_mode', {}, 'admin_add'),
		node('ephemeral', { expiration: '86400' }),
		node('linked_parent', { jid: '120363000000000002@g.us' }),
		node('addressing_mode', {}, 'pn')
	]
	const participants = Array.from({ length: 1024 }, (_, i) => participant(i + 1))
	const communityNodeB = node('community', { id: X.split('@')[0], subject: 'S', size: '2000' }, [
		...fields,
		...participants,
		...junk(8200),
		participant(5000)
	])
	const port = {
		async query() {
			return iqResult([node('communities', {}, [communityNodeB])])
		},
		sendNode() {},
		onNode() { return () => {} },
		state() { return 'registered' },
		creds() { return undefined }
	}
	const bus = new TypedBus()
	let emitParticipants = -1
	bus.on('groups.update', (payload) => {
		const record = payload.groups.find((entry) => entry.id === X)
		if (record && Array.isArray(record.participants)) emitParticipants = record.participants.length
	})
	const communities = new CommunitiesService(port, bus)
	communities.start()
	const bulkData = await communities.communityFetchAllParticipating()
	assert.equal(bulkData[X]?.participants.length, 1024, 'the return keeps the best answer')
	assert.equal(bulkData[X]?.size, 2000)
	assert.equal(emitParticipants, -1, 'the partial roster is withheld from the emit as truncated')
	communities.dispose()
})
