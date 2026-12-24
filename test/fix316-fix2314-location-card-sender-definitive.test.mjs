// fix2314 (HB-975 addendum 106): a lawful location-card
// sender object or send function carrying definitive
// failure fields was accepted and the card sent. It now
// refuses location-card-no-sender before any send. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { sendLocationButtonCard } from '../dist/esm/services/relay-extras.js'

const PEER = '628111@s.whatsapp.net'
const SPEC = { latitude: -6.2, longitude: 106.8, name: 'Jakarta' }
const withFields = (value, fields) => Object.assign(value, fields)

test('fix2314 control: a lawful sender sends the card', async () => {
	let sends = 0
	const built = await sendLocationButtonCard({ send: async () => { sends += 1; return { id: 'L1' } } }, PEER, { ...SPEC })
	assert.ok(built.cardBytes.length > 0)
	assert.equal(sends, 2)
})

test('fix2314: a sender object with an error field refuses location-card-no-sender', async () => {
	let sends = 0
	const sender = withFields({ send: async () => { sends += 1 } }, { error: 'sender read failed' })
	await assert.rejects(
		sendLocationButtonCard(sender, PEER, { ...SPEC }),
		(err) => err.code === 'service/location-card-no-sender'
	)
	assert.equal(sends, 0)
})

test('fix2314: a send function with acknowledged false refuses location-card-no-sender', async () => {
	let sends = 0
	const send = withFields(async () => { sends += 1 }, { acknowledged: false })
	await assert.rejects(
		sendLocationButtonCard({ send }, PEER, { ...SPEC }),
		(err) => err.code === 'service/location-card-no-sender'
	)
	assert.equal(sends, 0)
})
