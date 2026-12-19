// fix1502 (HB-631 addendum 27): ContactsService was blind to its own
// lifecycle generation — a blocklist write whose query was still in
// flight across a dispose+start emitted its stale update into the new
// lifecycle, inverting the host-visible order (the new lifecycle's
// unblock landed first, the dead lifecycle's block last). The epoch
// guard now suppresses stale-generation emits and patches while the
// in-flight call still resolves for its own caller.
import assert from 'node:assert/strict'
import test from 'node:test'
import { TypedBus } from '../dist/esm/bus/index.js'
import { ContactsService } from '../dist/esm/services/contacts.js'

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
		this.queries = []
		this.handlers = new Map()
		this.responder = null
		this.me = { id: '628999@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(n) {
		this.sent.push(n)
	}

	async query(n) {
		this.queries.push(n)
		if (!this.responder) {
			throw new Error('no responder')
		}

		return this.responder(n)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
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
const resultIq = () => node('iq', { type: 'result' }, [])

test('a blocklist write stranded across dispose+start emits nothing stale', async () => {
	const port = new FakePort()
	let releaseBlock
	let firstQuery = true
	port.responder = () => {
		if (firstQuery) {
			firstQuery = false
			return new Promise((r) => {
				releaseBlock = () => r(resultIq())
			})
		}

		return resultIq()
	}
	const bus = new TypedBus()
	const events = []
	bus.on('blocklist.update', (p) => events.push(`${p.action}:${p.blocklist.join(',')}`))
	const contacts = new ContactsService(port, bus, { applyPatch: async () => {} })
	contacts.start()
	let staleOutcome = 'pending'
	const stale = contacts.updateBlockStatus('628111@s.whatsapp.net', 'block').then(
		() => {
			staleOutcome = 'resolved'
		},
		(e) => {
			staleOutcome = `threw:${e?.code ?? e?.name ?? '?'}`
		}
	)
	await flush()
	contacts.dispose()
	contacts.start()
	await contacts.updateBlockStatus('628111@s.whatsapp.net', 'unblock')
	assert.deepEqual(events, ['unblock:628111@s.whatsapp.net'])
	releaseBlock()
	await stale
	await flush()
	// The dead lifecycle's block never lands after the unblock, and
	// its caller still resolves — only the emit is suppressed.
	assert.deepEqual(events, ['unblock:628111@s.whatsapp.net'])
	assert.equal(staleOutcome, 'resolved')
	contacts.dispose()
})

test('control: without a restart the block emits exactly once', async () => {
	const port = new FakePort()
	port.responder = () => resultIq()
	const bus = new TypedBus()
	const events = []
	bus.on('blocklist.update', (p) => events.push(p.action))
	const contacts = new ContactsService(port, bus, { applyPatch: async () => {} })
	contacts.start()
	await contacts.updateBlockStatus('628111@s.whatsapp.net', 'block')
	await flush()
	assert.deepEqual(events, ['block'])
	contacts.dispose()
})
