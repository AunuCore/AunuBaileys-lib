// fix325-g1-outcome-spaced-bare-phone.test.mjs — batch 3.0.25 G1
// item 162 (HB-849 addendum 27): the group outcome gate dropped a spaced bare phone_number pairing — a LID answer with an explicit verdict read as missing
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makeService = (entryAttrs) => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => node('iq', { type: 'result' }, [node('add', {}, [node('participant', entryAttrs)])])
	}
	return new GroupsService(port, new TypedBus())
}

test('item 162: a LID answer pairing through a spaced bare phone earns its verdict', async () => {
	const groups = makeService({ jid: '628999@lid', phone_number: '+62 811-111' })
	const outcomes = await groups.participantsUpdate(GROUP, ['62811111@s.whatsapp.net'], 'add')
	assert.deepEqual(outcomes, [{ jid: '62811111@s.whatsapp.net', status: '200' }])
	groups.dispose()
})

test('item 162 control: an unspaced pairing earns the same verdict', async () => {
	const groups = makeService({ jid: '628999@lid', phone_number: '62811111' })
	const outcomes = await groups.participantsUpdate(GROUP, ['62811111@s.whatsapp.net'], 'add')
	assert.deepEqual(outcomes, [{ jid: '62811111@s.whatsapp.net', status: '200' }])
	groups.dispose()
})

test('item 162 control: an answer naming nobody requested still reads missing', async () => {
	const groups = makeService({ jid: '628999@lid', phone_number: '+62 822-222' })
	const outcomes = await groups.participantsUpdate(GROUP, ['62811111@s.whatsapp.net'], 'add')
	assert.deepEqual(outcomes, [{ jid: '62811111@s.whatsapp.net', status: 'missing' }])
	groups.dispose()
})
