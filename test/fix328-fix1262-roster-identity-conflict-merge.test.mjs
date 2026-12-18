// fix328-fix1262-roster-identity-conflict-merge.test.mjs
// HB-795 add.71: two distinct PN participants claiming
// the same LID merged into one roster slot — the second
// member vanished and its admin landed on the first.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { parseCommunityNode } from '../dist/esm/services/communities.js'
import { parseGroupNode } from '../dist/esm/services/groups.js'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const G = '120363111111111111@g.us'
const p = (attrs) => ({ tag: 'participant', attrs })
const groupNode = (parts) => ({ tag: 'group', attrs: { id: G, subject: 'Grup Uji' }, content: parts })

test('fix1262 control: a legitimate cross-form pair stays one participant', () => {
	const meta = parseGroupNode(groupNode([
		p({ jid: '628111@s.whatsapp.net', lid: '999111@lid' }),
		p({ jid: '999111@lid', phone_number: '628111@s.whatsapp.net' })
	]))
	assert.equal(meta.participants.length, 1)
	assert.equal(meta.size, 1)
})

test('fix1262 control: two distinct PN participants stay two', () => {
	const meta = parseGroupNode(groupNode([
		p({ jid: '628111@s.whatsapp.net' }),
		p({ jid: '628222@s.whatsapp.net' })
	]))
	assert.equal(meta.participants.length, 2)
	assert.equal(meta.size, 2)
})

test('fix1262: a second PN claiming the same LID stands alone with its own admin', () => {
	const meta = parseGroupNode(groupNode([
		p({ jid: '628111@s.whatsapp.net', lid: '999111@lid' }),
		p({ jid: '628222@s.whatsapp.net', lid: '999111@lid', type: 'admin' })
	]))
	assert.equal(meta.participants.length, 2)
	assert.equal(meta.size, 2)
	const first = meta.participants.find((x) => x.id === '628111@s.whatsapp.net')
	const second = meta.participants.find((x) => x.id === '628222@s.whatsapp.net')
	assert.ok(second !== undefined)
	assert.equal(first.admin, undefined)
	assert.equal(second.admin, 'admin')
	assert.equal(second.lid, undefined)
	assert.equal(first.lid, '999111@lid')
})

test('fix1262: the community roster mirror stands the conflicting entry alone', () => {
	const meta = parseCommunityNode({
		tag: 'community',
		attrs: { id: G, subject: 'Komunitas Uji' },
		content: [
			p({ jid: '628111@s.whatsapp.net', lid: '999111@lid' }),
			p({ jid: '628222@s.whatsapp.net', lid: '999111@lid', type: 'admin' })
		]
	})
	assert.equal(meta.participants.length, 2)
	assert.equal(meta.participants[0].admin, undefined)
	assert.ok(meta.participants.some((x) => x.id === '628222@s.whatsapp.net' && x.admin === 'admin'))
})
