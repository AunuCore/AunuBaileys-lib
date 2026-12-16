// fix325-g2-business-mex.test.mjs — batch 3.0.25 G2 item 100
// (HB-1072): the recorded Mex catalog reads answer first with
// the recorded query ids/variables; the iq read remains the
// fallback. No query shape is invented.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BusinessService } from '../dist/esm/services/business.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iqResult = (content) => node('iq', { type: 'result' }, content)
const BIZ = '628111@s.whatsapp.net'

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = null
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return this.responder(queriedNode)
	}

	onNode(tag, handler) {
		this.handlers.set(tag, handler)
		return () => this.handlers.delete(tag)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net' } }
	}
}

const variablesOf = (port, index = 0) => JSON.parse(new TextDecoder().decode(port.queries[index].content[0].content)).variables
const queryIdOf = (port, index = 0) => port.queries[index].content[0].attrs.query_id

const CATALOG_PAYLOAD = {
	xwa_product_catalog_get_product_catalog: {
		product_catalog: {
			products: [
				{
					id: 'p1',
					name: 'Sepatu',
					description: 'Sepatu lari',
					retailer_id: 'SKU-1',
					url: 'https://example.com/p1',
					price: '15000',
					currency: 'IDR',
					is_hidden: 'true',
					media: {
						images: [
							{ request_image_url: 'https://cdn.example.com/a.jpg' },
							{ original_image_url: 'https://cdn.example.com/a.jpg' },
							{ request_image_url: 'not a url' }
						]
					},
					status_info: { status: 'approved' }
				},
				{ id: 'p2', price: 'garbage' },
				{ name: 'no id' }
			],
			paging: { after: 'CURSOR-2' }
		}
	}
}

test('item 100: getCatalog answers through the recorded Mex query and maps the recorded fields', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('result', {}, JSON.stringify({ data: CATALOG_PAYLOAD }))])
	const business = new BusinessService(port)
	const catalog = await business.getCatalog(BIZ, 5)
	assert.equal(port.queries.length, 1)
	assert.equal(queryIdOf(port), '29516483177936279')
	assert.deepEqual(variablesOf(port), {
		request: {
			product_catalog: { jid: BIZ, allow_shop_source: 'ALLOWSHOPSOURCE_TRUE', width: '100', height: '100', limit: '5' }
		}
	})
	assert.equal(catalog.nextPageCursor, 'CURSOR-2')
	assert.equal(catalog.products.length, 2, 'the id-less product states nothing')
	assert.deepEqual(catalog.products[0], {
		id: 'p1',
		isHidden: true,
		imageUrls: ['https://cdn.example.com/a.jpg'],
		name: 'Sepatu',
		description: 'Sepatu lari',
		retailerId: 'SKU-1',
		url: 'https://example.com/p1',
		currency: 'IDR',
		price: 15000,
		reviewStatus: 'approved'
	})
	assert.equal(catalog.products[1].price, undefined, 'an unusable price is omitted, never fabricated as 0')
})

test('item 100: getCollections answers through the recorded Mex query with the status facet', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node(
				'result',
				{},
				JSON.stringify({
					data: {
						xwa_product_catalog_get_collections: {
							collections: [
								{
									id: 'c1',
									name: 'Koleksi',
									products: [{ id: 'p9', name: 'Produk' }],
									status_info: { status: 'approved', can_appeal: true }
								}
							]
						}
					}
				})
			)
		])
	const business = new BusinessService(port)
	const { collections } = await business.getCollections(BIZ, 7)
	assert.equal(queryIdOf(port), '29398139243143451')
	assert.deepEqual(variablesOf(port), {
		request: { collections: { biz_jid: BIZ, collection_limit: '7', item_limit: '7', width: '100', height: '100' } }
	})
	assert.equal(collections.length, 1)
	assert.deepEqual(collections[0].status, { status: 'approved', canAppeal: true })
	assert.equal(collections[0].products[0].id, 'p9')
})

test('item 100: an unanswered Mex read falls back to the recorded iq read', async () => {
	const port = new FakePort()
	port.responder = (queryNode) => {
		if (queryNode.attrs.xmlns === 'w:mex') {
			return iqResult([node('result', {}, JSON.stringify({ data: {} }))])
		}

		return iqResult([node('product_catalog', {}, [node('product', {}, [node('id', {}, 'p1'), node('name', {}, 'Shoes')])])])
	}
	const business = new BusinessService(port)
	const catalog = await business.getCatalog(BIZ)
	assert.equal(catalog.products.length, 1)
	assert.equal(port.queries.length, 2)
	assert.equal(port.queries[1].attrs.xmlns, 'w:biz:catalog')
})
