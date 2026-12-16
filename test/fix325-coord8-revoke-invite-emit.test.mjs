// fix325-coord8-revoke-invite-emit.test.mjs — batch
// 3.0.25 COORD8 item 342 (HB-661 addendum 1):
// revokeInviteCode / communityRevokeInvite rotated the
// invite code server-side and emitted nothing, so a
// host holding the old code from the invite
// notification kept a revoked code forever. A
// successful revoke now emits groups.update
// {inviteCode: <new code>} (the notification's shape);
// a failed write states the staleness
// {inviteCode: null}. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000002@g.us'
const COMMUNITY = '120363000000000001@g.us'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iq = (content, attrs = {}) => node('iq', { type: 'result', ...attrs }, content)

const makeBus = () => {
	const events = []
	const listeners = new Map()
	return {
		events,
		emit(name, payload) {
			events.push([name, payload])
			for (const fn of listeners.get(name) ?? []) {
				fn(payload)
			}
		},
		on(name, fn) {
			if (!listeners.has(name)) {
				listeners.set(name, new Set())
			}

			listeners.get(name).add(fn)
			return () => listeners.get(name).delete(fn)
		}
	}
}

const makePort = (responder) => {
	const port = {
		sent: [],
		queries: [],
		handlers: new Map(),
		sendNode(sent) {
			port.sent.push(sent)
		},
		async query(sent) {
			port.queries.push(sent)
			return responder(sent)
		},
		onNode(tag, fn) {
			port.handlers.set(tag, fn)
			return () => port.handlers.delete(tag)
		},
		state() {
			return 'open'
		},
		creds() {
			return undefined
		}
	}
	return port
}

const inviteEmits = (bus) =>
	bus.events.filter(([name]) => name === 'groups.update').map(([, payload]) => payload.groups[0])

test('item 342: a group revoke emits the new invite code', async () => {
	const bus = makeBus()
	const svc = new GroupsService(makePort(() => iq([node('invite', { code: 'NewCode123' })])), bus)
	const code = await svc.revokeInviteCode(GROUP)
	assert.equal(code, 'NewCode123')
	assert.deepEqual(inviteEmits(bus), [{ id: GROUP, inviteCode: 'NewCode123' }])
})

test('item 342: a community revoke emits the new invite code', async () => {
	const bus = makeBus()
	const svc = new CommunitiesService(makePort(() => iq([node('invite', { code: 'NewCode123' })])), bus)
	const code = await svc.communityRevokeInvite(COMMUNITY)
	assert.equal(code, 'NewCode123')
	assert.deepEqual(inviteEmits(bus), [{ id: COMMUNITY, inviteCode: 'NewCode123' }])
})

test('item 342: a lost revoke response states the cached code is stale', async () => {
	const bus = makeBus()
	const svc = new GroupsService(
		makePort(() => {
			throw new Error('response lost')
		}),
		bus
	)
	await assert.rejects(() => svc.revokeInviteCode(GROUP))
	assert.deepEqual(inviteEmits(bus), [{ id: GROUP, inviteCode: null }], 'the staleness signal fired before the error')
})

test('item 342: a lost community revoke response states staleness and invalidates', async () => {
	const bus = makeBus()
	const svc = new CommunitiesService(
		makePort(() => {
			throw new Error('response lost')
		}),
		bus
	)
	await assert.rejects(() => svc.communityRevokeInvite(COMMUNITY))
	assert.deepEqual(inviteEmits(bus), [{ id: COMMUNITY, inviteCode: null }])
	assert.ok(
		bus.events.some(([name, payload]) => name === 'group-participants.update' && payload.id === COMMUNITY),
		'the cache invalidation rode along'
	)
})

test('item 342 control: reading the invite code emits nothing', async () => {
	const bus = makeBus()
	const svc = new GroupsService(makePort(() => iq([node('invite', { code: 'ReadCode9' })])), bus)
	assert.equal(await svc.inviteCode(GROUP), 'ReadCode9')
	assert.deepEqual(inviteEmits(bus), [], 'a read is not a rotation')
})
