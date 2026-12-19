// fix1389 (HB-1004 addendum 345): hasTransportShape
// judged members with typeof alone — a revoked callable
// Proxy answers 'function' yet every call throws, so a
// dead transport passed as live and the attempt failed
// later as connect-failed instead of invalid-transport.
// Each member now takes the liveness probe beside the
// typeof verdict; a live Proxy wrapping a function
// still passes.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const revokedFunction = () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	return proxy
}

const transportWith = (overrides = {}) => ({
	state: 'idle',
	async connect() {
		throw new Error('connect refused by the rig')
	},
	send() {},
	async sendTracked() {},
	async close() {},
	dispose() {},
	onData: () => () => {},
	onClose: () => () => {},
	onError: () => () => {},
	...overrides
})

const connectError = async (transportFactory) => {
	const client = createClient({ url: 'wss://fake.invalid', reconnect: { enabled: false }, transportFactory })
	try {
		return await client.connect().then(
			() => undefined,
			(err) => err
		)
	} finally {
		await client.end().catch(() => {})
	}
}

test('fix1389: a transport whose connect is a revoked callable is invalid-transport, not connect-failed', async () => {
	const err = await connectError(() => transportWith({ connect: revokedFunction() }))
	assert.equal(err?.code, 'session/invalid-transport')
})

test('fix1389: a revoked subscribe member is invalid-transport too', async () => {
	const err = await connectError(() => transportWith({ onData: revokedFunction() }))
	assert.equal(err?.code, 'session/invalid-transport')
})

test('fix1389 control: a live proxy wrapping connect passes the shape and fails as connect-failed', async () => {
	const live = new Proxy(async () => {
		throw new Error('connect refused by the rig')
	}, {})
	const err = await connectError(() => transportWith({ connect: live }))
	assert.equal(err?.code, 'session/connect-failed')
})
