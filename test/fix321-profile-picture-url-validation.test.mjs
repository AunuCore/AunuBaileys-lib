// fix321-profile-picture-url-validation.test.mjs — batch 3.0.21 item 78
// HB-878 addendum 23: profilePictureUrl returned the server's url
// verbatim — http, a foreign host, and a 100k locator all reached
// the host to fetch. Candidates now pass the media locator
// predicate (https, allowlisted media host, locator length cap, no
// userinfo/port/control); a candidate that fails is skipped like a
// url-less picture (HB-609 addendum 58 discipline).

import assert from 'node:assert/strict'
import test from 'node:test'

import { ContactsService } from '../dist/esm/services/contacts.js'

const iqResult = (content) => ({ tag: 'iq', attrs: { type: 'result' }, content })
const picture = (url) => ({ tag: 'picture', attrs: url === undefined ? {} : { url } })

const makeContacts = (pictures) => {
	const port = {
		async query() {
			return iqResult(pictures)
		},
		sendNode: () => {},
		onNode: () => () => {},
		state: () => 'open',
		creds: () => undefined,
		signal: undefined,
		identity: undefined
	}
	return new ContactsService(port)
}

const VALID = 'https://mmg.whatsapp.net/v/t61.24694-24/pic.jpg'

test('HB-878 add. 23: an http foreign-host url is not returned', async () => {
	const contacts = makeContacts([picture('http://evil.example.test/x.jpg')])
	assert.equal(await contacts.profilePictureUrl('628111@s.whatsapp.net'), undefined)
})

test('HB-878 add. 23: an overlong url is not returned', async () => {
	const contacts = makeContacts([picture(`https://mmg.whatsapp.net/${'x'.repeat(100_000)}`)])
	assert.equal(await contacts.profilePictureUrl('628111@s.whatsapp.net'), undefined)
})

test('HB-878 add. 23: userinfo, a non-default port, and control bytes are refused', async () => {
	for (const bad of [
		'https://user:mmg.whatsapp.net@evil.example.test/x.jpg',
		'https://mmg.whatsapp.net:8443/x.jpg',
		'https://mmg.whatsapp.net/x\u0007.jpg',
		'https://evilwhatsapp.net/x.jpg'
	]) {
		const contacts = makeContacts([picture(bad)])
		assert.equal(await contacts.profilePictureUrl('628111@s.whatsapp.net'), undefined, bad)
	}
})

test('HB-878 add. 23: a failing candidate does not shadow a valid one behind it', async () => {
	const contacts = makeContacts([picture('http://evil.example.test/x.jpg'), picture(VALID)])
	assert.equal(await contacts.profilePictureUrl('628111@s.whatsapp.net'), VALID)
})

test('HB-878 add. 23: a valid media url still returns verbatim (control)', async () => {
	const contacts = makeContacts([picture(VALID)])
	assert.equal(await contacts.profilePictureUrl('628111@s.whatsapp.net'), VALID)
	const empty = makeContacts([picture(undefined)])
	assert.equal(await empty.profilePictureUrl('628111@s.whatsapp.net'), undefined)
})
