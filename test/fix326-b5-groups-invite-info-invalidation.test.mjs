// fix326-b5-groups-invite-info-invalidation.test.mjs — batch 3.0.26 B5
// item 93 (HB-865 addendum 6): group getInviteInfo returned
// the fresher metadata without invalidating the cache, so
// the next metadata read kept serving the old subject.
// Trials fail without the fix; controls pin the refetch.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makeRig = () => {
	let subject = 'Original'
	let metadataQueries = 0
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async (stanza) => {
			const child = stanza.content?.[0]
			if (child?.tag === 'invite') {
				subject = 'Fresh'
			} else {
				metadataQueries += 1
			}

			return node('iq', { type: 'result' }, [
				node('group', { id: '120363000000000111', subject, creation: '1700000000', size: '1' }, [
					node('participant', { jid: '111@s.whatsapp.net', type: 'superadmin' })
				])
			])
		}
	}
	const groups = new GroupsService(port, new TypedBus())
	return { groups, metadataQueries: () => metadataQueries }
}

test('item 93: getInviteInfo invalidates the cached metadata it superseded', async () => {
	const { groups, metadataQueries } = makeRig()
	assert.equal((await groups.getGroupMetadata(GROUP)).subject, 'Original')
	const invite = await groups.getInviteInfo('AbCdEfGhIjKlMnOpQrStUv')
	assert.equal(invite.subject, 'Fresh')
	const after = await groups.getGroupMetadata(GROUP)
	assert.equal(after.subject, 'Fresh', 'the next read refetches instead of serving the stale subject')
	assert.equal(metadataQueries(), 2, 'the post-invite read went back to the wire')
	groups.dispose()
})
