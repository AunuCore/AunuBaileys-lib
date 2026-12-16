// Fix 3.0.26 regression tests — HB-914 addendum 17 (item
// 105): the client's presence announce stripped only '@', so
// a creds-legal name the presence service refuses (a
// whitespace-only name, or one stripping to whitespace) rode
// the stanza as name=" " while PresenceService announced the
// same session unnamed. Both announce paths now take the one
// announced-name verdict (HB-914 addendum 11). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeClient, makeRig, registeredRaw, waitFor } from './helpers/fix326-b2-rig.mjs'

const presenceStanzas = (rig) => rig.receivedPlain.filter((node) => node.tag === 'presence')

const connectWithName = async (name) => {
	const rig = makeRig()
	const { client } = makeClient(rig, { initialCreds: registeredRaw({ me: { id: '628123456789@s.whatsapp.net', name } }) })
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	await waitFor(() => presenceStanzas(rig).length >= 1, 'the presence announce')
	return { rig, client }
}

test('HB-914 add. 17: a whitespace-only name announces unnamed', async () => {
	const { rig, client } = await connectWithName('   ')
	try {
		const [presence] = presenceStanzas(rig)
		assert.equal(presence.attrs.type, 'available')
		assert.equal(presence.attrs.name, undefined, 'a whitespace name is not announced')
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-914 add. 17: a name stripping to whitespace announces unnamed', async () => {
	const { rig, client } = await connectWithName('@ @')
	try {
		const [presence] = presenceStanzas(rig)
		assert.equal(presence.attrs.name, undefined)
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-914 add. 17: an ordinary name announces @-stripped', async () => {
	const { rig, client } = await connectWithName('Rig@User')
	try {
		const [presence] = presenceStanzas(rig)
		assert.equal(presence.attrs.name, 'RigUser')
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-914 add. 17: a name at the length cap still announces', async () => {
	const name = 'a'.repeat(1024)
	const { rig, client } = await connectWithName(name)
	try {
		const [presence] = presenceStanzas(rig)
		assert.equal(presence.attrs.name, name)
	} finally {
		await client.end().catch(() => {})
	}
})
