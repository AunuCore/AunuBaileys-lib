// fix332-fix1634-patcher-apply-patch-snapshot — HB-1004
// addendum 384 (batch 3.0.32 item 66): the patcher
// applyPatch slot was judged at construction but read
// live per call in ChatsService and ContactsService — a
// flipping getter handed every app-state patch spec to
// a function that was never judged. The judged slot is
// now snapshotted and bound at construction.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChatsService } from '../dist/esm/services/chats.js'
import { ContactsService } from '../dist/esm/services/contacts.js'

const port = {
	query: async () => ({ tag: 'iq', attrs: {}, content: [] }),
	sendNode: () => {},
	onNode: () => () => {},
	creds: () => ({ me: { id: '999@s.whatsapp.net' } })
}

const makePatcher = (calls, flip) => {
	let reads = 0
	const fnA = async (spec) => {
		calls.push(`A:${spec.collection}`)
	}
	const fnB = async (spec) => {
		calls.push(`B:${spec.collection}`)
	}
	const patcher = {}
	Object.defineProperty(patcher, 'applyPatch', {
		enumerable: true,
		get() {
			reads += 1
			return flip && reads > 1 ? fnB : fnA
		}
	})
	return patcher
}

test('control: a stable patcher receives the spec in both services', async () => {
	const chatCalls = []
	const chats = new ChatsService(port, undefined, makePatcher(chatCalls, false))
	await chats.archiveChat('123@s.whatsapp.net', true)
	assert.ok(chatCalls.length > 0 && chatCalls.every((call) => call.startsWith('A:')))
	chats.dispose()
})

test('flipping applyPatch getter never hands the spec to the unjudged function', async () => {
	const chatCalls = []
	const chats = new ChatsService(port, undefined, makePatcher(chatCalls, true))
	await chats.archiveChat('123@s.whatsapp.net', true)
	assert.ok(chatCalls.length > 0 && chatCalls.every((call) => call.startsWith('A:')), `chats calls: ${chatCalls.join('|')}`)
	chats.dispose()

	const contactCalls = []
	const contacts = new ContactsService(port, undefined, makePatcher(contactCalls, true))
	await contacts.addOrEditContact('123@s.whatsapp.net', { fullName: 'Alice' })
	assert.ok(contactCalls.length > 0 && contactCalls.every((call) => call.startsWith('A:')), `contacts calls: ${contactCalls.join('|')}`)
	contacts.dispose()
})
