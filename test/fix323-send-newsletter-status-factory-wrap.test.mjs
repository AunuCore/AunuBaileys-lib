// fix323-send-newsletter-status-factory-wrap.test.mjs — HB-676
// addendum 104 regression.
//
// The four makeNewsletterStatusSender handoffs (sendStatus,
// reactToStatus, revokeStatus, publishChannelStatus) let a
// port failure escape raw — a plain host Error, an async
// rejection, or a revoked thrown value reached the caller
// with no structured code, unlike the postStatus surface in
// the same module. Every handoff now takes the postStatus
// wrap: a KernelError keeps its code, anything else becomes
// newsletter-status/send-failed with a safe reason. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { makeNewsletterStatusSender } from '../dist/esm/services/newsletter-status.js'

const CHANNEL = '120363001@newsletter'

const revoked = () => {
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	return proxy
}

const calls = (sender) => [
	['sendStatus', () => sender.sendStatus({ jid: CHANNEL, content: { text: 'status' } })],
	['reactToStatus', () => sender.reactToStatus({ jid: CHANNEL, serverId: 'S1', reaction: '🔥' })],
	['revokeStatus', () => sender.revokeStatus({ jid: CHANNEL, serverId: 'S1' })],
	['publishChannelStatus', () => sender.publishChannelStatus({ jid: CHANNEL, id: 'P1', content: { text: 'status' } })]
]

const expectCode = async (promise, code, label) => {
	await assert.rejects(promise, (err) => err?.code === code, label)
}

test('HB-676 addendum 104: a plain port throw becomes send-failed on every factory handoff', async () => {
	const sender = makeNewsletterStatusSender({
		sendNode() {
			throw new Error('socket gone')
		},
		query() {
			throw new Error('socket gone')
		}
	})
	for (const [name, call] of calls(sender)) {
		await expectCode(call(), 'newsletter-status/send-failed', `${name}: plain throw wrapped`)
	}
})

test('HB-676 addendum 104: an async port rejection becomes send-failed on every factory handoff', async () => {
	const sender = makeNewsletterStatusSender({
		async sendNode() {
			throw new Error('socket gone')
		},
		async query() {
			throw new Error('socket gone')
		}
	})
	for (const [name, call] of calls(sender)) {
		await expectCode(call(), 'newsletter-status/send-failed', `${name}: async rejection wrapped`)
	}
})

test('HB-676 addendum 104: a revoked thrown value becomes send-failed, never a raw escape', async () => {
	const sender = makeNewsletterStatusSender({
		sendNode() {
			throw revoked()
		},
		query() {
			throw revoked()
		}
	})
	for (const [name, call] of calls(sender)) {
		await expectCode(call(), 'newsletter-status/send-failed', `${name}: revoked throw wrapped`)
	}
})

test('HB-676 addendum 104: a structured port failure keeps its code', async () => {
	const sender = makeNewsletterStatusSender({
		sendNode() {
			throw new KernelError('session/closed', 'the session is closed')
		},
		query() {
			throw new KernelError('iq/timeout', 'the query timed out')
		}
	})
	await expectCode(sender.sendStatus({ jid: CHANNEL, content: { text: 'status' } }), 'session/closed', 'sendStatus keeps the port code')
	await expectCode(sender.reactToStatus({ jid: CHANNEL, serverId: 'S1', reaction: '🔥' }), 'iq/timeout', 'reactToStatus keeps the port code')
})

test('HB-676 addendum 104 control: healthy handoffs still resolve', async () => {
	const sent = []
	const sender = makeNewsletterStatusSender({
		sendNode(node) {
			sent.push(node)
		},
		async query() {
			return { tag: 'iq', attrs: { type: 'result' }, content: [] }
		}
	})
	const node = await sender.sendStatus({ jid: CHANNEL, content: { text: 'status' } })
	assert.equal(node.attrs.to, CHANNEL)
	assert.equal(sent.length, 1)
})
