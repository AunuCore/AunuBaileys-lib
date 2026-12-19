// fix1399 (HB-1018 addendum 117): raw 512 slices on the
// newsletter surfaces (fetchUpdates key echo, channel-status
// key echo and error-text cap) cut surrogate pairs in half,
// and the KernelError sanitizer echoed the manufactured
// U+FFFD. The caps now use the kernel well-formed renderer.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { ChannelStatusService } from '../dist/esm/services/newsletter-status.js'

const ASTRAL = '\u{1F600}'
const CHANNEL = '120363999999999999@newsletter'
const STRADDLE_KEY = `${'k'.repeat(511)}${ASTRAL}tail`

const capture = (fn) => {
	try {
		fn()
	} catch (err) {
		return err
	}
	throw new Error('expected a throw')
}
const captureAsync = async (fn) => {
	try {
		await fn()
	} catch (err) {
		return err
	}
	throw new Error('expected a throw')
}

const makePort = () => ({
	sendNode() {},
	onNode: () => () => {},
	async query() {
		return { tag: 'iq', attrs: { type: 'result' }, content: [] }
	},
	state: () => 'open',
	creds: () => ({ me: { id: '628111@s.whatsapp.net', name: 'Tester' }, registrationId: 42 })
})

test('fix1399: the fetchUpdates key echo drops a straddling astral character whole', async () => {
	const newsletter = new NewsletterService(makePort())
	newsletter.start()
	try {
		const err = await captureAsync(() => newsletter.fetchUpdates(CHANNEL, { [STRADDLE_KEY]: 1 }))
		assert.ok(!err.message.includes('�'), 'no manufactured replacement artifact')
		assert.ok(err.message.includes('k'.repeat(511)), 'the capped key rides whole up to the boundary')
		assert.ok(!err.message.includes(ASTRAL), 'the straddling pair is dropped, not halved')
	} finally {
		newsletter.dispose()
	}
})

test('fix1399: the channel-status key echo drops a straddling astral character whole', async () => {
	const service = new ChannelStatusService(makePort(), async () => ({ id: CHANNEL, viewerRole: 'OWNER' }))
	service.start()
	try {
		const err = await captureAsync(() => service.postStatus({ jid: CHANNEL, content: { text: 'hi' }, [STRADDLE_KEY]: 1 }))
		assert.ok(!err.message.includes('�'), 'no manufactured replacement artifact')
		assert.ok(!err.message.includes(ASTRAL), 'the straddling pair is dropped, not halved')
	} finally {
		service.dispose()
	}
})

test('fix1399: the channel-status error-text cap drops a straddling astral character whole', async () => {
	const service = new ChannelStatusService(makePort(), async () => {
		throw new Error(`${'a'.repeat(511)}${ASTRAL}${'b'.repeat(32)}`)
	})
	service.start()
	try {
		const err = await captureAsync(() => service.postTextStatus(CHANNEL, 'hi'))
		assert.equal(err.context?.reason, 'a'.repeat(511), 'the dangling high surrogate is dropped, not replaced')
	} finally {
		service.dispose()
	}
})

test('fix1399 control: a pair fully inside the cap survives', async () => {
	const newsletter = new NewsletterService(makePort())
	newsletter.start()
	try {
		const insideKey = `${'k'.repeat(510)}${ASTRAL}tail`
		const err = await captureAsync(() => newsletter.fetchUpdates(CHANNEL, { [insideKey]: 1 }))
		assert.ok(err.message.includes(ASTRAL), 'the whole pair survives inside the cap')
	} finally {
		newsletter.dispose()
	}
})
