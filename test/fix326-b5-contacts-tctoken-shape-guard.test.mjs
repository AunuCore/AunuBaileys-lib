// fix326-b5-contacts-tctoken-shape-guard.test.mjs — batch 3.0.26 B5
// item 80 (HB-1004 addendum 310): the contacts tc-token shape
// judgement ran unguarded — a throwing tag getter and a null
// `me` rejected the picture query raw, although its contract
// degrades every token failure to the plain query. Trials
// fail without the fix; controls pin the healthy degrade.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ContactsService } from '../dist/esm/services/contacts.js'

const USER = '628111@s.whatsapp.net'
const URL = 'https://mmg.whatsapp.net/y'

const makeContacts = ({ creds, buildTcTokenNode }) => {
	let queries = 0
	const port = {
		query: async () => {
			queries += 1
			return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'picture', attrs: { url: URL } }] }
		},
		sendNode: () => {},
		onNode: () => () => {},
		creds,
		buildTcTokenNode
	}
	return { contacts: new ContactsService(port, new TypedBus()), queries: () => queries }
}

test('item 80: a token node with a throwing tag getter degrades to the plain query', async () => {
	const hostile = {}
	Object.defineProperty(hostile, 'tag', {
		enumerable: true,
		get() {
			throw new Error('tag boom')
		}
	})
	const { contacts, queries } = makeContacts({
		creds: () => ({ me: { id: '628999@s.whatsapp.net' } }),
		buildTcTokenNode: async () => hostile
	})
	assert.equal(await contacts.profilePictureUrl(USER), URL, 'the picture query resolves without the token')
	assert.equal(queries(), 1, 'the plain query still departed')
	contacts.dispose()
})

test('item 80: a null me degrades instead of rejecting raw', async () => {
	const { contacts, queries } = makeContacts({
		creds: () => ({ me: null }),
		buildTcTokenNode: async () => ({ tag: 'tctoken', attrs: { t: String(Math.floor(Date.now() / 1000)) }, content: new Uint8Array([1]) })
	})
	assert.equal(await contacts.profilePictureUrl(USER), URL)
	assert.equal(queries(), 1)
	contacts.dispose()
})

test('item 80 control: a healthy token node still rides the picture query', async () => {
	const sent = []
	const port = {
		query: async (stanza) => {
			sent.push(stanza)
			return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'picture', attrs: { url: URL } }] }
		},
		sendNode: () => {},
		onNode: () => () => {},
		creds: () => ({ me: { id: '628999@s.whatsapp.net' } }),
		buildTcTokenNode: async () => ({ tag: 'tctoken', attrs: { t: String(Math.floor(Date.now() / 1000)) }, content: new Uint8Array([1]) })
	}
	const contacts = new ContactsService(port, new TypedBus())
	assert.equal(await contacts.profilePictureUrl(USER), URL)
	const picture = sent[0]?.content?.find((child) => child.tag === 'picture')
	assert.ok(picture?.content?.some((child) => child.tag === 'tctoken'), 'the live token attaches')
	contacts.dispose()
})
