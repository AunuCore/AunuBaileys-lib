// fix323-misc-invite-expiration.test.mjs — batch 3.0.23 G2b item 29:
// HB-1005 addendum 2 (inviteExpiration epoch ceiling).
// Fully offline against fake ports and in-memory buses.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'

function makePort(handler) {
	const queries = []
	return {
		queries,
		async query(node) {
			queries.push(node)
			return handler(node, queries)
		},
		onNode() {
			return () => {}
		},
		sendNode() {},
		state() {
			return 'open'
		},
		creds() {
			return { me: { id: '628999@s.whatsapp.net', name: 'Me' } }
		},
		signal: {},
		identity: {}
	}
}

function makeBus() {
	const events = []
	return {
		events,
		emit(event, payload) {
			events.push([event, payload])
		},
		on() {
			return () => {}
		}
	}
}

const codeOf = (error) => (error && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'NONE')

async function expectCode(fn, code) {
	try {
		await fn()
	} catch (error) {
		assert.equal(codeOf(error), code)
		return
	}

	assert.fail(`expected throw with code ${code}`)
}

const acceptResult = { tag: 'iq', attrs: { type: 'result', from: '120363000@g.us' }, content: [] }
const key = { chat: '628111@s.whatsapp.net' }
const invite = (inviteExpiration) => ({
	groupJid: '120363000@g.us',
	inviteCode: 'CODE123',
	...(inviteExpiration !== undefined ? { inviteExpiration } : {})
})

test('HB-1005 addendum 2: an inviteExpiration past the 2100 epoch ceiling is refused before any query departs', async () => {
	const port = makePort(() => acceptResult)
	const svc = new CommunitiesService(port, makeBus())
	await expectCode(() => svc.communityAcceptInviteV4(key, invite(4_102_444_801)), 'service/invalid-request')
	await expectCode(() => svc.communityAcceptInviteV4(key, invite(Number.MAX_SAFE_INTEGER)), 'service/invalid-request')
	assert.equal(port.queries.length, 0)
})

test('HB-1005 addendum 2: an inviteExpiration at the ceiling still departs', async () => {
	const port = makePort(() => acceptResult)
	const svc = new CommunitiesService(port, makeBus())
	const from = await svc.communityAcceptInviteV4(key, invite(4_102_444_800))
	assert.equal(from, '120363000@g.us')
	assert.equal(port.queries.length, 1)
})
