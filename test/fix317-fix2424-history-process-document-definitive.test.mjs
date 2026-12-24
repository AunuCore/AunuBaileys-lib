// fix2424 (HB-1086 addendum 2): a lawful history
// document, its conversations list or one conversation
// carrying the definitive failure fields was still
// processed into chats and messages, although the
// material stated failure. Each carrier now takes the
// invalid-history-sync verdict malformed material already
// takes there. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { processHistoryDocument } from '../dist/esm/services/history-pipeline.js'

const FIELD_VARIANTS = [
	['an error field', { error: 'read failed' }],
	['acknowledged false', { acknowledged: false }],
	['a non-empty errors field', { errors: ['read failed'] }]
]
const LEGACY_VARIANTS = [{ error: 0 }, { error: [] }, { error: '' }, { errors: [] }]
const withFields = (value, fields) => Object.assign(value, fields)
const expectCode = (code, run) => assert.throws(run, (error) => error?.code === code)

const CHAT = '628222@s.whatsapp.net'
const makeConversation = () => ({
	id: CHAT,
	messages: [{ message: { key: { remoteJid: CHAT, id: 'H1' }, message: { content: { text: 'hi' } } } }]
})
const makeDocument = () => ({
	syncType: 3,
	conversations: [makeConversation()],
	statusV3Messages: [],
	pushnames: [],
	pastParticipants: [],
	phoneNumberToLidMappings: []
})
const assertProcessed = (document) => {
	const processed = processHistoryDocument(document)
	assert.equal(processed.chats.length, 1)
	assert.equal(processed.messages.length, 1)
}

test('fix2424 control: a lawful history document processes', () => {
	assertProcessed(makeDocument())
})

for (const [label, fields] of FIELD_VARIANTS) {
	test(`fix2424: a document with ${label} is refused`, () => {
		expectCode('service/invalid-history-sync', () => processHistoryDocument(withFields(makeDocument(), fields)))
	})

	test(`fix2424: a conversations list with ${label} is refused`, () => {
		const document = makeDocument()
		document.conversations = withFields([makeConversation()], fields)
		expectCode('service/invalid-history-sync', () => processHistoryDocument(document))
	})

	test(`fix2424: a conversation with ${label} is refused`, () => {
		const document = makeDocument()
		document.conversations = [withFields(makeConversation(), fields)]
		expectCode('service/invalid-history-sync', () => processHistoryDocument(document))
	})
}

test('fix2424 contrast: an error-only document is refused', () => {
	expectCode('service/invalid-history-sync', () => processHistoryDocument({ error: 'history read failed' }))
})

test('fix2424 legacy: empty failure spellings still process', () => {
	for (const fields of LEGACY_VARIANTS) {
		const document = withFields(makeDocument(), fields)
		document.conversations = withFields([withFields(makeConversation(), fields)], fields)
		assertProcessed(document)
	}
})

test('fix2424 no-data: an unreadable error field does not judge the document', () => {
	const document = makeDocument()
	Object.defineProperty(document, 'error', {
		get() {
			throw new Error('unreadable')
		}
	})
	assertProcessed(document)
})
