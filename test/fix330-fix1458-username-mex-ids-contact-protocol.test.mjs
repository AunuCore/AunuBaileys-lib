// fix1458 (HB-795 addendum 94): the username surface ran
// on a pattern-derived <username/> protocol element, an
// unrecorded local alphabet (hyphens, no minimum), and no
// Mex binding at all. The recorded facts now allocate:
// the contact protocol (<contact type="lid"/> query,
// <contact username pin> replies), the recorded format
// rules (4–30, leading letter, 4-digit pin), and the
// recorded Mex query ids behind a fail-closed transport.
// Typed Mex semantics stay deferred (variable shapes
// unrecorded). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	USERNAME_MEX_QUERY_IDS,
	UsernameService,
	buildUsernameQueryNode,
	parseUsernameList,
	usernameMexPayloadOf,
	validateUsernameFormat,
	validateUsernamePin
} from '../dist/esm/services/username.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const PEER = '628111@s.whatsapp.net'

class FakePort {
	constructor() {
		this.queries = []
		this.responder = null
	}

	sendNode() {}

	onNode() {
		return () => {}
	}

	async query(queried) {
		this.queries.push(queried)
		return this.responder(queried)
	}

	creds() {
		return { me: { id: '628999@s.whatsapp.net' } }
	}
}

test('fix1458: the recorded Mex query ids are the latest captured set', () => {
	assert.deepEqual(USERNAME_MEX_QUERY_IDS, {
		check: '26122779627399568',
		set: '25757341163897635',
		get: '25347099718279209',
		pinSet: '9749436995157074',
		checkMulti: '27134626522840290',
		getRecommendations: '26077456248616956'
	})
})

test('fix1458: the format guard applies the recorded rules', () => {
	assert.deepEqual(validateUsernameFormat('aunu.core_1'), { username: 'aunu.core_1', ruleset: 'local' })
	assert.throws(() => validateUsernameFormat('abc'), hasCode('username/invalid-format'))
	assert.throws(() => validateUsernameFormat('a'.repeat(31)), hasCode('username/invalid-format'))
	assert.throws(() => validateUsernameFormat('1abc'), hasCode('username/invalid-format'))
	assert.throws(() => validateUsernameFormat('aunu-core'), hasCode('username/invalid-format'))
	assert.equal(validateUsernamePin('1234'), '1234')
	assert.throws(() => validateUsernamePin('123'), hasCode('username/invalid-format'))
	assert.throws(() => validateUsernamePin('12a4'), hasCode('username/invalid-format'))
})

test('fix1458: the USync query rides the contact protocol and replies parse contact attrs', async () => {
	const built = buildUsernameQueryNode([PEER], { sid: '0123456789abcdef' })
	const queryElement = built.content[0].content[0].content[0]
	assert.deepEqual(queryElement, { tag: 'contact', attrs: { type: 'lid' } })

	const list = node('list', {}, [
		node('user', { jid: PEER }, [node('contact', { username: 'aunu.core', pin: '1234', type: 'lid' })]),
		node('user', { jid: '628222@s.whatsapp.net' }, [node('contact', { username: 'other.name', pin: 'bad' })]),
		node('user', { jid: '628333@s.whatsapp.net' }, [node('username', {}, 'legacy.name')])
	])
	assert.deepEqual(parseUsernameList(list), [
		{ jid: PEER, username: 'aunu.core', pin: '1234' },
		{ jid: '628222@s.whatsapp.net', username: 'other.name' },
		{ jid: '628333@s.whatsapp.net', username: 'legacy.name' }
	])
})

test('fix1458: the Mex transport sends the recorded id and fails closed on the payload family', async () => {
	const port = new FakePort()
	port.responder = () =>
		node('iq', { type: 'result' }, [
			node('result', {}, JSON.stringify({ data: { xwa2_username_check: { available: true } } }))
		])
	const service = new UsernameService(port)
	const payload = await service.queryUsernameMex('check', { username: 'aunu.core' })
	assert.deepEqual(payload, { available: true })
	const queryNode = port.queries[0].content.find((child) => child.tag === 'query')
	assert.equal(queryNode.attrs.query_id, '26122779627399568')
	assert.deepEqual(JSON.parse(new TextDecoder().decode(queryNode.content)), { variables: { username: 'aunu.core' } })

	assert.throws(() => usernameMexPayloadOf({ xwa2_other: {} }), hasCode('username/invalid-response'))
	assert.throws(
		() => usernameMexPayloadOf({ xwa2_username_check: {}, xwa2_username_get: {} }),
		hasCode('username/invalid-response')
	)
	await assert.rejects(() => service.queryUsernameMex('nope', {}), hasCode('username/invalid-input'))
})

test('fix1458: setUsername stays deferred on the unrecorded variable shape, pin validated first', async () => {
	const port = new FakePort()
	const service = new UsernameService(port)
	await assert.rejects(() => service.setUsername('good.name', '12'), hasCode('username/invalid-format'))
	await assert.rejects(() => service.setUsername('good.name', '1234'), hasCode('username/deferred-wire-shape'))
	assert.equal(port.queries.length, 0, 'no claim is fabricated on the wire')
})
