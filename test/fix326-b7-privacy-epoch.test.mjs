// fix326-b7-privacy-epoch — batch 3.0.26 item 102
// (HB-631 addendum 22): PrivacyService.setPrivacy
// emitted across a dispose -> start cycle because only
// the disposed latch gated the emit. The emit now
// pins the lifecycle epoch. Trials fail without the
// fix; controls pin the same-lifecycle emit.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { PrivacyService } from '../dist/esm/services/privacy.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

class FakePort {
	constructor() {
		this.queries = []
		this.gate = null
	}

	sendNode() {}

	onNode() {
		return () => {}
	}

	async query(queried) {
		this.queries.push(queried)
		if (this.gate) {
			await this.gate
		}

		return node('iq', { type: 'result' }, [])
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net' } }
	}
}

const makePrivacy = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('settings.update', (payload) => events.push(payload))
	return { port, privacy: new PrivacyService(port, bus), events }
}

test('item 102: a write from before dispose -> start does not emit into the new lifecycle', async () => {
	const { port, privacy, events } = makePrivacy()
	let release
	port.gate = new Promise((resolve) => {
		release = resolve
	})
	const pending = privacy.setPrivacy('last', 'all')
	privacy.dispose()
	privacy.start()
	release()
	await pending
	assert.deepEqual(events, [])
	privacy.dispose()
})

test('item 102: controls — same-lifecycle writes emit, dispose-only writes do not', async () => {
	const { port, privacy, events } = makePrivacy()
	await privacy.setPrivacy('last', 'all')
	assert.deepEqual(events, [{ category: 'last', value: 'all' }])
	let release
	port.gate = new Promise((resolve) => {
		release = resolve
	})
	const pending = privacy.setPrivacy('online', 'all')
	privacy.dispose()
	release()
	await pending
	assert.equal(events.length, 1)
})
