// fix1428 (HB-953 addendum 10): four collections
// parsed with raw-count caps and no dedupe mirror, so
// content the encoder builds from copies (65 identical
// votes, 257 identical cards) refused whole at
// receive, duplicates under the cap committed a record
// the relay rewrote, and duplicate poll options
// committed a poll the relay refused. The parse now
// dedupes first-wins with the encoder's keys before
// its caps, and refuses duplicate poll options.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { relayOutgoing } from '../dist/esm/services/content.js'

const wireOf = (field, inner) => new ProtoWriter().bytesField(field, inner).finish()
const contentOf = (wire) => parseMessageProto(wire).content
const relayedOf = (wire) => contentOf(relayOutgoing(wire).protoBytes)

const pollResultWire = (votes) => {
	const inner = new ProtoWriter().stringField(1, 'Makan apa?')
	for (const [optionName, count] of votes) {
		inner.bytesField(2, new ProtoWriter().stringField(1, optionName).varintField(2, count).finish())
	}

	return wireOf(88, inner.finish())
}

const contactsWire = (cards) => {
	const inner = new ProtoWriter()
	for (const [displayName, vcard] of cards) {
		inner.bytesField(2, new ProtoWriter().stringField(1, displayName).stringField(16, vcard).finish())
	}

	return wireOf(13, inner.finish())
}

const cardBytes = (text) => new ProtoWriter().bytesField(2, new ProtoWriter().stringField(1, text).finish()).finish()
const carouselWire = (texts) => {
	const carousel = new ProtoWriter()
	for (const text of texts) {
		carousel.bytesField(1, cardBytes(text))
	}

	return wireOf(45, new ProtoWriter().bytesField(7, carousel.finish()).finish())
}

const pollWire = (options) => {
	const inner = new ProtoWriter().stringField(2, 'Makan apa?')
	for (const option of options) {
		inner.bytesField(3, new ProtoWriter().stringField(1, option).finish())
	}

	return wireOf(64, inner.finish())
}

test('fix1428: 65 copies of one vote parse as one vote, first count wins', () => {
	const votes = Array.from({ length: 65 }, (_, i) => ['Nasi', i + 1])
	const parsed = contentOf(pollResultWire(votes)).pollResult
	assert.deepEqual(parsed.votes, [{ optionName: 'Nasi', count: 1 }])
})

test('fix1428: duplicate votes under the cap no longer lose a count at relay', () => {
	const wire = pollResultWire([
		['Nasi', 1],
		['Nasi', 2],
		['Mie', 3]
	])
	assert.deepEqual(contentOf(wire).pollResult.votes, [
		{ optionName: 'Nasi', count: 1 },
		{ optionName: 'Mie', count: 3 }
	])
	assert.deepEqual(relayedOf(wire).pollResult.votes, contentOf(wire).pollResult.votes, 'record and relay form agree')
})

test('fix1428: 257 identical contact cards parse as one card', () => {
	const cards = Array.from({ length: 257 }, () => ['Budi', 'BEGIN:VCARD'])
	assert.equal(contentOf(contactsWire(cards)).contacts.list.length, 1)
	const mixed = contactsWire([
		['Budi', 'BEGIN:VCARD'],
		['Budi', 'BEGIN:VCARD'],
		['Ani', 'BEGIN:VCARD']
	])
	assert.equal(contentOf(mixed).contacts.list.length, 2)
	assert.equal(relayedOf(mixed).contacts.list.length, 2, 'the deduped record relays as itself')
})

test('fix1428: 257 identical carousel cards parse as one card', () => {
	const texts = Array.from({ length: 257 }, () => 'Kartu')
	assert.equal(contentOf(carouselWire(texts)).interactive.cards.length, 1)
	const mixed = carouselWire(['Satu', 'Satu', 'Dua'])
	assert.equal(contentOf(mixed).interactive.cards.length, 2)
	assert.equal(relayedOf(mixed).interactive.cards.length, 2)
})

test('fix1428: duplicate poll options refuse structured at parse', () => {
	assert.throws(
		() => parseMessageProto(pollWire(['Nasi', 'Nasi'])),
		(err) => err?.code === 'content/invalid-poll-options'
	)
})

test('fix1428 control: distinct entries parse and relay whole', () => {
	assert.deepEqual(contentOf(pollResultWire([
		['Nasi', 5],
		['Mie', 2]
	])).pollResult.votes, [
		{ optionName: 'Nasi', count: 5 },
		{ optionName: 'Mie', count: 2 }
	])
	assert.equal(contentOf(contactsWire([
		['Budi', 'VCARD-A'],
		['Budi', 'VCARD-B']
	])).contacts.list.length, 2, 'same name, different vcard: distinct cards')
	assert.deepEqual(contentOf(pollWire(['Nasi', 'Mie'])).pollCreation.options, ['Nasi', 'Mie'])
	assert.equal(contentOf(carouselWire(['Satu', 'Dua'])).interactive.cards.length, 2)
})
