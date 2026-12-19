// fix1400 (HB-1004 addendum 349): sendForwardChannel judged
// its send port on typeof alone — a revoked callable send
// passed the verdict and reported send-forward-failed where
// an absent port takes send-forward-no-transport. The
// verdict now takes the liveness probe the same file
// already applies to its sleep port.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NewsletterService } from '../dist/esm/services/newsletter.js'

const CHANNEL = '120363999999999999@newsletter'
const INFO = { newsletterJid: CHANNEL, newsletterName: 'Kanal Uji' }
const CONTENT = { extendedText: { text: 'halo' } }

const revokedFunction = () => {
	const revocable = Proxy.revocable(() => {}, {})
	revocable.revoke()
	return revocable.proxy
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

test('fix1400: a revoked forward send takes the no-transport verdict', async () => {
	const newsletter = new NewsletterService(makePort())
	await assert.rejects(
		newsletter.sendForwardChannel(CHANNEL, CONTENT, INFO, { send: revokedFunction() }),
		(err) => err.code === 'service/send-forward-no-transport'
	)
})

test('fix1400 control: a live sender still delegates, and a failing live sender keeps send-forward-failed', async () => {
	const newsletter = new NewsletterService(makePort())
	const sent = []
	await newsletter.sendForwardChannel(CHANNEL, CONTENT, INFO, {
		send: async (jid, content) => {
			sent.push([jid, content])
			return { ok: true }
		}
	})
	assert.equal(sent.length, 1)
	assert.equal(sent[0][0], CHANNEL)

	await assert.rejects(
		newsletter.sendForwardChannel(CHANNEL, CONTENT, INFO, {
			send: async () => {
				throw new Error('wire down')
			}
		}),
		(err) => err.code === 'service/send-forward-failed'
	)
})
