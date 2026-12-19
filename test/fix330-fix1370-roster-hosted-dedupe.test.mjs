// fix330-fix1370 — HB-795 addendum 77 (batch 3.0.30 item 3):
// roster dedupe keyed on the verbatim server, so one person
// stated plain and hosted rostered twice, the hosted copy's
// admin flag stranded in the second slot, and notifications
// emitted the same person twice. Dedupe keys now fold the
// hosted class (class+userpart); the first stated form stays
// the emitted id and the hosted copy completes it.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { parseCommunityNode } from '../dist/esm/services/communities.js'
import { parseGroupNode } from '../dist/esm/services/groups.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))
const groupWith = (children) => node('group', { id: '120363000000000111', subject: 'Grup' }, children)
const communityWith = (children) => node('community', { id: '120363000000000222', subject: 'Komunitas' }, [node('parent', {}), ...children])

test('fix1370: a plain then hosted roster entry is one participant carrying the hosted admin flag', () => {
	const metadata = parseGroupNode(
		groupWith([
			node('participant', { jid: '628111@s.whatsapp.net' }),
			node('participant', { jid: '628111@hosted', type: 'admin' })
		])
	)
	assert.equal(metadata.participants.length, 1, 'one person in plain and hosted spellings is one participant')
	assert.equal(metadata.participants[0].id, '628111@s.whatsapp.net', 'the first stated form stays the id')
	assert.equal(metadata.participants[0].admin, 'admin', 'the hosted copy completes the first copy')
	assert.equal(metadata.size, 1)
})

test('fix1370: a hosted-first entry keeps the hosted id and absorbs the plain copy', () => {
	const metadata = parseGroupNode(
		groupWith([
			node('participant', { jid: '628111@hosted' }),
			node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' })
		])
	)
	assert.equal(metadata.participants.length, 1)
	assert.equal(metadata.participants[0].id, '628111@hosted', 'the first stated form stays the id')
	assert.equal(metadata.participants[0].admin, 'superadmin')
})

test('fix1370: the LID and hosted.lid spellings are one participant', () => {
	const metadata = parseGroupNode(
		groupWith([
			node('participant', { jid: '628999@lid' }),
			node('participant', { jid: '628999@hosted.lid', type: 'admin' })
		])
	)
	assert.equal(metadata.participants.length, 1)
	assert.equal(metadata.participants[0].id, '628999@lid')
	assert.equal(metadata.participants[0].admin, 'admin')
})

test('fix1370: the community roster folds the hosted class the same way', () => {
	const metadata = parseCommunityNode(
		communityWith([
			node('participant', { jid: '628111@s.whatsapp.net' }),
			node('participant', { jid: '628111@hosted', type: 'admin' })
		])
	)
	assert.equal(metadata.participants.length, 1)
	assert.equal(metadata.participants[0].admin, 'admin')
	assert.equal(metadata.size, 1)
})

test('fix1370: a notification naming one person plain and hosted emits once', async () => {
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
		node('notification', { type: 'w:gp2', from: GROUP, id: 'N1370', t: '1700000002' }, [
			node('add', {}, [
				node('participant', { jid: '628111@s.whatsapp.net' }),
				node('participant', { jid: '628111@hosted' })
			])
		])
	)
	await tick()
	assert.equal(updates.length, 1)
	assert.deepEqual(updates[0].participants, ['628111@s.whatsapp.net'], 'one person in two spellings emits once, first form')
	service.dispose()
})

test('fix1370 control: an exact same-spelling duplicate keeps the first admin verdict whole', () => {
	const metadata = parseGroupNode(
		groupWith([
			node('participant', { jid: '628111@s.whatsapp.net' }),
			node('participant', { jid: '628111@s.whatsapp.net', type: 'admin' })
		])
	)
	assert.equal(metadata.participants.length, 1)
	assert.equal(metadata.participants[0].admin, undefined, 'an exact duplicate is not a cross-form completion')
})

test('fix1370 control: distinct users and the PN/LID cross-form still roster as before', () => {
	const metadata = parseGroupNode(
		groupWith([
			node('participant', { jid: '628111@s.whatsapp.net' }),
			node('participant', { jid: '628222@hosted' }),
			node('participant', { jid: '628999@lid', phone_number: '628333@s.whatsapp.net' }),
			node('participant', { jid: '628333@hosted' })
		])
	)
	assert.deepEqual(
		metadata.participants.map((participant) => participant.id),
		['628111@s.whatsapp.net', '628222@hosted', '628999@lid'],
		'distinct users stay distinct; the PN/LID pairing still dedupes cross-form'
	)
})
