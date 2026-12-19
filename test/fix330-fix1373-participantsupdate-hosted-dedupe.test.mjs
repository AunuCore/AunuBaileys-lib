// fix330-fix1373 — HB-795 addendum 78 (batch 3.0.30 item 6):
// the outbound participantsUpdate dedupe keyed on the
// verbatim server, so one participant listed plain and
// hosted departed twice in one stanza and spent the total
// cap on the twin. The request dedupe now folds the hosted
// class; the first stated form departs (the community
// mirror included).

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makePort = (answerJid) => {
	const queries = []
	return {
		queries,
		onNode: () => () => {},
		sendNode: () => {},
		query: async (queried) => {
			queries.push(queried)
			return node('iq', { type: 'result' }, [node('add', {}, [node('participant', { jid: answerJid })])])
		}
	}
}

const departedParticipants = (port) =>
	port.queries.flatMap((query) =>
		(query.content ?? []).flatMap((child) => (child.content ?? []).map((entry) => entry.attrs.jid))
	)

test('fix1373: one participant listed plain and hosted departs once', async () => {
	const port = makePort('628111@s.whatsapp.net')
	const groups = new GroupsService(port, new TypedBus())
	const outcomes = await groups.participantsUpdate(GROUP, ['628111@s.whatsapp.net', '628111@hosted'], 'add')
	assert.deepEqual(departedParticipants(port), ['628111@s.whatsapp.net'], 'the twin does not depart twice')
	assert.deepEqual(outcomes, [{ jid: '628111@s.whatsapp.net', status: '200' }])
	groups.dispose()
})

test('fix1373: the hosted-first listing departs in its first stated form', async () => {
	const port = makePort('628111@hosted')
	const groups = new GroupsService(port, new TypedBus())
	const outcomes = await groups.participantsUpdate(GROUP, ['628111@hosted', '628111@s.whatsapp.net'], 'add')
	assert.deepEqual(departedParticipants(port), ['628111@hosted'])
	assert.deepEqual(outcomes, [{ jid: '628111@hosted', status: '200' }])
	groups.dispose()
})

test('fix1373: the LID spellings dedupe the same way', async () => {
	const port = makePort('628999@lid')
	const groups = new GroupsService(port, new TypedBus())
	await groups.participantsUpdate(GROUP, ['628999@lid', '628999@hosted.lid', '628999:4@hosted.lid'], 'add')
	assert.deepEqual(departedParticipants(port), ['628999@lid'])
	groups.dispose()
})

test('fix1373: the community participants update folds the same way', async () => {
	const port = makePort('628111@hosted')
	const communities = new CommunitiesService(port, new TypedBus())
	const outcomes = await communities.communityParticipantsUpdate(GROUP, ['628111@s.whatsapp.net', '628111@hosted'], 'add')
	assert.deepEqual(departedParticipants(port), ['628111@s.whatsapp.net'])
	assert.deepEqual(outcomes, [{ jid: '628111@s.whatsapp.net', status: '200' }])
	communities.dispose()
})

test('fix1373 control: distinct participants still depart, device twins still dedupe', async () => {
	const port = makePort('628222@s.whatsapp.net')
	const groups = new GroupsService(port, new TypedBus())
	await groups.participantsUpdate(GROUP, ['628111@s.whatsapp.net', '628222@hosted', '628222:7@s.whatsapp.net'], 'add')
	assert.deepEqual(departedParticipants(port), ['628111@s.whatsapp.net', '628222@hosted'])
	groups.dispose()
})
