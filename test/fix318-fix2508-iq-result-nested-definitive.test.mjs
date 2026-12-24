// fix2508 (HB-1015 addendum 151): the top iq node already
// took the definitive judgement (fix2167), but a lawful
// answer whose content carrier — or, on the mex path, whose
// result child or its bytes body — carried a definitive
// refusal field was still accepted as a result. Those
// layers now take the iq/invalid-response verdict an
// error-only node takes. A definitive child beside a lawful
// one stays the domain parser's call (the lawful candidate
// behind it still wins), so children are not blanket-judged
// here. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IqClient, childOf, requireIqResult } from '../dist/esm/services/iq.js'

const invalidResponse = (err) => err && err.code === 'iq/invalid-response'
const ping = (extra = {}) => ({ tag: 'ping', attrs: {}, ...extra })
const iqAnswer = (content, extra = {}) => ({ tag: 'iq', attrs: { type: 'result' }, content, ...extra })
const mexAnswer = (mutate) => {
	const body = JSON.stringify({ data: { path: { ok: 1 } } })
	const resultChild = { tag: 'result', attrs: {}, content: new TextEncoder().encode(body) }
	const answer = iqAnswer([resultChild])
	mutate?.(answer, resultChild)
	return answer
}
const mexClient = (answer) => new IqClient({ query: async () => answer })

test('fix2508 control: lawful answers with empty error spellings are accepted', async () => {
	const content = [ping()]
	content.error = 0
	assert.equal(requireIqResult(iqAnswer(content), 'op').tag, 'iq')
	const payload = await mexClient(mexAnswer((answer, child) => {
		answer.content.errors = []
		child.error = ''
	})).queryMex({}, 'qid', 'path')
	assert.deepEqual(payload, { ok: 1 })
})

test('fix2508: a definitive content array refuses at requireIqResult', () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		const answer = iqAnswer([ping()])
		Object.assign(answer.content, extra)
		assert.throws(() => requireIqResult(answer, 'op'), invalidResponse, JSON.stringify(extra))
	}
})

test('fix2508: definitive content bytes refuse at requireIqResult', () => {
	const bytes = new TextEncoder().encode('hi')
	bytes.acknowledged = false
	assert.throws(() => requireIqResult(iqAnswer(bytes), 'op'), invalidResponse)
})

test('fix2508: a definitive mex result child refuses the payload', async () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		const answer = mexAnswer((_, child) => Object.assign(child, extra))
		await assert.rejects(mexClient(answer).queryMex({}, 'qid', 'path'), invalidResponse, JSON.stringify(extra))
	}
})

test('fix2508: a definitive mex answer content array or bytes body refuses the payload', async () => {
	const arrayAnswer = mexAnswer((answer) => {
		answer.content.error = 'refused'
	})
	await assert.rejects(mexClient(arrayAnswer).queryMex({}, 'qid', 'path'), invalidResponse)
	const bytesAnswer = mexAnswer((_, child) => {
		child.content.error = 'refused'
	})
	await assert.rejects(mexClient(bytesAnswer).queryMex({}, 'qid', 'path'), invalidResponse)
})

test('fix2508: a lawful child behind a definitive one still answers its parser', () => {
	const answer = iqAnswer([ping({ error: 'refused' }), { tag: 'pong', attrs: {} }])
	assert.equal(requireIqResult(answer, 'op').tag, 'iq')
	assert.equal(childOf(answer, 'pong').tag, 'pong')
})

test('fix2508 contrast: an error-only node refuses the same way', () => {
	assert.throws(() => requireIqResult({ error: 'refused' }, 'op'), invalidResponse)
})
