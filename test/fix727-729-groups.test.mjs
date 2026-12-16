// Regression tests for the 3.0.3 fold-in items 32–34 (run-1697):
// - HB-727: toggleEphemeral must refuse invalid durations instead of
//   silently disabling disappearing messages (or sending a ~285,000
//   year expiration).
// - HB-729: group setting methods must refuse wrong-typed values
//   instead of coercing them into the opposite wire value.
// Fully offline, against fake SessionPorts (same rig shape as
// test/fixpost-groups.test.mjs).

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363012345678901@g.us'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}
}

const makeGroups = () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push({ name: 'groups.update', payload }))
	return { port, bus, events, groups: new GroupsService(port, bus) }
}

const isInvalidRequest = (err) => err.code === 'service/invalid-request'

// ---------------------------------------------------------------- HB-727

test('HB-727: toggleEphemeral refuses NaN, negative, non-finite, fractional and over-max durations without sending or emitting', async () => {
	const invalid = [Number.NaN, -5, Number.POSITIVE_INFINITY, 'abc', 1.5, 1e20, 7_776_001]
	for (const value of invalid) {
		const { port, events, groups } = makeGroups()
		await assert.rejects(() => groups.toggleEphemeral(GROUP, value), isInvalidRequest, `duration ${String(value)} must fail loudly`)
		assert.equal(port.queries.length, 0, `duration ${String(value)} must send no frame`)
		assert.equal(events.length, 0, `duration ${String(value)} must emit nothing`)
	}
})

test('HB-727: toggleEphemeral control — 0 disables, 86400 and the 90-day maximum send the exact expiration', async () => {
	const { port, events, groups } = makeGroups()
	await groups.toggleEphemeral(GROUP, 0)
	await groups.toggleEphemeral(GROUP, 86400)
	await groups.toggleEphemeral(GROUP, 7_776_000)
	assert.deepEqual(
		port.queries.map((q) => q.content[0]),
		[
			{ tag: 'not_ephemeral', attrs: {} },
			{ tag: 'ephemeral', attrs: { expiration: '86400' } },
			{ tag: 'ephemeral', attrs: { expiration: '7776000' } }
		]
	)
	assert.deepEqual(events, [
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, ephemeralDuration: 0 }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, ephemeralDuration: 86400 }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, ephemeralDuration: 7776000 }] } }
	])
})

// ---------------------------------------------------------------- HB-729

test('HB-729: settingUpdate refuses wrong-typed announce/restrict without sending or emitting', async () => {
	const cases = [
		{ announce: 'false', restrict: true },
		{ announce: true, restrict: 0 },
		{ announce: 1 },
		{ restrict: 'yes' }
	]
	for (const setting of cases) {
		const { port, events, groups } = makeGroups()
		await assert.rejects(() => groups.settingUpdate(GROUP, setting), isInvalidRequest, `setting ${JSON.stringify(setting)} must fail loudly`)
		assert.equal(port.queries.length, 0, `setting ${JSON.stringify(setting)} must send no frame`)
		assert.equal(events.length, 0, `setting ${JSON.stringify(setting)} must emit nothing`)
	}
})

test('HB-729: settingUpdate control — boolean values still send the matching nodes', async () => {
	const { port, events, groups } = makeGroups()
	await groups.settingUpdate(GROUP, { announce: true, restrict: false })
	assert.deepEqual(
		port.queries.map((q) => q.content[0].tag),
		['announcement', 'unlocked']
	)
	assert.deepEqual(events, [
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, announce: true, restrict: false }] } }
	])
})

test('HB-729: joinApprovalMode refuses a truthy non-boolean without sending or emitting', async () => {
	const { port, events, groups } = makeGroups()
	await assert.rejects(() => groups.joinApprovalMode(GROUP, 'false'), isInvalidRequest)
	assert.equal(port.queries.length, 0)
	assert.equal(events.length, 0)
})

test('HB-729: joinApprovalMode control — false sends state off', async () => {
	const { port, events, groups } = makeGroups()
	await groups.joinApprovalMode(GROUP, false)
	assert.equal(port.queries[0].content[0].content[0].attrs.state, 'off')
	assert.deepEqual(events, [
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, joinApprovalMode: false }] } }
	])
})

test('HB-729: memberAddMode refuses an unrecorded mode without sending or emitting', async () => {
	const { port, events, groups } = makeGroups()
	await assert.rejects(() => groups.memberAddMode(GROUP, 'bogus'), isInvalidRequest)
	assert.equal(port.queries.length, 0)
	assert.equal(events.length, 0)
})

test('HB-729: memberAddMode control — admin still maps to admin_add', async () => {
	const { port, events, groups } = makeGroups()
	await groups.memberAddMode(GROUP, 'admin')
	assert.equal(port.queries[0].content[0].content, 'admin_add')
	assert.deepEqual(events, [
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, memberAddMode: 'admin' }] } }
	])
})
