// fix2238 (HB-609 addendum 165): a media_conn answer
// whose result node or result/conn/host attrs record
// carried a definitive refusal field still installed its
// auth and hosts into the cache. The result node and its
// attrs now refuse service/invalid-response, a refused
// candidate/host attrs record falls like an unreadable
// one, and a clean sibling still wins. Empty refusal
// fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const node = (tag, attrs = {}, content, extra = {}) => {
	const built = { tag, attrs, ...extra }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const host = (hostname, attrsExtra = {}, extra = {}) => node('host', { hostname, ...attrsExtra }, undefined, extra)
const candidate = (hosts, attrsExtra = {}, extra = {}) =>
	node('media_conn', { auth: 'auth-token', ttl: '3600', ...attrsExtra }, hosts, extra)
const resultOf = (candidates, attrsExtra = {}, extra = {}) => node('iq', { type: 'result', ...attrsExtra }, candidates, extra)
const serviceWith = (result) =>
	new MediaService(
		{
			query: async () => result,
			onNode: () => () => {},
			sendNode: () => {}
		},
		undefined,
		{}
	)
const hasCode = (code) => (err) => err && err.code === code

for (const [label, result] of [
	['result-node-errors-envelope', resultOf([candidate([host('good.example.test')])], {}, { errors: [{ message: 'refresh failed' }] })],
	['result-attrs-error', resultOf([candidate([host('good.example.test')])], { error: 'refresh failed' })],
	['conn-attrs-acknowledged-false', resultOf([candidate([host('good.example.test')], { acknowledged: false })])],
	['host-attrs-errors-envelope', resultOf([candidate([host('good.example.test', { errors: [{ message: 'host refused' }] })])])]
]) {
	test(`fix2238: a media_conn answer with ${label} installs nothing`, async () => {
		await assert.rejects(() => serviceWith(result).refreshMediaConn(true), hasCode(label === 'result-node-errors-envelope' ? 'iq/invalid-response' : 'service/invalid-response')) // fix2508
	})
}

test('fix2238: a result node error is already refused at the iq layer and installs nothing', async () => {
	const result = resultOf([candidate([host('good.example.test')])], {}, { error: 'refresh failed' })
	await assert.rejects(() => serviceWith(result).refreshMediaConn(true), hasCode('iq/invalid-response'))
})

test('fix2238 contrast: an error-only child keeps the invalid-response verdict', async () => {
	const result = resultOf([node('media_conn', {}, [], { error: 'refresh failed' })])
	await assert.rejects(() => serviceWith(result).refreshMediaConn(true), hasCode('service/invalid-response'))
})

test('fix2238 control: clean and empty-refusal attrs still install auth and hosts', async () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }]) {
		const info = await serviceWith(
			resultOf([candidate([host('good.example.test', refusal)], refusal)], refusal)
		).refreshMediaConn(true)
		assert.equal(info.auth, 'auth-token')
		assert.deepEqual(
			info.hosts.map((entry) => entry.hostname),
			['good.example.test']
		)
	}
})

test('fix2238: a clean candidate and host behind refused attrs still win', async () => {
	const byCandidate = await serviceWith(
		resultOf([
			candidate([host('refused.example.test')], { error: 'refresh failed' }),
			candidate([host('good.example.test')])
		])
	).refreshMediaConn(true)
	assert.deepEqual(
		byCandidate.hosts.map((entry) => entry.hostname),
		['good.example.test']
	)

	const byHost = await serviceWith(
		resultOf([candidate([host('refused.example.test', { acknowledged: false }), host('good.example.test')])])
	).refreshMediaConn(true)
	assert.deepEqual(
		byHost.hosts.map((entry) => entry.hostname),
		['good.example.test']
	)
})
