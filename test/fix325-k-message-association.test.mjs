// fix325-k-message-association.test.mjs — Batch 3.0.25
// group K, item 236 (HB-1049 addendum 1): the generic
// message-association surface — recorded type table
// (STICKER_ANNOTATION 11, MOTION_PHOTO 12, POLL_ADD_OPTION
// 20), parent-key validation, the album-parent conflict
// refusal, the live-photo MOTION_PHOTO pairing, and the
// record-level parse. Batch 3.0.26 (HB-1049 addendum 3)
// recorded the context field numbers, so the byte encoder
// now encodes the facet instead of refusing it as
// wire-unrecorded. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	MESSAGE_ASSOCIATION_TYPES,
	PAIRED_MEDIA_ASSOCIATION_TYPE,
	buildLivePhotoPairing,
	buildMessageProto,
	parseMessageAssociationRecord,
	parseMessageProto,
	validateMessageAssociation
} from '../dist/esm/services/message-proto.js'

const PARENT = { chat: '628222@s.whatsapp.net', id: 'PARENT1', fromMe: true }

test('the recorded type table carries the named anchors', () => {
	assert.deepEqual(
		{ ...MESSAGE_ASSOCIATION_TYPES },
		{ STICKER_ANNOTATION: 11, MOTION_PHOTO: 12, POLL_ADD_OPTION: 20, ORIGINAL_IMAGE_DUAL_UPLOAD: 24 }
	)
	assert.equal(PAIRED_MEDIA_ASSOCIATION_TYPE, 24)
})

test('a named type resolves through the table and the parent key is kept', () => {
	assert.deepEqual(validateMessageAssociation({ type: 'MOTION_PHOTO', parent: PARENT }), {
		associationType: 12,
		parentMessageKey: PARENT
	})
})

test('a raw enum value passes; an unknown name refuses', () => {
	assert.equal(validateMessageAssociation({ type: 24, parent: PARENT }).associationType, 24)
	assert.throws(() => validateMessageAssociation({ type: 'NOPE', parent: PARENT }), (e) => e.code === 'content/invalid-association')
	assert.throws(() => validateMessageAssociation({ type: -1, parent: PARENT }), (e) => e.code === 'content/invalid-association')
	assert.throws(() => validateMessageAssociation({ type: 1.5, parent: PARENT }), (e) => e.code === 'content/invalid-association')
})

test('the parent key takes the full message-key verdict', () => {
	assert.throws(
		() => validateMessageAssociation({ type: 'MOTION_PHOTO', parent: { chat: 'ghost@evil.example', id: 'X' } }),
		(e) => e.code === 'content/invalid-message-key'
	)
	assert.throws(
		() => validateMessageAssociation({ type: 'MOTION_PHOTO', parent: { chat: '628222@s.whatsapp.net', id: '' } }),
		(e) => e.code === 'content/invalid-message-key'
	)
})

test('an association naming an album parent is refused', () => {
	assert.throws(
		() => validateMessageAssociation({ type: 'MOTION_PHOTO', parent: PARENT }, { album: { expectedImageCount: 2 } }),
		(e) => e.code === 'content/invalid-association'
	)
})

test('the byte encoder encodes the association facet at the recorded field numbers (HB-1049 add.3)', () => {
	const bytes = buildMessageProto({ text: 'anak' }, { association: { type: 'MOTION_PHOTO', parent: PARENT } })
	assert.deepEqual(parseMessageProto(bytes).association, { associationType: 12, parentMessageKey: PARENT })
	// An invalid association still refuses with its own verdict.
	assert.throws(
		() => buildMessageProto({ text: 'anak' }, { association: { type: 'NOPE', parent: PARENT } }),
		(e) => e.code === 'content/invalid-association'
	)
	// Control: without the facet the same content builds, with no association.
	assert.equal(parseMessageProto(buildMessageProto({ text: 'anak' })).association, undefined)
})

test('the live-photo pairing associates the child as MOTION_PHOTO', () => {
	assert.deepEqual(buildLivePhotoPairing(PARENT), {
		association: { associationType: 12, parentMessageKey: PARENT }
	})
	assert.deepEqual(buildLivePhotoPairing(PARENT, 1500), {
		association: { associationType: 12, parentMessageKey: PARENT },
		motionPhotoPresentationOffsetMs: 1500
	})
	assert.throws(() => buildLivePhotoPairing(PARENT, -1), (e) => e.code === 'content/invalid-association')
	assert.throws(() => buildLivePhotoPairing(PARENT, 3_600_001), (e) => e.code === 'content/invalid-association')
})

test('a decoded record association parses at the record level', () => {
	const record = {
		messageContextInfo: {
			messageAssociation: {
				associationType: 12,
				parentMessageKey: { remoteJid: '628222@s.whatsapp.net', id: 'PARENT1', fromMe: true }
			}
		}
	}
	assert.deepEqual(parseMessageAssociationRecord(record), { associationType: 12, parentMessageKey: PARENT })
})

test('a malformed record association reads as absent, never a throw', () => {
	assert.equal(parseMessageAssociationRecord(undefined), undefined)
	assert.equal(parseMessageAssociationRecord({}), undefined)
	assert.equal(parseMessageAssociationRecord({ messageContextInfo: { messageAssociation: { associationType: 'x' } } }), undefined)
	assert.equal(
		parseMessageAssociationRecord({ messageContextInfo: { messageAssociation: { associationType: 12, parentMessageKey: { id: 'X' } } } }),
		undefined
	)
})
