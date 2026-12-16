// fix325-g1b-hostedlid-pairing-guard.test.mjs — batch 3.0.25 G1b
// item 264 (HB-849 addendum 30): pairing guards judged LID class by the '@lid' suffix — a @hosted.lid primary read as PN, so its legitimate PN pairing was dropped and a foreign LID pairing was accepted as its own
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { parseCommunityNode } from '../dist/esm/services/communities.js'
import { parseGroupNode } from '../dist/esm/services/groups.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const groupWith = (attrs, children) => node('group', { id: '120363000000000111', subject: 'Grup', ...attrs }, children)
const communityWith = (attrs, children) => node('community', { id: '120363000000000222', subject: 'Komunitas', ...attrs }, [node('parent', {}), ...children])

test('item 264: a hosted-LID roster primary keeps its PN pairing and dedupes cross-form', () => {
	const metadata = parseGroupNode(
		groupWith({ size: '2' }, [
			node('participant', { jid: '628999@hosted.lid', phone_number: '628999@s.whatsapp.net' }),
			node('participant', { jid: '628999@s.whatsapp.net' })
		])
	)
	assert.equal(metadata.participants.length, 1, 'one person in hosted-LID and PN forms is one participant')
	assert.equal(metadata.participants[0].id, '628999@hosted.lid')
	assert.equal(metadata.participants[0].phoneNumber, '628999@s.whatsapp.net')
})

test('item 264: a foreign LID pairing on a hosted-LID primary suppresses nobody', () => {
	const metadata = parseGroupNode(
		groupWith({ size: '2' }, [
			node('participant', { jid: '628999@hosted.lid', lid: '628555@lid' }),
			node('participant', { jid: '628555@lid' })
		])
	)
	assert.deepEqual(
		metadata.participants.map((participant) => participant.id),
		['628999@hosted.lid', '628555@lid'],
		'the ghost pairing is omitted and the legitimate 555 entry stands'
	)
	assert.equal(metadata.participants[0].lid, undefined)
})

test('item 264: the community roster judges the hosted-LID class the same way', () => {
	const metadata = parseCommunityNode(
		communityWith({ size: '2' }, [
			node('participant', { jid: '628999@hosted.lid', phone_number: '628999@s.whatsapp.net' }),
			node('participant', { jid: '628999@s.whatsapp.net' })
		])
	)
	assert.equal(metadata.participants.length, 1)
	assert.equal(metadata.participants[0].phoneNumber, '628999@s.whatsapp.net')
})

test('item 264: a hosted-LID owner and subject author keep their PN pairings', () => {
	const metadata = parseGroupNode(
		groupWith({ creator: '628999@hosted.lid', creator_pn: '628999@s.whatsapp.net', s_o: '628111@hosted.lid', s_o_pn: '628111@s.whatsapp.net' }, [])
	)
	assert.equal(metadata.owner, '628999@hosted.lid')
	assert.equal(metadata.ownerPn, '628999@s.whatsapp.net')
	assert.equal(metadata.subjectAuthor, '628111@hosted.lid')
	assert.equal(metadata.subjectAuthorPn, '628111@s.whatsapp.net')
})

test('item 264: the community owner pairing survives a hosted-LID creator', () => {
	const metadata = parseCommunityNode(communityWith({ creator: '628999@hosted.lid', creator_pn: '628999@s.whatsapp.net' }, []))
	assert.equal(metadata.ownerPn, '628999@s.whatsapp.net')
})

test('item 264: a hosted-LID notification participant dedupes with its PN form', async () => {
	const handlers = new Map()
	const port = {
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode: () => {}
	}
	const bus = new TypedBus()
	const updates = []
	bus.on('group-participants.update', (payload) => updates.push(payload))
	const service = new NotificationsService(port, bus)
	service.start()
	handlers.get('notification')?.(
		node('notification', { type: 'w:gp2', from: GROUP, id: 'N264', t: '1700000002' }, [
			node('add', {}, [
				node('participant', { jid: '628999@hosted.lid', phone_number: '628999@s.whatsapp.net' }),
				node('participant', { jid: '628999@s.whatsapp.net' })
			])
		])
	)
	await tick()
	assert.equal(updates.length, 1)
	assert.deepEqual(updates[0].participants, ['628999@hosted.lid'], 'one person in two forms emits once')
	service.dispose()
})

test('item 264 control: a plain @lid primary keeps the recorded pairing judgement', () => {
	const metadata = parseGroupNode(
		groupWith({ size: '2' }, [
			node('participant', { jid: '628999@lid', phone_number: '628999@s.whatsapp.net' }),
			node('participant', { jid: '628999@s.whatsapp.net' })
		])
	)
	assert.equal(metadata.participants.length, 1)
	assert.equal(metadata.participants[0].phoneNumber, '628999@s.whatsapp.net')
})

test('item 264 control: a same-class pairing naming another userpart is still omitted', () => {
	const metadata = parseGroupNode(
		groupWith({ size: '1', creator: '628111@s.whatsapp.net', creator_pn: '628222@s.whatsapp.net' }, [
			node('participant', { jid: '628111@s.whatsapp.net', phone_number: '628222@s.whatsapp.net' })
		])
	)
	assert.equal(metadata.ownerPn, undefined, 'a PN owner paired with another PN names someone else')
	assert.equal(metadata.participants[0].phoneNumber, undefined)
})
