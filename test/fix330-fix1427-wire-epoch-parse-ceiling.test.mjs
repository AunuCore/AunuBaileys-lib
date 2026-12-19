// fix1427 (HB-1022 addendum 6): the encoder's 2100
// wire epoch ceiling bound only the encode side, so a
// past-ceiling timestamp parsed and committed on eight
// send-path sites and the relay then refused
// 'content/invalid-number'. The parse now takes the
// same ceiling: optional fields read as absent past
// it, required fields degrade to 0 like an absent one.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { relayOutgoing } from '../dist/esm/services/content.js'

const CEILING_MS = 4102444800000
const CEILING_S = 4102444800

const keyBytes = new ProtoWriter().stringField(1, '628123@s.whatsapp.net').stringField(3, 'ABC123').finish()
const wireOf = (field, inner) => new ProtoWriter().bytesField(field, inner).finish()
const contentOf = (wire) => parseMessageProto(wire).content
const relayedOf = (wire) => contentOf(relayOutgoing(wire).protoBytes)

const reactionWire = (ts) => wireOf(46, new ProtoWriter().bytesField(1, keyBytes).stringField(2, '👍').varintField(4, BigInt(ts)).finish())
const pollVoteWire = (ts) =>
	wireOf(
		50,
		new ProtoWriter()
			.bytesField(1, keyBytes)
			.bytesField(2, new ProtoWriter().bytesField(1, new Uint8Array([1, 2, 3, 4])).bytesField(2, new Uint8Array([5, 6, 7, 8])).finish())
			.varintField(4, BigInt(ts))
			.finish()
	)
const pinWire = (ts) => wireOf(63, new ProtoWriter().bytesField(1, keyBytes).varintField(2, 1).varintField(3, BigInt(ts)).finish())
const scheduledWire = (ts) => wireOf(61, new ProtoWriter().varintField(1, BigInt(ts)).varintField(2, 1).finish())
const eventWire = (start, end) => {
	const inner = new ProtoWriter().stringField(3, 'Acara').varintField(7, BigInt(start))
	if (end !== undefined) {
		inner.varintField(8, BigInt(end))
	}

	return wireOf(75, inner.finish())
}
const groupInviteWire = (exp) =>
	wireOf(28, new ProtoWriter().stringField(1, '120363123456789012@g.us').stringField(2, 'CODE').varintField(3, BigInt(exp)).finish())
const newsletterInviteWire = (exp) =>
	wireOf(78, new ProtoWriter().stringField(1, '120363123456789012@newsletter').varintField(5, BigInt(exp)).finish())

test('fix1427: optional sender timestamps past the ceiling read as absent', () => {
	assert.equal(contentOf(reactionWire(CEILING_MS + 1)).reaction.senderTimestampMs, undefined)
	assert.equal(contentOf(pollVoteWire(CEILING_MS + 1)).pollVote.senderTimestampMs, undefined)
	assert.equal(contentOf(pinWire(CEILING_MS + 1)).pin.senderTimestampMs, undefined)
})

test('fix1427: required timestamps past the ceiling degrade to 0', () => {
	assert.equal(contentOf(scheduledWire(CEILING_MS + 1)).scheduledCallCreation.scheduledTimestampMs, 0)
	assert.equal(contentOf(eventWire(CEILING_MS + 1)).event.startTime, 0)
})

test('fix1427: an event end past the ceiling reads as absent', () => {
	const parsed = contentOf(eventWire(1000, CEILING_MS + 1)).event
	assert.equal(parsed.startTime, 1000)
	assert.equal(parsed.endTime, undefined)
})

test('fix1427: invite expirations past the epoch-seconds ceiling read as absent', () => {
	assert.equal(contentOf(groupInviteWire(CEILING_S + 1)).groupInvite.inviteExpiration, undefined)
	assert.equal(contentOf(newsletterInviteWire(CEILING_S + 1)).newsletterAdminInvite.inviteExpiration, undefined)
})

test('fix1427: degraded records relay instead of refusing', () => {
	assert.equal(relayedOf(reactionWire(CEILING_MS + 1)).reaction.text, '👍')
	assert.equal(relayedOf(scheduledWire(CEILING_MS + 1)).scheduledCallCreation.scheduledTimestampMs, 0)
	assert.equal(relayedOf(eventWire(CEILING_MS + 1)).event.startTime, 0)
	assert.equal(relayedOf(groupInviteWire(CEILING_S + 1)).groupInvite.inviteCode, 'CODE')
})

test('fix1427 control: timestamps at the ceiling parse and relay whole', () => {
	assert.equal(contentOf(reactionWire(CEILING_MS)).reaction.senderTimestampMs, CEILING_MS)
	assert.equal(contentOf(pollVoteWire(CEILING_MS)).pollVote.senderTimestampMs, CEILING_MS)
	assert.equal(contentOf(pinWire(CEILING_MS)).pin.senderTimestampMs, CEILING_MS)
	assert.equal(contentOf(scheduledWire(CEILING_MS)).scheduledCallCreation.scheduledTimestampMs, CEILING_MS)
	assert.equal(contentOf(eventWire(CEILING_MS - 1000, CEILING_MS)).event.endTime, CEILING_MS)
	assert.equal(contentOf(groupInviteWire(CEILING_S)).groupInvite.inviteExpiration, CEILING_S)
	assert.equal(contentOf(newsletterInviteWire(CEILING_S)).newsletterAdminInvite.inviteExpiration, CEILING_S)
	assert.equal(relayedOf(reactionWire(CEILING_MS)).reaction.senderTimestampMs, CEILING_MS)
})
