// fix323-misc-revoked-probes.test.mjs — batch 3.0.23 G2b item 18:
// HB-1004 addendum 207 (revoked-proxy shape probes take structured refusals).
// Fully offline against fake ports and in-memory buses.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { PresenceService } from '../dist/esm/services/presence.js'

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

function expectThrow(fn, code) {
	try {
		fn()
	} catch (error) {
		assert.equal(codeOf(error), code)
		return
	}

	assert.fail(`expected throw with code ${code}`)
}

async function expectCode(fn, code) {
	try {
		await fn()
	} catch (error) {
		assert.equal(codeOf(error), code)
		return
	}

	assert.fail(`expected throw with code ${code}`)
}

const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}

test('HB-1004 addendum 207: a revoked bus takes the structured constructor refusal in GroupsService', () => {
	expectThrow(() => new GroupsService(makePort(() => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })), revoked(makeBus())), 'service/invalid-request')
})

test('HB-1004 addendum 207: a revoked emit callable takes the structured constructor refusal', () => {
	const bus = makeBus()
	bus.emit = revoked(() => {})
	expectThrow(() => new GroupsService(makePort(() => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })), bus), 'service/invalid-request')
})

test('HB-1004 addendum 207: a revoked participants array takes the structured refusal, not a raw TypeError', async () => {
	const svc = new CommunitiesService(makePort(() => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })), makeBus())
	await expectCode(() => svc.communityParticipantsUpdate('120363000@g.us', revoked(['628111@s.whatsapp.net']), 'add'), 'service/invalid-request')
})

test('HB-1004 addendum 207: a revoked invite key takes the structured refusal', async () => {
	const svc = new CommunitiesService(makePort(() => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })), makeBus())
	await expectCode(
		() => svc.communityAcceptInviteV4(revoked({ chat: '628111@s.whatsapp.net' }), { groupJid: '120363000@g.us', inviteCode: 'C' }),
		'service/invalid-request'
	)
})

test('HB-1004 addendum 207: a revoked port takes the structured constructor refusal in PresenceService', () => {
	expectThrow(() => new PresenceService(revoked(makePort(() => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })))), 'service/invalid-request')
})
