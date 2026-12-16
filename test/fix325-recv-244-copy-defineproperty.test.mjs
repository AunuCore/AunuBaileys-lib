// Fix 3.0.25 regression tests — HB-507 addendum 4:
// RecentMessageStore's message copy assigned fields with
// plain assignment, so a record carrying an own
// '__proto__' data property (or any setter-backed key)
// had the setter invoked on the copy — the copy's
// prototype was silently replaced by the payload and
// the own property vanished. The copy now defines
// properties, mirroring the messages store's
// copyStoredValue discipline. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RecentMessageStore } from '../dist/esm/services/view-once-download.js'

const PEER = '628222@s.whatsapp.net'

test('HB-507 add. 4: an own __proto__ property survives the store copy as data, prototype intact', () => {
	const store = new RecentMessageStore()
	const payload = { polluted: true }
	const content = { image: { mimetype: 'image/jpeg' } }
	Object.defineProperty(content, '__proto__', { value: payload, enumerable: true, configurable: true, writable: true })
	store.remember({ id: 'M1', chatId: PEER, fromMe: false, from: PEER, timestamp: 1, content })
	const copy = store.get(PEER, 'M1')
	assert.ok(copy !== undefined)
	assert.equal(Object.getPrototypeOf(copy.content), Object.prototype)
	assert.equal(Object.prototype.hasOwnProperty.call(copy.content, '__proto__'), true)
	assert.deepEqual(copy.content['__proto__'], { polluted: true })
	assert.equal({}.polluted, undefined)
	store.dispose()
})

test('HB-507 add. 4 control: an ordinary record round-trips through the store copy', () => {
	const store = new RecentMessageStore()
	store.remember({ id: 'M2', chatId: PEER, fromMe: false, from: PEER, timestamp: 2, content: { text: 'hi' } })
	const copy = store.get(PEER, 'M2')
	assert.equal(copy.content.text, 'hi')
	copy.content.text = 'mutated'
	assert.equal(store.get(PEER, 'M2').content.text, 'hi')
	store.dispose()
})
