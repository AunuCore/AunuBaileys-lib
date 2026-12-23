// fix326-b5-tctoken-attach-validator-domain.test.mjs — batch 3.0.26 B5
// item 26 (HB-1069 addendum 5): the attach validators accepted
// any tc-token timestamp under the 2100 ceiling — a far-future
// or long-expired token a custom port answered attached
// although the load guard would never read it back. Trials
// fail without the fix; controls pin a live token attaching.
// (The messages.ts twin adopts the same helper under the
// coordinator: messages.ts is outside this cluster's files.)

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const USER = '628111@s.whatsapp.net'
const nowSeconds = () => Math.floor(Date.now() / 1000)
const tokenNode = (t) => ({ tag: 'tctoken', attrs: { t: String(t) }, content: new Uint8Array([1, 2, 3]) })

const makeContacts = (t) => {
	const sent = []
	const port = {
		query: async (stanza) => {
			sent.push(stanza)
			return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'picture', attrs: { url: 'https://mmg.whatsapp.net/y' } }] }
		},
		sendNode: () => {},
		onNode: () => () => {},
		creds: () => ({ me: { id: '628999@s.whatsapp.net' } }),
		buildTcTokenNode: async () => tokenNode(t)
	}
	const contacts = new ContactsService(port, new TypedBus())
	const attached = () => {
		const picture = sent[0]?.content?.find((child) => child.tag === 'picture')
		return Array.isArray(picture?.content) && picture.content.some((child) => child.tag === 'tctoken')
	}
	return { contacts, attached }
}

test('item 26: a year-2100 token does not attach to the picture query', async () => {
	const { contacts, attached } = makeContacts(4_102_444_800)
	assert.equal(await contacts.profilePictureUrl(USER), 'https://mmg.whatsapp.net/y')
	assert.equal(attached(), false, 'the far-future token is refused at the attach boundary')
	contacts.dispose()
})

test('item 26: an expired 1970 token does not attach to the picture query', async () => {
	const { contacts, attached } = makeContacts(1000)
	assert.equal(await contacts.profilePictureUrl(USER), 'https://mmg.whatsapp.net/y')
	assert.equal(attached(), false, 'the expired token is refused')
	contacts.dispose()
})

test('item 26: a token two buckets into the future does not attach', async () => {
	const { contacts, attached } = makeContacts(nowSeconds() + 2 * 604_800)
	assert.equal(await contacts.profilePictureUrl(USER), 'https://mmg.whatsapp.net/y')
	assert.equal(attached(), false, 'beyond the one-bucket skew allowance')
	contacts.dispose()
})

test('item 26 control: a live token still attaches to the picture query', async () => {
	const { contacts, attached } = makeContacts(nowSeconds())
	assert.equal(await contacts.profilePictureUrl(USER), 'https://mmg.whatsapp.net/y')
	assert.equal(attached(), true, 'a token inside the live window attaches')
	contacts.dispose()
})

const makePresence = (t) => {
	const sent = []
	const port = {
		onNode: () => () => {},
		sendNode: (stanza) => { sent.push(stanza) }, // fix2030: void ack (push number is a refused primitive ack)
		creds: () => ({ me: { id: '628999@s.whatsapp.net' } }),
		buildTcTokenNode: async () => tokenNode(t)
	}
	const presence = new PresenceService(port, new TypedBus())
	const attached = () => JSON.stringify(sent).includes('tctoken')
	return { presence, attached }
}

test('item 26: a far-future token does not attach to a chatstate', async () => {
	const { presence, attached } = makePresence(4_102_444_800)
	await presence.sendPresenceUpdate('composing', USER)
	assert.equal(attached(), false, 'the presence attach takes the load guard domain')
	presence.dispose()
})

test('item 26 control: a live token still attaches to a chatstate', async () => {
	const { presence, attached } = makePresence(nowSeconds())
	await presence.sendPresenceUpdate('composing', USER)
	assert.equal(attached(), true)
	presence.dispose()
})
