// fix332-fix1593 — batch 3.0.32 item 25 (HB-908 addendum 2,
// run-3072): createProduct spread its input into a wrapper
// before the boundary guard ran, and spreading null yields {} —
// so an absent product sailed past toProductNode's guard as an
// empty product query and resolved. The input is now judged as
// the caller's actual value before any spread. Fully offline.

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
	port.responder = () => iqResult([node('product_catalog_add', {}, [node('product', {}, [node('id', {}, 'p1')])])])
	return { business, port }
}

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

for (const [label, input] of [['null', null], ['undefined', undefined], ['an array', []], ['a string', 'produk']]) {
	test(`fix1593: createProduct(${label}) refuses before any query`, async () => {
		const { business, port } = makeBusiness()
		await assert.rejects(business.createProduct(input), hasCode('service/invalid-request'))
		assert.equal(port.queries.length, 0, 'no empty product query left')
	})
}

test('fix1593 control: updateProduct(null) already refused the same way', async () => {
	const { business, port } = makeBusiness()
	await assert.rejects(business.updateProduct('p1', null), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})

test('fix1593 control: a healthy product still creates', async () => {
	const { business, port } = makeBusiness()
	const created = await business.createProduct({ name: 'X', price: 15000 })
	assert.equal(created.id, 'p1')
	assert.equal(port.queries.length, 1)
})
