// fix332-fix1592 — batch 3.0.32 item 24 (HB-1004 addendum 374,
// run-3072): deleteProduct's head probed Array.isArray bare, so
// a revoked-proxy id list threw a raw TypeError instead of the
// service/invalid-request verdict the guard exists to produce.
// The probe is guarded now. Fully offline.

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
	port.responder = () => iqResult([node('product_catalog_delete', { deleted_count: '1' })])
	return { business, port }
}

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('fix1592: a revoked id list takes invalid-request, never a raw TypeError', async () => {
	const { business, port } = makeBusiness()
	const { proxy, revoke } = Proxy.revocable([], {})
	revoke()
	await assert.rejects(business.deleteProduct(proxy), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})

test('fix1592 control: a lone id string still takes invalid-request', async () => {
	const { business } = makeBusiness()
	await assert.rejects(business.deleteProduct('p1'), hasCode('service/invalid-request'))
})

test('fix1592 control: a healthy id list still deletes', async () => {
	const { business } = makeBusiness()
	assert.deepEqual(await business.deleteProduct(['p1']), { deleted: 1 })
})
