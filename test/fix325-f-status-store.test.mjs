// fix325-f-status-store.test.mjs — Batch 3.0.25
// regression tests (group F, store/auth/migration):
// - HB-676 add. 126: copyContentValue's array length pin
//   was unjudged and the walk unreconciled — a short-yield
//   iterator stored a silently shortened copy.
// - HB-855 add. 2: the content judgement and the copy
//   enumerated twice — an ownKeys flip stored content {}.
// - HB-982 add. 135: non-plain content values were copied
//   by alias (functions) or flattened to {} (Date/Map).
// - HB-982 add. 136: fetchStatuses pulled one entry past
//   its caps and discarded it.
// - HB-975 add. 69: getStatuses answered an invalid
//   author with a silent empty list.
// - HB-729 add. 19: unknown option/entry keys were
//   silently dropped.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { extractStatusEntry, makeStatusStore } from '../dist/esm/services/status-store.js'

const hasCode = (code) => (err) => err && err.code === code

const entry = (content) => ({ id: 's1', author: '628111@s.whatsapp.net', timestamp: 1_700_000_000, content })

test('HB-676 add.126: a short-yield content array refuses instead of storing a shortened copy', () => {
	const store = makeStatusStore()
	const lying = new Proxy(['a', 'b', 'c'], {
		get(target, property, receiver) {
			if (property === Symbol.iterator) {
				return function* () {
					yield 'a'
				}
			}

			return Reflect.get(target, property, receiver)
		}
	})
	assert.throws(() => store.saveStatus(entry({ mentions: lying })), hasCode('runtime/status-invalid-entry'))
	assert.equal(store.size, 0, 'nothing was stored')

	const bogusLength = new Proxy(['a'], {
		get(target, property, receiver) {
			if (property === 'length') {
				return 'bogus'
			}

			return Reflect.get(target, property, receiver)
		}
	})
	assert.throws(() => store.saveStatus(entry({ mentions: bogusLength })), hasCode('runtime/status-invalid-entry'))

	store.saveStatus(entry({ mentions: ['a', 'b'] }))
	assert.deepEqual(store.getStatuses()[0].content.mentions, ['a', 'b'], 'an honest array still stores whole')
})

test('HB-855 add.2: an ownKeys flip cannot store an entry whose content is {}', () => {
	const store = makeStatusStore()
	// The proxy answers ['text'] to the first enumeration
	// and [] to every later one. Pre-fix the judgement
	// enumeration saw ['text'] and the copy enumeration
	// saw [] — an entry with content {} was stored. With
	// one shared enumeration the copy itself is judged:
	// the entry either stores the text the copy saw or
	// refuses, but never stores {}.
	let enumerations = 0
	const flipping = new Proxy(
		{ text: 'hello' },
		{
			ownKeys(target) {
				enumerations += 1
				return enumerations === 1 ? Reflect.ownKeys(target) : []
			}
		}
	)
	let saved
	try {
		saved = store.saveStatus(entry(flipping))
	} catch (err) {
		assert.equal(err.code, 'service/invalid-request')
	}

	if (saved !== undefined) {
		assert.equal(saved.content.text, 'hello', 'a stored entry carries the copied content, never {}')
		assert.ok(Object.keys(store.getStatuses()[0].content).length > 0, 'the store never holds {} content')
	}

	enumerations = 0
	const extracted = extractStatusEntry({
		chatId: 'status@broadcast',
		id: 's2',
		from: '628111@s.whatsapp.net',
		timestamp: 1_700_000_000,
		content: flipping
	})
	assert.ok(extracted === undefined || extracted.content.text === 'hello', 'the extractor never yields {} content')

	const honest = store.saveStatus(entry({ text: 'hello' }))
	assert.equal(honest.content.text, 'hello', 'honest content still stores')
})

test('HB-982 add.135: non-plain content values refuse instead of aliasing or flattening', () => {
	const store = makeStatusStore()
	const fn = () => 'host callable'
	assert.throws(() => store.saveStatus(entry({ text: 'x', callback: fn })), hasCode('runtime/status-invalid-entry'))
	assert.throws(() => store.saveStatus(entry({ text: 'x', when: new Date(0) })), hasCode('runtime/status-invalid-entry'))
	assert.throws(() => store.saveStatus(entry({ text: 'x', bag: new Map([['a', 1]]) })), hasCode('runtime/status-invalid-entry'))
	assert.throws(() => store.saveStatus(entry({ text: 'x', big: 10n })), hasCode('runtime/status-invalid-entry'))
	assert.equal(store.size, 0)

	const saved = store.saveStatus(entry({ text: 'x', media: new Uint8Array([1, 2, 3]), nested: { count: 2, flags: [true, null] } }))
	assert.deepEqual([...saved.content.media], [1, 2, 3], 'byte fields and plain data still copy')
	saved.content.media[0] = 99
	assert.equal(store.getStatuses()[0].content.media[0], 1, 'the stored copy is not aliased')
})

test('HB-982 add.136: fetchStatuses never pulls an entry past its caps', () => {
	const store = makeStatusStore({ maxEntries: 100_000 })
	let pulled = 0
	function* messages() {
		for (let index = 0; index < 10_005; index += 1) {
			pulled += 1
			yield {
				chatId: 'status@broadcast',
				id: `s${index}`,
				from: '628111@s.whatsapp.net',
				timestamp: 1_700_000_000 + index,
				content: { text: `post ${index}` }
			}
		}
	}

	const fetched = store.fetchStatuses(messages())
	assert.equal(fetched.length, 10_000)
	assert.equal(pulled, 10_000, 'the generator was not pulled past the batch cap')
	assert.equal(store.size, 10_000)

	// The examined cap: 100.001 non-status messages are
	// examined, the 100.002nd is never pulled.
	const store2 = makeStatusStore()
	let pulled2 = 0
	function* noise() {
		for (let index = 0; index < 100_005; index += 1) {
			pulled2 += 1
			yield { chatId: '628111@s.whatsapp.net', id: `n${index}`, from: '628111@s.whatsapp.net', timestamp: 1, content: { text: 'x' } }
		}
	}

	assert.equal(store2.fetchStatuses(noise()).length, 0)
	assert.equal(pulled2, 100_000, 'the examined cap stops before the next pull')
})

test('HB-975 add.69: getStatuses refuses an invalid author instead of answering empty', () => {
	const store = makeStatusStore()
	store.saveStatus(entry({ text: 'hello' }))
	assert.throws(() => store.getStatuses(42), hasCode('runtime/status-invalid-entry'))
	assert.throws(() => store.getStatuses(null), hasCode('runtime/status-invalid-entry'))
	assert.throws(() => store.getStatuses(''), hasCode('runtime/status-invalid-entry'))
	assert.throws(() => store.getStatuses('   '), hasCode('runtime/status-invalid-entry'))
	assert.equal(store.getStatuses().length, 1, 'an absent author still lists all')
	assert.equal(store.getStatuses('628111@s.whatsapp.net').length, 1)
	assert.equal(store.getStatuses('628999@s.whatsapp.net').length, 0, 'a valid author without status still answers empty')
})

test('HB-729 add.19: unknown status-store option and entry keys refuse', () => {
	assert.throws(() => makeStatusStore({ maxEntrie: 2 }), hasCode('runtime/status-invalid-options'))
	const store = makeStatusStore()
	assert.throws(() => store.saveStatus({ ...entry({ text: 'x' }), timestmp: 5 }), hasCode('runtime/status-invalid-entry'))
	assert.equal(store.size, 0)
})
