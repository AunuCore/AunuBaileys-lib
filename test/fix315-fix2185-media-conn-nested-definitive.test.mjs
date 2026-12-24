// fix2185 (HB-609 addendum 164): a media_conn answer whose
// candidate, host child, or content arrays carried a
// definitive refusal field still installed its auth and
// hosts into the cache. The refused candidate/host now
// falls like an unreadable one; a clean sibling still
// wins. Fully offline.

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
const host = (hostname, extra = {}) => node('host', { hostname }, undefined, extra)
const candidate = (hosts, extra = {}, contentExtra = {}) => {
	const content = hosts
	Object.assign(content, contentExtra)
	return node('media_conn', { auth: 'auth-token', ttl: '3600' }, content, extra)
}
const resultOf = (candidates, contentExtra = {}) => {
	const content = candidates
	Object.assign(content, contentExtra)
	return node('iq', { type: 'result' }, content)
}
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
	['candidate-error', resultOf([candidate([host('good.example.test')], { error: 'refresh failed' })])],
	['candidate-acknowledged-false', resultOf([candidate([host('good.example.test')], { acknowledged: false })])],
	['host-error', resultOf([candidate([host('good.example.test', { error: 'host refused' })])])],
	['candidate-content-array-error', resultOf([candidate([host('good.example.test')], {}, { error: 'refresh failed' })])],
	['result-content-array-error', resultOf([candidate([host('good.example.test')])], { error: 'refresh failed' })]
]) {
	test(`fix2185: a media_conn answer with ${label} installs nothing`, async () => {
		await assert.rejects(() => serviceWith(result).refreshMediaConn(true), hasCode(label === 'result-content-array-error' ? 'iq/invalid-response' : 'service/invalid-response')) // fix2508
	})
}

test('fix2185 contrast: an error-only candidate keeps the invalid-response verdict', async () => {
	const result = resultOf([node('media_conn', {}, [], { error: 'refresh failed' })])
	await assert.rejects(() => serviceWith(result).refreshMediaConn(true), hasCode('service/invalid-response'))
})

test('fix2185 control: a clean answer installs auth and hosts; empty refusal fields stay lawful', async () => {
	for (const extra of [{}, { error: '', errors: [], acknowledged: true }]) {
		const info = await serviceWith(resultOf([candidate([host('good.example.test', extra)], extra)])).refreshMediaConn(true)
		assert.equal(info.auth, 'auth-token')
		assert.deepEqual(
			info.hosts.map((entry) => entry.hostname),
			['good.example.test']
		)
	}
})

test('fix2185: a clean candidate behind a refused one, and a clean host behind a refused one, still win', async () => {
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
