// fix324-groups-boundary-deref.test.mjs — batch 3.0.24
// item 27 (HB-1004 addendum 257): boundary deref/spread/
// render ran unguarded in buildForwardChannelContent,
// IqClient.queryIq, formatJid and ChatsService.encodeIndex
// — unreadable host values escaped raw and wrong-typed
// values encoded silently into fabricated indexes. Trials
// fail without the fix; controls pin healthy shapes.

import assert from 'node:assert/strict'
import test from 'node:test'

import { formatJid } from '../dist/esm/kernel/codec/jid.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { IqClient } from '../dist/esm/services/iq.js'
import { buildForwardChannelContent } from '../dist/esm/services/newsletter.js'

const CHANNEL = '120363000000000111@newsletter'
const hasCode = (code) => (err) => err && err.code === code

const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}

const info = { newsletterJid: CHANNEL, newsletterName: 'Kanal Uji' }

test('item 27: forward content inner getter and spread traps refuse structurally', () => {
	const getterContent = {}
	Object.defineProperty(getterContent, 'extendedText', {
		enumerable: true,
		get() {
			throw new Error('inner boom')
		}
	})
	assert.throws(() => buildForwardChannelContent(getterContent, info), hasCode('service/invalid-request'))

	const spreadTrap = new Proxy(
		{ extendedText: { text: 'halo' } },
		{
			get(target, prop, receiver) {
				if (prop === 'extendedText') {
					return new Proxy(target.extendedText, {
						ownKeys() {
							throw new Error('ownKeys boom')
						}
					})
				}

				return Reflect.get(target, prop, receiver)
			}
		}
	)
	assert.throws(() => buildForwardChannelContent(spreadTrap, info), hasCode('service/invalid-request'))
})

test('item 27: queryIq refuses malformed requests structurally', async () => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const iq = new IqClient(port)
	await assert.rejects(() => iq.queryIq(null), hasCode('service/invalid-request'))
	await assert.rejects(() => iq.queryIq({ to: 's.whatsapp.net', xmlns: 'w:test', type: 'get', children: 42 }), hasCode('service/invalid-request'))
	await assert.rejects(
		() => iq.queryIq({ to: 's.whatsapp.net', xmlns: 'w:test', type: 'get', children: revoked([]) }),
		hasCode('service/invalid-request')
	)
	const throwingAttrs = {}
	Object.defineProperty(throwingAttrs, 'x', {
		enumerable: true,
		get() {
			throw new Error('attrs boom')
		}
	})
	await assert.rejects(
		() => iq.queryIq({ to: 's.whatsapp.net', xmlns: 'w:test', type: 'get', extraAttrs: throwingAttrs }),
		hasCode('service/invalid-request')
	)
	await assert.rejects(() => iq.queryIq({ to: 42, xmlns: 'w:test', type: 'get' }), hasCode('service/invalid-request'))
	await assert.rejects(() => iq.queryIq({ to: 's.whatsapp.net', xmlns: 'w:test', type: 'delete' }), hasCode('service/invalid-request'))
	const ok = await iq.queryIq({ to: 's.whatsapp.net', xmlns: 'w:test', type: 'get', child: { tag: 'ping', attrs: {} } })
	assert.equal(ok.tag, 'iq', 'control: a healthy request resolves')
})

test('item 27: formatJid renders an unreadable device defensively', () => {
	assert.throws(() => formatJid('628111', 's.whatsapp.net', revoked({})), hasCode('codec/invalid-jid-device'))
	assert.throws(() => formatJid('628111', 's.whatsapp.net', Object.create(null)), hasCode('codec/invalid-jid-device'))
	assert.equal(formatJid('628111', 's.whatsapp.net', 7), '628111:7@s.whatsapp.net', 'control: a valid device formats')
})

test('item 27: encodeIndex judges shape before encoding', () => {
	assert.throws(() => ChatsService.encodeIndex(42), hasCode('service/invalid-request'))
	assert.throws(() => ChatsService.encodeIndex(null), hasCode('service/invalid-request'))
	assert.throws(() => ChatsService.encodeIndex(['archive', 42]), hasCode('service/invalid-request'))
	const circular = ['archive']
	circular.push(circular)
	assert.throws(() => ChatsService.encodeIndex(circular), hasCode('service/invalid-request'))
	assert.throws(() => ChatsService.encodeIndex(revoked(['archive'])), hasCode('service/invalid-request'))
	const throwingElement = ['archive']
	Object.defineProperty(throwingElement, '0', {
		enumerable: true,
		get() {
			throw new Error('element boom')
		}
	})
	assert.throws(() => ChatsService.encodeIndex(throwingElement), hasCode('service/invalid-request'))
	assert.equal(
		new TextDecoder().decode(ChatsService.encodeIndex(['archive', '628111@s.whatsapp.net'])),
		'["archive","628111@s.whatsapp.net"]',
		'control: a string index encodes byte-identically'
	)
})

test('item 27 control: healthy forward content still merges', () => {
	const merged = buildForwardChannelContent({ extendedText: { text: 'halo' } }, info)
	assert.equal(merged.extendedText.forwardedNewsletter.newsletterJid, CHANNEL)
})
