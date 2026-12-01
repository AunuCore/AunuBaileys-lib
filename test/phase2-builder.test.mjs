// Fase 2 — worker BUILDER SET: D-1487-A (MessageBuilder), D-1487-B
// (Ban Checker), D-1487-C (Rich Menu).
//
// Invariant D: every builder compiles ONLY into catalog-verified
// shapes through the shared encoder; facets with no recorded wire
// shape surface in `deferred`, never as invented fields and never as
// silent drops. Golden vectors live in
// spec/catalog-fragments/p2-builder.md and are asserted byte for byte
// against that fragment. The ban checker is PARTIAL by design: no
// provider port injected -> structured refusal; the external API's
// endpoint/formats are not recorded anywhere in this tree.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import {
	AIRichBuilder,
	ButtonBuilder,
	ButtonV2Builder,
	CarouselBuilder,
	MB,
	MESSAGE_BUILDER_VERSION,
	Toolkit
} from '../dist/esm/services/message-builder.js'
import { BanChecker, checkBan, normalizeBanCheckNumber } from '../dist/esm/services/ban-check.js'
import { buildRichMenu, RichMenuBuilder, sendRichMenu } from '../dist/esm/services/rich-menu.js'

const hex = (bytes) => Buffer.from(bytes).toString('hex')

// HB-616 addendum 2 (batch 3.0.3): build() now stamps the same
// per-instance messageSecret send() uses, so for secret-stamping kinds
// the wire bytes are the recorded golden shape PLUS the trailing
// messageSecret field (field 51: tag 9a02, inner field 3, 32 bytes)
// carrying exactly the secret the built message reports. The secret is
// random per builder instance, so the golden vector records the shape
// and this helper appends the instance's own stamp for an exact match.
const withStampedSecret = (goldenHex, built) => {
	assert.ok(built.messageSecret, 'a secret-stamping kind must report its stamped secret')
	assert.equal(built.messageSecret.length, 32)
	return `${goldenHex}9a02221a20${hex(built.messageSecret)}`
}
const fragmentText = readFileSync(new URL('../spec/catalog-fragments/p2-builder.md', import.meta.url), 'utf8')
const fragmentHexFor = (name) => {
	const match = new RegExp(`"name": "${name}",\\s*"shape": "[^"]*",\\s*"bytes": "([0-9a-f]+)"`).exec(fragmentText)
	assert.ok(match, `fragment carries a real hex vector named ${name}`)
	return match[1]
}

const structured = (fn, codePart) => {
	let caught
	try {
		fn()
	} catch (error) {
		caught = error
	}

	assert.ok(caught instanceof KernelError, `expected a KernelError, got ${caught}`)
	assert.ok(!(caught instanceof TypeError), 'must not be a raw TypeError')
	if (codePart !== undefined) {
		assert.ok(caught.code.includes(codePart), `code must include ${codePart}, got ${caught.code}`)
	}

	return caught
}

const structuredAsync = async (promise, codePart) => {
	let caught
	try {
		await promise
	} catch (error) {
		caught = error
	}

	assert.ok(caught instanceof KernelError, `expected a KernelError, got ${caught}`)
	assert.ok(!(caught instanceof TypeError), 'must not be a raw TypeError')
	if (codePart !== undefined) {
		assert.ok(caught.code.includes(codePart), `code must include ${codePart}, got ${caught.code}`)
	}

	return caught
}

const recordingSender = () => {
	const calls = []
	return {
		calls,
		send: async (jid, content) => {
			calls.push({ jid, content })
			return { id: 'SENT-1' }
		}
	}
}

// ---- D-1487-A: AIRich ---------------------------------------------------------

test('builder A: AIRich single text matches the fragment golden vector and the ai-rich shape', () => {
	const built = new AIRichBuilder().addText('Ringkasan hasil untukmu.').build()
	assert.deepEqual(built.content, { aiRichResponse: { text: 'Ringkasan hasil untukmu.' } })
	assert.deepEqual(built.deferred, [])
	assert.equal(hex(built.protoBytes), fragmentHexFor('builder-airich-basic'))
	assert.deepEqual(parseMessageProto(built.protoBytes).content, built.content)
})

test('builder A: AIRich title/footer/code/table/suggest are validated then deferred, never encoded', () => {
	const built = new AIRichBuilder()
		.setTitle('Judul')
		.setFooter('Catatan kaki')
		.addText('Isi utama.')
		.addCode('javascript', 'console.log(1)')
		.addTable([
			['A', 'B'],
			['1', '2']
		])
		.addSuggest(['Menu', 'Bantuan'])
		.build()
	assert.deepEqual(built.content, { aiRichResponse: { text: 'Isi utama.' } })
	assert.deepEqual(
		built.deferred.map((entry) => entry.kind),
		['title', 'footer', 'code', 'table', 'suggestions']
	)
})

test('builder A: AIRich without any text primitive refuses structurally', () => {
	structured(() => new AIRichBuilder().addCode('js', 'x()').build(), 'rich-no-encodable-primitive')
	structured(() => new AIRichBuilder().addText(''), 'builder-invalid-input')
	structured(() => new AIRichBuilder().addTable('bukan-array'), 'builder-invalid-input')
	structured(() => new AIRichBuilder().addTable([['ok'], 'bukan-array']), 'builder-invalid-input')
})

// ---- D-1487-A: Button ------------------------------------------------------------

test('builder A: Button compiles to the interactive shape and matches the golden vector', () => {
	const built = new ButtonBuilder()
		.setTitle('Select Menu')
		.setBody('Choose one of the options below.')
		.setFooter('Pick one')
		.addReply('Ping', 'ping')
		.build()
	assert.deepEqual(built.content, {
		interactive: {
			headerTitle: 'Select Menu',
			bodyText: 'Choose one of the options below.',
			footerText: 'Pick one',
			buttons: [{ name: 'cta', paramsJson: '{"id":"ping"}' }]
		}
	})
	assert.deepEqual(built.deferred, [])
	assert.equal(hex(built.protoBytes), withStampedSecret(fragmentHexFor('builder-button-basic'), built))
	assert.deepEqual(parseMessageProto(built.protoBytes).content, built.content)
})

test('builder A: Button URL/copy actions encode (D-1697-A); header image stays deferred per facet', () => {
	const built = new ButtonBuilder()
		.setBody('Pilih aksi.')
		.setImage('https://example.com/header.jpg')
		.addReply('Ping', 'ping')
		.addUrl('Open Website', 'https://example.com')
		.addCopy('Copy Code', 'KODE-1')
		.build()
	assert.deepEqual(built.content.interactive.buttons, [
		{ name: 'cta', paramsJson: '{"id":"ping"}' },
		{
			name: 'cta_url',
			paramsJson: '{"display_text":"Open Website","url":"https://example.com","merchant_url":"https://example.com"}'
		},
		{ name: 'cta_copy', paramsJson: '{"display_text":"Copy Code","id":"KODE-1","copy_code":"KODE-1"}' }
	])
	assert.deepEqual(
		built.deferred.map((entry) => entry.kind),
		['headerImage']
	)
	assert.deepEqual(parseMessageProto(built.protoBytes).content, built.content)
})

test('builder A: Button with only URL/copy actions builds; bad inputs fail structured', () => {
	const built = new ButtonBuilder().addUrl('Open', 'https://example.com').build()
	assert.deepEqual(built.content.interactive.buttons, [
		{
			name: 'cta_url',
			paramsJson: '{"display_text":"Open","url":"https://example.com","merchant_url":"https://example.com"}'
		}
	])
	assert.deepEqual(built.deferred, [])
	structured(() => new ButtonBuilder().addUrl('Open', 'bukan-url'), 'builder-invalid-input')
	structured(() => new ButtonBuilder().addReply('', 'x'), 'builder-invalid-input')
	structured(() => new ButtonBuilder().setImage('ftp://example.com/x.jpg'), 'builder-invalid-input')
	structured(() => new ButtonBuilder().build(), 'builder-no-encodable-content')
})

// ---- D-1487-A: ButtonV2 --------------------------------------------------------------

test('builder A: ButtonV2 compiles to the legacy buttons shape and matches the golden vector', () => {
	const built = new ButtonV2Builder()
		.setBody('Choose an action.')
		.setFooter('Footer V2')
		.addButton('Menu', 'menu')
		.addButton('Ping', 'ping')
		.build()
	assert.deepEqual(built.content, {
		buttons: {
			contentText: 'Choose an action.',
			footerText: 'Footer V2',
			buttons: [
				{ buttonId: 'menu', displayText: 'Menu' },
				{ buttonId: 'ping', displayText: 'Ping' }
			]
		}
	})
	assert.equal(hex(built.protoBytes), withStampedSecret(fragmentHexFor('builder-buttonv2-basic'), built))
	assert.deepEqual(parseMessageProto(built.protoBytes).content, built.content)
})

test('builder A: ButtonV2 title/subtitle/thumbnail deferred; missing body or buttons refused', () => {
	const built = new ButtonV2Builder()
		.setTitle('Judul')
		.setSubtitle('Subjudul')
		.setThumbnail('https://example.com/thumb.jpg')
		.setBody('Isi.')
		.addButton('OK', 'ok')
		.build()
	assert.deepEqual(
		built.deferred.map((entry) => entry.kind),
		['title', 'subtitle', 'thumbnail']
	)
	structured(() => new ButtonV2Builder().addButton('OK', 'ok').build(), 'builder-invalid-input')
	structured(() => new ButtonV2Builder().setBody('Isi.').build(), 'builder-invalid-input')
})

// ---- D-1487-A: Carousel -----------------------------------------------------------------

test('builder A: Carousel compiles two media cards and matches the golden vector', () => {
	const card1 = new ButtonBuilder().setImage('https://example.com/card1.jpg').setBody('First card').addReply('Select', 'card_1').toCard()
	const card2 = new ButtonBuilder().setImage('https://example.com/card2.jpg').setBody('Second card').addReply('Select', 'card_2').toCard()
	const built = new CarouselBuilder().setBody('Choose one of the cards below.').setFooter('Carousel footer').addCard([card1, card2]).build()
	assert.equal(built.content.interactive.cards.length, 2)
	assert.deepEqual(
		built.deferred.map((entry) => entry.kind),
		['headerImage', 'headerImage']
	)
	assert.equal(hex(built.protoBytes), withStampedSecret(fragmentHexFor('builder-carousel-basic'), built))
	assert.deepEqual(parseMessageProto(built.protoBytes).content, built.content)
})

test('builder A: Carousel enforces the recorded media-header rule per card', () => {
	const bare = new ButtonBuilder().setBody('Tanpa gambar').addReply('Pilih', 'x').toCard()
	structured(() => new CarouselBuilder().addCard([bare]).build(), 'builder-card-missing-media')
	structured(() => new CarouselBuilder().build(), 'builder-invalid-input')
	structured(() => new CarouselBuilder().addCard([{ bukan: 'kartu' }]), 'builder-invalid-input')
})

// ---- D-1487-A: namespace, send port, toolkit ------------------------------------------------

test('builder A: MB namespace groups the recorded builders and version 4.7', () => {
	assert.equal(MESSAGE_BUILDER_VERSION, '4.7')
	assert.equal(MB.VERSION, '4.7')
	assert.equal(MB.AIRich, AIRichBuilder)
	assert.equal(MB.Button, ButtonBuilder)
	assert.equal(MB.ButtonV2, ButtonV2Builder)
	assert.equal(MB.Carousel, CarouselBuilder)
	assert.equal(MB.Toolkit, Toolkit)
})

test('builder A: send() delivers the built content through the injected sender port', async () => {
	const sender = recordingSender()
	const result = await new ButtonBuilder(sender).setBody('Halo.').addReply('Ping', 'ping').send('628111@s.whatsapp.net')
	assert.deepEqual(result, { id: 'SENT-1' })
	assert.equal(sender.calls.length, 1)
	assert.equal(sender.calls[0].jid, '628111@s.whatsapp.net')
	assert.deepEqual(sender.calls[0].content, {
		interactive: { bodyText: 'Halo.', buttons: [{ name: 'cta', paramsJson: '{"id":"ping"}' }] }
	})
})

test('builder A: send() without a sender port refuses structurally; toolkit preview is deferred', async () => {
	await structuredAsync(new ButtonBuilder().setBody('Halo.').send('628111@s.whatsapp.net'), 'builder-no-sender')
	await structuredAsync(new ButtonBuilder(recordingSender()).setBody('Halo.').send('bukan-jid'), 'builder-invalid-input')
	structured(() => Toolkit.getMp4Preview({ url: 'https://example.com/v.mp4' }), 'builder-toolkit-deferred')
})

// ---- D-1487-B: Ban Checker ----------------------------------------------------------------------

test('builder B: number normalisation strips +, spaces, dashes, JID and device suffixes', () => {
	assert.equal(normalizeBanCheckNumber('+62 812-3456-7890'), '6281234567890')
	assert.equal(normalizeBanCheckNumber('6281234567890@s.whatsapp.net'), '6281234567890')
	assert.equal(normalizeBanCheckNumber('6281234567890:3@s.whatsapp.net'), '6281234567890')
	structured(() => normalizeBanCheckNumber('123'), 'ban-check-invalid-number')
	structured(() => normalizeBanCheckNumber('bukan nomor'), 'ban-check-invalid-number')
	structured(() => normalizeBanCheckNumber(''), 'ban-check-invalid-number')
	structured(() => normalizeBanCheckNumber(6281234567890), 'ban-check-invalid-number')
	structured(() => normalizeBanCheckNumber('1234567890123456'), 'ban-check-invalid-number')
})

test('builder B: without a provider the check is DEFERRED via a structured refusal', async () => {
	const error = await structuredAsync(new BanChecker().check('6281234567890'), 'ban-check-no-provider')
	assert.equal(error.code, 'service/ban-check-no-provider')
	await structuredAsync(checkBan('6281234567890'), 'ban-check-no-provider')
})

test('builder B: an injected provider answers through the port and the result is structured', async () => {
	const seen = []
	const provider = async (number) => {
		seen.push(number)
		return { banned: true, detail: 'reported by provider' }
	}

	const result = await checkBan('+62 812-3456-7890', provider)
	assert.deepEqual(seen, ['6281234567890'])
	assert.equal(result.number, '6281234567890')
	assert.equal(result.banned, true)
	assert.equal(result.detail, 'reported by provider')
	assert.equal(result.official, false)
	assert.equal(typeof result.checkedAt, 'number')

	const clean = await new BanChecker(async () => ({ banned: false })).check('6281234567890')
	assert.equal(clean.banned, false)
	assert.equal('detail' in clean, false)
})

test('builder B: provider failures and malformed answers are wrapped structurally', async () => {
	await structuredAsync(
		new BanChecker(async () => {
			throw new Error('provider down')
		}).check('6281234567890'),
		'ban-check-provider-failed'
	)
	await structuredAsync(new BanChecker(async () => ({ banned: 'ya' })).check('6281234567890'), 'ban-check-invalid-response')
	await structuredAsync(new BanChecker(async () => null).check('6281234567890'), 'ban-check-invalid-response')
	await structuredAsync(new BanChecker(async () => ({ banned: false, detail: 7 })).check('6281234567890'), 'ban-check-invalid-response')
})

// ---- D-1487-C: Rich Menu ---------------------------------------------------------------------------

const richMenuSpec = {
	header: { disclaimer: true, disclaimerText: 'example.com/menu', title: 'Menu Kaya' },
	body: { title: 'Select Option', buttons: ['Menu 1', 'Menu 2'] },
	footer: { text: 'Community', url: 'https://example.com/community' }
}

test('builder C: rich menu compiles the recorded spec into the interactive shape (golden vector)', () => {
	const built = buildRichMenu(richMenuSpec)
	assert.deepEqual(built.content, {
		interactive: {
			headerTitle: 'Menu Kaya',
			bodyText: 'Select Option',
			buttons: [
				{ name: 'cta', paramsJson: '{"id":"Menu 1"}' },
				{ name: 'cta', paramsJson: '{"id":"Menu 2"}' }
			],
			footerText: 'Community'
		}
	})
	assert.deepEqual(
		built.deferred.map((entry) => entry.kind),
		['headerDisclaimer', 'footerUrl']
	)
	assert.equal(hex(built.protoBytes), fragmentHexFor('rich-menu-basic'))
	assert.deepEqual(parseMessageProto(built.protoBytes).content, built.content)
})

test('builder C: RichMenuBuilder fluent form builds the identical bytes as the spec function', () => {
	const viaClass = new RichMenuBuilder()
		.setHeader(richMenuSpec.header)
		.setBody(richMenuSpec.body)
		.setFooter(richMenuSpec.footer)
		.build()
	assert.equal(hex(viaClass.protoBytes), hex(buildRichMenu(richMenuSpec).protoBytes))
	structured(() => new RichMenuBuilder().build(), 'rich-menu-invalid-spec')
})

test('builder C: malformed specs fail structured, never raw', () => {
	structured(() => buildRichMenu({}), 'rich-menu-invalid-spec')
	structured(() => buildRichMenu({ body: { title: 'X', buttons: [] } }), 'rich-menu-invalid-spec')
	structured(() => buildRichMenu({ body: { title: 'X', buttons: ['ok', ''] } }), 'rich-menu-invalid-spec')
	structured(() => buildRichMenu({ body: { title: 'X', buttons: ['ok'] }, footer: { text: 'F', url: 'bukan-url' } }), 'rich-menu-invalid-spec')
	structured(() => buildRichMenu({ header: { disclaimer: 'ya' }, body: { title: 'X', buttons: ['ok'] } }), 'rich-menu-invalid-spec')
	structured(() => buildRichMenu('bukan-objek'), 'rich-menu-invalid-spec')
})

test('builder C: sendRichMenu delivers through the sender port and returns the built menu', async () => {
	const sender = recordingSender()
	const built = await sendRichMenu(sender, '628111@s.whatsapp.net', richMenuSpec)
	assert.equal(sender.calls.length, 1)
	assert.deepEqual(sender.calls[0].content, built.content)
	await structuredAsync(sendRichMenu(sender, 'bukan-jid', richMenuSpec), 'rich-menu-invalid-spec')
	await structuredAsync(new RichMenuBuilder().setBody(richMenuSpec.body).send('628111@s.whatsapp.net'), 'rich-menu-no-sender')
})
