// fix1379 (HB-858 addendum 27): the reaction tap watcher
// judged tap emoji with the identifier control set, which
// refuses ZWNJ (U+200C) and ZWJ (U+200D) — legitimate emoji
// joiners (family, rainbow-flag, technologist sequences)
// never fired the handler. The emoji domain now excludes
// the joiners while every other control refusal stands.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'

const NOW = 1_800_000_000_000

const makeWatcher = () => {
	let emit
	const calls = []
	const source = {
		onReaction: (handler) => {
			emit = handler
			return () => {}
		}
	}
	const watcher = new ReactionTapWatcher(source, (event) => calls.push(event.emoji), {
		allow: () => true,
		now: () => NOW
	})
	const tap = (emoji) =>
		emit({
			key: { chat: '628123456789@s.whatsapp.net', id: 'MSG1', fromMe: false },
			emoji,
			reactor: '628123456789@s.whatsapp.net',
			timestampMs: NOW
		})
	return { watcher, calls, tap }
}

test('fix1379: ZWJ and ZWNJ emoji taps reach the handler', () => {
	const { watcher, calls, tap } = makeWatcher()
	tap('👨‍👩‍👧') // family ZWJ sequence
	tap('🏳️‍🌈') // rainbow flag ZWJ sequence
	tap('👩‍💻') // technologist ZWJ sequence
	tap('a\u200cb') // ZWNJ-bearing sequence
	assert.deepEqual(calls, ['👨‍👩‍👧', '🏳️‍🌈', '👩‍💻', 'a\u200cb'])
	watcher.stop()
})

test('fix1379 control: plain and skin-tone emoji still fire; ESC and bidi overrides still refuse', () => {
	const { watcher, calls, tap } = makeWatcher()
	tap('❤️')
	tap('👍🏽')
	tap('')
	tap('\u202e')
	tap('\u200b')
	assert.deepEqual(calls, ['❤️', '👍🏽'])
	watcher.stop()
})
