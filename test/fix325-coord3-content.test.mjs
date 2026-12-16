// Fix 3.0.25 COORD3 regression tests — run-2898 susulan
// items 288-291 (HB-1004 add. 300, HB-982 add. 141/142,
// HB-729 add. 26) at the public builder boundary. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOutgoing } from '../dist/esm/services/content.js'
import { buildMessageProto, buildSenderKeyDistributionProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const GROUP = '120363001@g.us'
const PEER = '628222@s.whatsapp.net'
const hasContentCode = (error) => typeof error?.code === 'string' && error.code.startsWith('content/')

test('HB-1004 add. 300 (item 288): throwing slot getters and ownKeys traps refuse with a content code', () => {
	assert.throws(
		() =>
			buildOutgoing({
				get image() {
					throw new Error('boom')
				}
			}),
		hasContentCode,
		'the slot getter refuses structured'
	)
	assert.throws(
		() =>
			buildMessageProto({
				get image() {
					throw new Error('boom')
				}
			}),
		hasContentCode
	)
	const ownKeysTrap = new Proxy(
		{ text: 'hi' },
		{
			ownKeys() {
				throw new Error('boom')
			}
		}
	)
	assert.throws(() => buildOutgoing(ownKeysTrap), hasContentCode, 'the ownKeys trap refuses structured')
	assert.throws(() => buildMessageProto(ownKeysTrap), hasContentCode)
	// Control: ordinary content still builds.
	assert.ok(buildOutgoing({ text: 'hi' }).protoBytes.length > 0)
	assert.ok(buildMessageProto({ text: 'hi' }).length > 0)
})

test('HB-982 add. 141 (item 289): address fields bind to their address domain at encode', () => {
	assert.throws(() => buildOutgoing({ groupInvite: { groupJid: 'bukan-jid', inviteCode: 'ABC123' } }), hasContentCode)
	assert.throws(() => buildOutgoing({ groupInvite: { groupJid: PEER, inviteCode: 'ABC123' } }), hasContentCode, 'a user address is not a group')
	assert.ok(buildOutgoing({ groupInvite: { groupJid: GROUP, inviteCode: 'ABC123' } }).protoBytes.length > 0)
	assert.throws(
		() => buildOutgoing({ product: { productId: 'p1', title: 'Barang', businessOwnerJid: 'bukan-jid' } }),
		hasContentCode
	)
	assert.ok(buildOutgoing({ product: { productId: 'p1', title: 'Barang', businessOwnerJid: PEER } }).protoBytes.length > 0)
	assert.throws(() => buildSenderKeyDistributionProto('bukan-jid', new Uint8Array([1, 2, 3])), hasContentCode)
	assert.ok(buildSenderKeyDistributionProto(GROUP, new Uint8Array([1, 2, 3])).length > 0)
})

test('HB-982 add. 141 (item 289): epoch fields bind to the wire epoch domain at encode', () => {
	const huge = 9007199254740991
	assert.throws(() => buildOutgoing({ scheduledCallCreation: { scheduledTimestampMs: huge } }), hasContentCode)
	assert.ok(buildOutgoing({ scheduledCallCreation: { scheduledTimestampMs: 1893456000000 } }).protoBytes.length > 0)
	assert.throws(() => buildOutgoing({ event: { name: 'Acara', startTime: huge } }), hasContentCode)
	assert.throws(() => buildOutgoing({ event: { name: 'Acara', startTime: 1893456000000, endTime: huge } }), hasContentCode)
	assert.ok(buildOutgoing({ event: { name: 'Acara', startTime: 1893456000000, endTime: 1893459600000 } }).protoBytes.length > 0)
	assert.throws(
		() => buildOutgoing({ groupInvite: { groupJid: GROUP, inviteCode: 'ABC123', inviteExpiration: huge } }),
		hasContentCode
	)
	assert.ok(
		buildOutgoing({ groupInvite: { groupJid: GROUP, inviteCode: 'ABC123', inviteExpiration: 1893456000 } }).protoBytes.length > 0
	)
})

test('HB-729 add. 26 (item 290): location facets without a slot in the chosen branch refuse by name', () => {
	assert.throws(
		() => buildOutgoing({ location: { latitude: 1, longitude: 2, live: true, name: 'NamaX' } }),
		(error) => hasContentCode(error) && error.message.includes('location.name')
	)
	assert.throws(
		() => buildOutgoing({ location: { latitude: 1, longitude: 2, live: true, address: 'AlamatY' } }),
		(error) => hasContentCode(error) && error.message.includes('location.address')
	)
	assert.throws(
		() => buildOutgoing({ location: { latitude: 1, longitude: 2, caption: 'Keterangan' } }),
		(error) => hasContentCode(error) && error.message.includes('location.caption')
	)
	// Controls: each branch keeps the facets it has slots for.
	const live = parseMessageProto(buildMessageProto({ location: { latitude: 1, longitude: 2, live: true, caption: 'Keterangan' } }))
	assert.equal(live.content.location.caption, 'Keterangan')
	const statik = parseMessageProto(buildMessageProto({ location: { latitude: 1, longitude: 2, name: 'NamaX', address: 'AlamatY' } }))
	assert.equal(statik.content.location.name, 'NamaX')
	assert.equal(statik.content.location.address, 'AlamatY')
})

test('HB-729 add. 26 (item 290): foreign keys beside the shape and inside the shape refuse by name', () => {
	assert.throws(
		() => buildOutgoing({ text: 'hi', captoin: 'x' }),
		(error) => hasContentCode(error) && error.message.includes('captoin')
	)
	assert.throws(
		() => buildOutgoing({ location: { latitude: 1, longitude: 2, nam: 'x' } }),
		(error) => hasContentCode(error) && error.message.includes('nam')
	)
	assert.ok(buildOutgoing({ text: 'hi' }).protoBytes.length > 0)
})

test('HB-982 add. 142 (item 291): the public builder caps total proto size with a content verdict', () => {
	const cards = []
	for (let i = 0; i < 256; i++) {
		cards.push({ bodyText: `kartu-${i}-`.padEnd(30000, 'x') })
	}

	assert.throws(() => buildOutgoing({ interactive: { cards } }), hasContentCode, 'the 7.7 MiB carousel refuses')
	assert.throws(() => buildMessageProto({ interactive: { cards } }), hasContentCode)
	// Control: a modest carousel still builds.
	assert.ok(buildOutgoing({ interactive: { cards: [{ bodyText: 'satu' }, { bodyText: 'dua' }] } }).protoBytes.length > 0)
})

test('HB-982 add. 142 (item 291): an oversized single string refuses as content, not session', () => {
	const hugeText = 'x'.repeat(11 * 1024 * 1024)
	assert.throws(
		() => buildOutgoing({ text: hugeText }),
		(error) => hasContentCode(error) && !error.code.startsWith('session/'),
		'the 11 MiB text refuses with a content code'
	)
	assert.throws(() => buildMessageProto({ text: hugeText }), hasContentCode)
	assert.throws(() => buildOutgoing({ extendedText: { text: hugeText } }), hasContentCode)
	assert.ok(buildOutgoing({ text: 'pendek' }).protoBytes.length > 0)
})
