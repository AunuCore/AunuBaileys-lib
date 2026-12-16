// fix325-g1-community-outcome-spaced-phone.test.mjs — batch 3.0.25 G1
// item 208 (HB-849 addendum 28): the community outcome gate dropped a spaced bare phone_number pairing — the mirror of the group fix372 site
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
		query: async () => node('iq', { type: 'result' }, [node('add', {}, [node('participant', entryAttrs)])])
	}
	return new CommunitiesService(port, new TypedBus())
}

test('item 208: a LID answer pairing through a spaced bare phone earns its verdict', async () => {
	const communities = makeService({ jid: '628999@lid', phone_number: '+62 811-1111' })
	const outcomes = await communities.communityParticipantsUpdate(GROUP, ['628111111@s.whatsapp.net'], 'add')
	assert.deepEqual(outcomes, [{ jid: '628111111@s.whatsapp.net', status: '200' }])
	communities.dispose()
})

test('item 208 control: an unspaced pairing earns the same verdict', async () => {
	const communities = makeService({ jid: '628999@lid', phone_number: '628111111' })
	const outcomes = await communities.communityParticipantsUpdate(GROUP, ['628111111@s.whatsapp.net'], 'add')
	assert.deepEqual(outcomes, [{ jid: '628111111@s.whatsapp.net', status: '200' }])
	communities.dispose()
})
