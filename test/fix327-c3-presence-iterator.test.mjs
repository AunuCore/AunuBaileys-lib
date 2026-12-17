// fix327-c3-presence-iterator — batch 3.0.27 items
// 12 and 72 (presence mirror):
//   item 12 (HB-1004 addendum 321): the manual
//     chatstate walk left early without calling
//     iterator.return(), so a host generator's finally
//     cleanup never ran.
//   item 72 (HB-849 addendum 34): a group segment of
//     "0" named a ghost group on the presence surface
//     too — inbound chatstate facts and outbound
//     targets accepted 0@g.us.
// Trials fail without the fixes.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const USER = '628222@s.whatsapp.net'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

class FakePort {
	constructor() {
		this.sent = []
		this.handlers = new Map()
	}

	sendNode(sent) {
		this.sent.push(sent)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	emitNode(tag, incoming) {
		for (const handler of [...(this.handlers.get(tag) ?? [])]) {
			handler(incoming)
		}
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net', name: 'Tester' } }
	}
}

const makePresence = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('presence.update', (payload) => events.push(payload))
	const presence = new PresenceService(port, bus)
	presence.start()
	return { port, presence, events }
}

test('item 12: an early chatstate match closes the host iterator', () => {
	const { port, presence, events } = makePresence()
	let finallyRan = false
	const content = [node('composing')]
	content[Symbol.iterator] = function* () {
		try {
			yield node('composing')
			yield node('paused')
		} finally {
			finallyRan = true
		}
	}

	port.emitNode('chatstate', node('chatstate', { from: USER }, content))
	assert.equal(events.length, 1, 'the first chatstate still emits')
	assert.equal(finallyRan, true, "the walk must call iterator.return() so the generator's finally runs")
	presence.dispose()
})

test('item 12: a budget-stopped chatstate walk closes the host iterator', () => {
	const { port, presence, events } = makePresence()
	let finallyRan = false
	const content = []
	content[Symbol.iterator] = function* () {
		try {
			for (let index = 0; index < 20_000; index += 1) {
				yield node('junk')
			}
		} finally {
			finallyRan = true
		}
	}

	port.emitNode('chatstate', node('chatstate', { from: USER }, content))
	assert.equal(events.length, 0)
	assert.equal(finallyRan, true, 'the examined-budget exit must close the iterator too')
	presence.dispose()
})

test('item 12 control: a plain chatstate array still emits', () => {
	const { port, presence, events } = makePresence()
	port.emitNode('chatstate', node('chatstate', { from: USER }, [node('composing')]))
	assert.equal(events.length, 1)
	presence.dispose()
})

test('item 72: a group chatstate from 0@g.us states no typing fact', () => {
	const { port, presence, events } = makePresence()
	port.emitNode('chatstate', node('chatstate', { from: '0@g.us', participant: USER }, [node('composing')]))
	assert.equal(events.length, 0, 'the ghost group 0@g.us names no chat')
	presence.dispose()
})

test('item 72: an outbound presence target of 0@g.us refuses before sending', async () => {
	const { port, presence } = makePresence()
	await assert.rejects(
		presence.sendPresenceUpdate('composing', '0@g.us'),
		(error) => error instanceof KernelError && error.code === 'service/invalid-request'
	)
	assert.equal(port.sent.length, 0)
	presence.dispose()
})
