// fix1503 (HB-795 addendum 108): four NotificationsService dedupe
// surfaces keyed the hosted spelling of a user apart from the plain
// one, so one fact stated twice in a stanza (hosted then plain)
// emitted twice. The join-request, member-tag, account_sync
// blocklist, and newsletter-participant surfaces now fold through
// the user identity key, like the participant-action branch already
// did (addendum 77).
import assert from 'node:assert/strict'
import test from 'node:test'
import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const GROUP = '120363000000000002@g.us'
const CHANNEL = '120363000000000001@newsletter'
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const flush = async (rounds = 8) => {
	for (let i = 0; i < rounds; i += 1) {
		await new Promise((r) => setImmediate(r))
	}
}
class FakePort {
	constructor() {
		this.sent = []
		this.handlers = new Map()
		this.me = { id: '628999@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(n) {
		this.sent.push(n)
	}

	async query() {
		return node('iq', { type: 'result' }, [])
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	emitNode(tag, incoming) {
		for (const h of [...(this.handlers.get(tag) ?? [])]) {
			h(incoming)
		}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}
const makeService = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const seen = { join: [], tag: [], block: [], news: [] }
	bus.on('group.join-request', (p) => seen.join.push(p.participant))
	bus.on('group.member-tag.update', (p) => seen.tag.push(p.participant))
	bus.on('blocklist.update', (p) => seen.block.push(`${p.action}:${p.blocklist.join(',')}`))
	bus.on('newsletter-participants.update', (p) => seen.news.push(`${p.action ?? ''}:${p.user ?? ''}`))
	const service = new NotificationsService(port, bus)
	service.start()
	return { port, service, seen }
}
const gp2 = (children) => node('notification', { from: GROUP, id: 'N', t: '1700000000', type: 'w:gp2' }, children)

test('join-request: hosted then plain in one stanza emits once, plain id', async () => {
	const { port, service, seen } = makeService()
	port.emitNode('notification', gp2([
		node('request', {}, [node('participant', { jid: '628111@hosted' })]),
		node('request', {}, [node('participant', { jid: '628111@s.whatsapp.net' })])
	]))
	await flush()
	assert.deepEqual(seen.join, ['628111@s.whatsapp.net'])
	service.dispose()
})

test('member-tag: hosted then plain in one stanza emits once, plain id', async () => {
	const { port, service, seen } = makeService()
	port.emitNode('notification', gp2([
		node('member_tag', {}, [node('participant', { jid: '628111@hosted' })]),
		node('member_tag', {}, [node('participant', { jid: '628111@s.whatsapp.net' })])
	]))
	await flush()
	assert.deepEqual(seen.tag, ['628111@s.whatsapp.net'])
	service.dispose()
})

test('blocklist: hosted then plain same action emits once', async () => {
	const { port, service, seen } = makeService()
	port.emitNode('notification', node('notification', { from: 's.whatsapp.net', id: 'N', t: '1700000000', type: 'account_sync' }, [
		node('blocklist', {}, [
			node('item', { jid: '628111@hosted', action: 'block' }),
			node('item', { jid: '628111@s.whatsapp.net', action: 'block' })
		])
	]))
	await flush()
	assert.deepEqual(seen.block, ['block:628111@s.whatsapp.net'])
	service.dispose()
})

test('newsletter participant: hosted then plain emits once', async () => {
	const { port, service, seen } = makeService()
	port.emitNode('notification', node('notification', { from: CHANNEL, id: 'N', t: '1700000000', type: 'newsletter' }, [
		node('participant', { jid: '628111@hosted', action: 'add', role: 'subscriber' }),
		node('participant', { jid: '628111@s.whatsapp.net', action: 'add', role: 'subscriber' })
	]))
	await flush()
	assert.equal(seen.news.length, 1)
	service.dispose()
})
