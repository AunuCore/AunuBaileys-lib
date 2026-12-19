// fix332-fix1589 — batch 3.0.32 item 21 (HB-631 addendum 31,
// run-3072): deleteProduct checked the dispose latch only at its
// head, so a dispose landing while batch one was in flight did
// not stop batches two and three — a dead service kept issuing
// delete queries and resolved with the summed count. The latch
// is now re-judged at every batch head. Fully offline.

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

test('fix1589: a dispose mid-loop stops the next batch', async () => {
	const port = new FakePort()
	const business = new BusinessService(port)
	business.start()
	let calls = 0
	port.responder = () => {
		calls += 1
		if (calls === 1) business.dispose()
		return iqResult([node('product_catalog_delete', { deleted_count: '256' })])
	}
	const ids = Array.from({ length: 600 }, (_, i) => `p${i}`)
	await assert.rejects(
		business.deleteProduct(ids),
		(err) => err instanceof KernelError && err.code === 'service/disposed',
		'the disposed service refuses before the next query'
	)
	assert.equal(port.queries.length, 1, 'no delete query left after dispose')
})

test('fix1589 control: an undisposed delete runs every batch', async () => {
	const port = new FakePort()
	const business = new BusinessService(port)
	business.start()
	port.responder = () => iqResult([node('product_catalog_delete', { deleted_count: '256' })])
	const ids = Array.from({ length: 600 }, (_, i) => `p${i}`)
	const result = await business.deleteProduct(ids)
	assert.equal(port.queries.length, 3)
	assert.equal(result.deleted, 600, 'each batch contributes at most its own size')
})
