// fix2045 (HB-982 addendum 227): the retained-copy recursion had
// no budget, so deeply nested content threw a raw RangeError
// with no code and wide content copied without limit. The copy
// now carries depth/node/byte budgets with a structured refusal;
// the watcher retain path skips observably. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { AntiDeleteWatcher, resendTargetForDeleted } from '../dist/esm/services/anti-delete.js'

const CHAT = '628111@s.whatsapp.net'
const deepContent = (depth) => {
	let content = { text: 'leaf' }
	for (let i = 0; i < depth; i++) content = { nested: content }
	return content
}
const infoWith = (content) => ({ chat: CHAT, deletedBy: CHAT, message: { chatId: CHAT, content } })

test('fix2045: deeply nested retained content refuses structured, not RangeError', () => {
	assert.throws(
		() => resendTargetForDeleted(infoWith(deepContent(100_000))),
		(err) => err.code === 'runtime/anti-delete-copy-budget'
	)
})

test('fix2045: wide retained content past the node budget refuses structured', () => {
	const wide = {}
	for (let i = 0; i < 20_000; i++) wide[`k${i}`] = i
	assert.throws(
		() => resendTargetForDeleted(infoWith(wide)),
		(err) => err.code === 'runtime/anti-delete-copy-budget'
	)
})

test('fix2045: the watcher skips an over-budget retain observably and keeps watching', () => {
	const messages = { onContent: undefined }
	const watcher = new AntiDeleteWatcher(messages, () => {})
	try {
		const deep = { chatId: CHAT, id: 'M1', from: CHAT, content: deepContent(100_000) }
		messages.onContent({ message: deep, parsed: { content: { text: 'x' } } })
		assert.equal(watcher.size, 0, 'over-budget content is not retained')
		assert.equal(watcher.handlerErrorCount, 1, 'the skip is counted')
		const normal = { chatId: CHAT, id: 'M2', from: CHAT, content: { text: 'hello' } }
		messages.onContent({ message: normal, parsed: { content: { text: 'hello' } } })
		assert.equal(watcher.size, 1, 'a normal message still retains after the skip')
		assert.equal(watcher.retained(CHAT, 'M2').content.text, 'hello')
	} finally {
		watcher.stop()
	}
})

test('fix2045 control: ordinary nested content still copies for re-send', () => {
	const target = resendTargetForDeleted(infoWith(deepContent(8)))
	assert.equal(target.chat, CHAT)
	let node = target.content
	for (let i = 0; i < 8; i++) node = node.nested
	assert.equal(node.text, 'leaf')
})
