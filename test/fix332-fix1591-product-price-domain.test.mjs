// fix332-fix1591 — batch 3.0.32 item 23 (HB-974 addendum 84,
// run-3072): the product price domain judged finiteness only, so
// 1e21 rode the wire as "1e+21", -500 as "-500", and 15000.99 was
// silently truncated to "15000". A price is now a non-negative
// safe-integer minor-unit amount or a structured refusal.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { BusinessService } from '../dist/esm/services/business.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)

class FakePort {
	constructor() {
		this.queries = []
		this.responder = null
	}
	sendNode() {}
	async query(q) {
		this.queries.push(q)
		return this.responder(q)
	}
	onNode() { return () => {} }
	state() { return 'registered' }
	creds() { return { me: { id: '628111@s.whatsapp.net' }, registrationId: 42 } }
	get signal() { return undefined }
	get identity() { return undefined }
}

const makeBusiness = () => {
	const port = new FakePort()
	const business = new BusinessService(port)
	business.start()
	const wire = { price: undefined }
	port.responder = (q) => {
		const productNode = q.content[0].content[0]
		const priceNode = productNode.content.find((c) => c.tag === 'price')
		wire.price = priceNode ? Buffer.from(priceNode.content).toString() : undefined
		return iqResult([node('product_catalog_add', {}, [node('product', {}, [node('id', {}, 'p1')])])])
	}
	return { business, port, wire }
}

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

for (const [label, price] of [['exponent form 1e21', 1e21], ['negative -500', -500], ['fractional 15000.99', 15000.99], ['past the safe range', Number.MAX_SAFE_INTEGER + 1]]) {
	test(`fix1591: ${label} refuses before any query`, async () => {
		const { business, port } = makeBusiness()
		await assert.rejects(business.createProduct({ name: 'X', price }), hasCode('service/invalid-request'))
		assert.equal(port.queries.length, 0, 'no product query left')
	})
}

test('fix1591 control: an integer price rides the wire in decimal', async () => {
	const { business, wire } = makeBusiness()
	await business.createProduct({ name: 'X', price: 15000 })
	assert.equal(wire.price, '15000')
})

test('fix1591 control: a zero price is a stated value', async () => {
	const { business, wire } = makeBusiness()
	await business.createProduct({ name: 'X', price: 0 })
	assert.equal(wire.price, '0')
})

test('fix1591 control: updateProduct takes the same price domain', async () => {
	const { business, port } = makeBusiness()
	await assert.rejects(business.updateProduct('p1', { price: -1 }), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})
