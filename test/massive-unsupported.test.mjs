// Massive Update re-audit tests: the methods implemented from
// recorded facts in this session (interop identifier helpers, the Mex
// transport primitive) and proof that every remaining family still
// throws service/unsupported. Fully offline, against a fake port.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createInteropHelpers, isInteropJid, parseInteropJid } from '../dist/esm/services/interop.js'
import { MexTransportService } from '../dist/esm/services/mex-transport.js'
import { createUnsupportedServices } from '../dist/esm/services/unsupported.js'

// ---- fake SessionPort -------------------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

class FakePort {
	constructor() {
		this.queries = []
		this.responder = null
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
	}

	sendNode() {}
	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return undefined
	}
}

const mexResult = (envelope) =>
	node('iq', { type: 'result' }, [node('result', {}, new TextEncoder().encode(JSON.stringify(envelope)))])

// ---- interop identifier helpers (pure local) --------------------------------

test('interop: parseInteropJid parses the recorded string form', () => {
	assert.deepEqual(parseInteropJid('2-628123456789@interop'), {
		integrator: 2,
		user: '628123456789',
		server: 'interop'
	})
	assert.deepEqual(parseInteropJid('1-15551234567:7@interop'), {
		integrator: 1,
		user: '15551234567',
		server: 'interop',
		device: 7
	})
	// The wire form may carry a readable server other than the default.
	assert.deepEqual(parseInteropJid('0-628999@s.whatsapp.net'), {
		integrator: 0,
		user: '628999',
		server: 's.whatsapp.net'
	})
	assert.equal(parseInteropJid('65535-1@interop')?.integrator, 65535)
})

test('interop: parseInteropJid rejects non-interop shapes', () => {
	assert.equal(parseInteropJid('628123456789@s.whatsapp.net'), undefined)
	assert.equal(parseInteropJid('628123456789:3@s.whatsapp.net'), undefined)
	assert.equal(parseInteropJid('abc-123@interop'), undefined)
	assert.equal(parseInteropJid('-123@interop'), undefined)
	assert.equal(parseInteropJid('65536-123@interop'), undefined)
	assert.equal(parseInteropJid('1-123:65536@interop'), undefined)
	assert.equal(parseInteropJid('1-@interop'), undefined)
	assert.equal(parseInteropJid('1-123@'), undefined)
	assert.equal(parseInteropJid(''), undefined)
	assert.equal(parseInteropJid(undefined), undefined)
	assert.equal(parseInteropJid(42), undefined)
	assert.equal(parseInteropJid(null), undefined)
})

test('interop: isInteropJid mirrors the parser and the factory exposes both', () => {
	assert.equal(isInteropJid('2-628123456789@interop'), true)
	assert.equal(isInteropJid('628123456789@s.whatsapp.net'), false)
	assert.equal(isInteropJid('not-a-jid'), false)
	const helpers = createInteropHelpers()
	assert.equal(helpers.isInteropJid('3-42@interop'), true)
	assert.deepEqual(helpers.parseInteropJid('3-42@interop'), { integrator: 3, user: '42', server: 'interop' })
})

// ---- mex transport primitive --------------------------------------------------

test('mex: executeMexQuery sends the recorded w:mex stanza and returns data[dataPath]', async () => {
	const port = new FakePort()
	port.responder = () => mexResult({ data: { xwa2_example: { ok: true, count: 3 } } })
	const service = new MexTransportService(port)
	const payload = await service.executeMexQuery({ input: { key: '123@newsletter', type: 'JID' } }, '1234567890', 'xwa2_example')
	assert.deepEqual(payload, { ok: true, count: 3 })
	assert.equal(port.queries.length, 1)
	const sent = port.queries[0]
	assert.equal(sent.tag, 'iq')
	assert.equal(sent.attrs.type, 'get')
	assert.equal(sent.attrs.to, 's.whatsapp.net')
	assert.equal(sent.attrs.xmlns, 'w:mex')
	assert.equal(sent.content.length, 1)
	assert.equal(sent.content[0].tag, 'query')
	assert.equal(sent.content[0].attrs.query_id, '1234567890')
	assert.deepEqual(JSON.parse(new TextDecoder().decode(sent.content[0].content)), {
		variables: { input: { key: '123@newsletter', type: 'JID' } }
	})
	service.dispose()
})

test('mex: GraphQL errors and a missing data path are structured errors', async () => {
	const port = new FakePort()
	port.responder = () => mexResult({ errors: [{ message: 'boom' }], data: {} })
	const service = new MexTransportService(port)
	await assert.rejects(service.executeMexQuery({}, '1', 'x'), (err) => err.code === 'iq/error')

	const port2 = new FakePort()
	port2.responder = () => mexResult({ data: { other: 1 } })
	const service2 = new MexTransportService(port2)
	await assert.rejects(service2.executeMexQuery({}, '1', 'missing'), (err) => err.code === 'service/invalid-response')
})

test('mex: invalid arguments fail before any stanza is sent', async () => {
	const port = new FakePort()
	port.responder = () => mexResult({ data: { x: 1 } })
	const service = new MexTransportService(port)
	await assert.rejects(service.executeMexQuery(null, '1', 'x'), (err) => err.code === 'service/invalid-request')
	await assert.rejects(service.executeMexQuery([], '1', 'x'), (err) => err.code === 'service/invalid-request')
	await assert.rejects(service.executeMexQuery({}, '', 'x'), (err) => err.code === 'service/invalid-request')
	await assert.rejects(service.executeMexQuery({}, '1', ''), (err) => err.code === 'service/invalid-request')
	assert.equal(port.queries.length, 0)
})

// ---- remaining families stay unsupported --------------------------------------

test('unsupported: implemented names are absent from the unsupported families', () => {
	const services = createUnsupportedServices()
	assert.equal('isInteropJid' in services.interop, false)
	assert.equal('parseInteropJid' in services.interop, false)
	assert.equal('mexTransport' in services, false)
	// The communities family graduated to a real service
	// (src/services/communities.ts) and must not appear here.
	assert.equal('communities' in services, false)
	assert.equal(Object.keys(services.interop).length, 23)
	assert.equal(Object.keys(services.graphql).length, 17)
	assert.equal(Object.keys(services.managedAccount).length, 20)
	assert.equal(Object.keys(services.registration).length, 20)
})

test('unsupported: one sample per remaining family throws service/unsupported', async () => {
	const services = createUnsupportedServices()
	const calls = [
		() => services.graphql.genAiImagineGenerate(),
		() => services.interop.fetchIntegrators(),
		() => services.managedAccount.managedAccountQuery(),
		() => services.registration.setPassword()
	]
	for (const call of calls) {
		await assert.rejects(call, (err) => err.code === 'service/unsupported')
	}
})

test('unsupported: prerequisite-shaped methods carry their specific reasons', async () => {
	const services = createUnsupportedServices()
	await assert.rejects(
		services.interop.initInterop(),
		(err) => err.code === 'service/unsupported' && /session/.test(err.message)
	)
	await assert.rejects(
		services.interop.sendInteropMessage(),
		(err) => err.code === 'service/unsupported' && /stanza shape/.test(err.message)
	)
	await assert.rejects(
		services.managedAccount.paymentsPasskeyEnrollChallenge(),
		(err) => err.code === 'service/unsupported' && /credential ceremony/.test(err.message)
	)
	await assert.rejects(
		services.registration.regPasskeyStart(),
		(err) => err.code === 'service/unsupported' && /pairing layer/.test(err.message)
	)
	await assert.rejects(
		services.registration.wwwGetNonce(),
		(err) => err.code === 'service/unsupported' && /web HTTP surface/.test(err.message)
	)
	await assert.rejects(
		services.registration.getWaMeLink(),
		(err) => err.code === 'service/unsupported' && /not recorded/.test(err.message)
	)
	await assert.rejects(
		services.registration.userCountryCodeGet(),
		(err) => err.code === 'service/unsupported' && /no phone-number calling-code data table is recorded/.test(err.message)
	)
})
