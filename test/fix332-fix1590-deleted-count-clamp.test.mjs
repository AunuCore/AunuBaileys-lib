// fix332-fix1590 — batch 3.0.32 item 22 (HB-974 addendum 83,
// run-3072): deleteProduct summed each batch's deleted_count
// answer unclamped, so a corrupt answer of 9999 for a two-id
// batch resolved as {deleted: 9999} — an impossible count
// reported as fact. Each batch's contribution is now clamped to
// the batch size. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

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

const makeBusiness = (deletedCount) => {
	const port = new FakePort()
	const business = new BusinessService(port)
	business.start()
	port.responder = () => iqResult([node('product_catalog_delete', { deleted_count: deletedCount })])
	return business
}

test('fix1590: an inflated deleted_count is clamped to the batch size', async () => {
	const business = makeBusiness('9999')
	assert.deepEqual(await business.deleteProduct(['p1', 'p2']), { deleted: 2 })
})

test('fix1590: the clamp binds per batch across a multi-batch delete', async () => {
	const business = makeBusiness('9999')
	const ids = Array.from({ length: 300 }, (_, i) => `p${i}`)
	assert.deepEqual(await business.deleteProduct(ids), { deleted: 300 }, 'the total never exceeds the ids requested')
})

test('fix1590 control: an honest partial count is reported as answered', async () => {
	const business = makeBusiness('1')
	assert.deepEqual(await business.deleteProduct(['p1', 'p2']), { deleted: 1 })
})

test('fix1590 control: a missing count still contributes zero', async () => {
	const business = makeBusiness(undefined)
	assert.deepEqual(await business.deleteProduct(['p1']), { deleted: 0 })
})
