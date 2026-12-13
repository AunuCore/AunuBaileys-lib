// fix321-product-image-urls-bounds.test.mjs — batch 3.0.21 item 84
// HB-982 addendum 104: product imageUrls had no count or length cap
// and accepted empty/garbage entries in both directions — 5.000
// urls departed, empty and 'not a url' entries rode as <url> nodes,
// and a parse surfaced 3.000 urls whole. Sends now refuse past a
// unique-count cap, past the media locator length cap, and on any
// entry that is not a usable http(s) locator; parses cap the count
// under an examined budget and skip unusable entries.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BusinessService } from '../dist/esm/services/business.js'

const isInvalidRequest = (err) => err?.code === 'service/invalid-request'

const textNode = (tag, value) => ({ tag, attrs: {}, content: new TextEncoder().encode(value) })
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const productResponse = (imageUrls = []) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		node('product_catalog_add', {}, [
			node('product', {}, [
				textNode('id', 'p1'),
				textNode('name', 'Shoes'),
				node('media', {}, imageUrls.map((url) => node('image', {}, [textNode('url', url)])))
			])
		])
	]
})

const catalogResponse = (imageUrls) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		node('product_catalog', {}, [
			node('product', {}, [
				textNode('id', 'p1'),
				node('media', {}, imageUrls.map((url) => node('image', {}, [textNode('url', url)])))
			])
		])
	]
})

const makeBusiness = (responder) => {
	const queries = []
	const port = {
		async query(stanza) {
			queries.push(stanza)
			return responder(stanza)
		},
		sendNode: () => {},
		onNode: () => () => {},
		state: () => 'open',
		creds: () => undefined,
		signal: undefined,
		identity: undefined
	}
	return { business: new BusinessService(port), queries }
}

const sentImageUrls = (queries) => {
	const productNode = queries[0].content[0].content[0]
	const mediaNode = productNode.content.find((child) => child.tag === 'media')
	if (!mediaNode) {
		return []
	}

	return mediaNode.content.map((image) => new TextDecoder().decode(image.content[0].content))
}

test('HB-982 add. 104: a send past the image-url count cap is refused and sends nothing', async () => {
	const { business, queries } = makeBusiness(() => productResponse())
	const urls = Array.from({ length: 5000 }, (_, i) => `https://cdn.example.test/${i}.jpg`)
	await assert.rejects(() => business.createProduct({ name: 'Shoes', imageUrls: urls }), isInvalidRequest)
	assert.equal(queries.length, 0)
})

test('HB-982 add. 104: empty, garbage, and overlong entries are refused on send', async () => {
	const { business, queries } = makeBusiness(() => productResponse())
	for (const bad of ['', '   ', 'not a url', `https://cdn.example.test/${'x'.repeat(100_000)}`, 'ftp://cdn.example.test/a.jpg', 'https://cdn.example.test/a\u0007.jpg']) {
		await assert.rejects(() => business.createProduct({ name: 'Shoes', imageUrls: [bad] }), isInvalidRequest, JSON.stringify(bad.slice(0, 40)))
	}
	assert.equal(queries.length, 0)
})

test('HB-982 add. 104: duplicate urls depart once and a normal list still sends (control)', async () => {
	const { business, queries } = makeBusiness(() => productResponse())
	await business.createProduct({
		name: 'Shoes',
		imageUrls: ['https://cdn.example.test/a.jpg', 'https://cdn.example.test/a.jpg', 'https://cdn.example.test/b.jpg']
	})
	assert.deepEqual(sentImageUrls(queries), ['https://cdn.example.test/a.jpg', 'https://cdn.example.test/b.jpg'])
})

test('HB-982 add. 104: a parse caps the surfaced count and skips unusable entries', async () => {
	const urls = [
		'',
		'not a url',
		`https://cdn.example.test/${'x'.repeat(100_000)}`,
		...Array.from({ length: 3000 }, (_, i) => `https://cdn.example.test/${i}.jpg`)
	]
	const { business } = makeBusiness(() => catalogResponse(urls))
	const { products } = await business.getCatalog('628111@s.whatsapp.net')
	assert.equal(products.length, 1)
	assert.ok(products[0].imageUrls.length <= 32, `parse surfaced ${products[0].imageUrls.length} urls`)
	assert.equal(products[0].imageUrls[0], 'https://cdn.example.test/0.jpg')
	assert.ok(products[0].imageUrls.every((url) => url.length <= 8192 && url.startsWith('https://')))
})

test('HB-982 add. 104: a parse of a normal product surfaces its urls whole (control)', async () => {
	const { business } = makeBusiness(() => catalogResponse(['https://cdn.example.test/a.jpg', 'https://cdn.example.test/b.jpg']))
	const { products } = await business.getCatalog('628111@s.whatsapp.net')
	assert.deepEqual(products[0].imageUrls, ['https://cdn.example.test/a.jpg', 'https://cdn.example.test/b.jpg'])
})
