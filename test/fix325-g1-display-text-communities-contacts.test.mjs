// fix325-g1-display-text-communities-contacts.test.mjs — batch 3.0.25 G1
// item 35 (HB-1018 addendum 99): the display-text alphabet was not applied in communities + contacts — U+202E/C0 subjects, statuses and verified names surfaced and departed verbatim
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { CommunitiesService, parseCommunityNode } from '../dist/esm/services/communities.js'
import { ContactsService } from '../dist/esm/services/contacts.js'

const GROUP = '120363000000000111@g.us'
const USER = '628111@s.whatsapp.net'
const hasCode = (code) => (err) => err && err.code === code
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

test('item 35: a bidi/control community subject counts as absent inbound', () => {
	const metadata = parseCommunityNode(node('community', { id: '120363000000000111', subject: 'Bad\u202eName\u0007' }, [node('parent', {})]))
	assert.equal(metadata.subject, '', 'the spoofing subject states nothing')
	const clean = parseCommunityNode(node('community', { id: '120363000000000111', subject: 'Komunitas Bersih' }, [node('parent', {})]))
	assert.equal(clean.subject, 'Komunitas Bersih', 'control: a clean subject surfaces')
})

test('item 35: a bidi/control subject refuses outbound with no query', async () => {
	let queries = 0
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => {
			queries += 1
			return node('iq', { type: 'result' }, [])
		}
	}
	const communities = new CommunitiesService(port, new TypedBus())
	await assert.rejects(() => communities.communityCreate('Bad\u202eName\u0007'), hasCode('service/invalid-request'))
	await assert.rejects(() => communities.communityUpdateSubject(GROUP, 'Bad\u202eName'), hasCode('service/invalid-request'))
	await assert.rejects(() => communities.communityCreate('Bersih', 'Deskripsi\u202e jahat'), hasCode('service/invalid-request'))
	assert.equal(queries, 0, 'no stanza departs')
	communities.dispose()
})

const makeContacts = (userChildren) => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => node('iq', { type: 'result' }, [node('usync', {}, [node('list', {}, [node('user', { jid: USER }, userChildren)])])])
	}
	return new ContactsService(port, new TypedBus(), { applyPatch: async () => {} })
}

test('item 35: a bidi/control or whitespace-only status reads as no status', async () => {
	const bad = makeContacts([node('status', {}, 'Hi\u202ethere\u0007')])
	assert.equal((await bad.fetchStatus(USER)).status, null)
	const blank = makeContacts([node('status', {}, '   ')])
	assert.equal((await blank.fetchStatus(USER)).status, null)
	const clean = makeContacts([node('status', {}, 'Halo dunia')])
	assert.equal((await clean.fetchStatus(USER)).status, 'Halo dunia', 'control: a clean status surfaces')
})

test('item 35: a bidi verified name is omitted from business info', async () => {
	const contacts = makeContacts([node('business', {}, [node('verified_name', {}, 'Biz\u202eName'), node('profile', { tag: 'toko' })])])
	const info = await contacts.fetchBusinessInfo(USER)
	assert.equal(info.verifiedName, undefined)
	assert.equal(info.profileTag, 'toko', 'control: a clean profile tag surfaces')
	const clean = makeContacts([node('business', {}, [node('verified_name', {}, 'Toko Bersih')])])
	assert.equal((await clean.fetchBusinessInfo(USER)).verifiedName, 'Toko Bersih')
})

test('item 35: a bidi contact name refuses before any patch', async () => {
	let patches = 0
	const port = { onNode: () => () => {}, sendNode: () => {}, query: async () => node('iq', { type: 'result' }, []) }
	const contacts = new ContactsService(port, new TypedBus(), {
		applyPatch: async () => {
			patches += 1
		}
	})
	await assert.rejects(() => contacts.addOrEditContact(USER, { fullName: 'Bad\u202eName' }), hasCode('service/invalid-request'))
	assert.equal(patches, 0)
	contacts.dispose()
})
