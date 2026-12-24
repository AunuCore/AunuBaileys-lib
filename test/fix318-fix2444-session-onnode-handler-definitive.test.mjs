// fix2444 (HB-975 addendum 122): a lawful onNode handler
// carrying definitive failure fields (acknowledged:false or
// a non-empty error/errors) was registered anyway. It now
// takes the session/bad-node-handler verdict, like a
// non-function handler already did. The sibling registration
// surfaces onAppStateKeyRequest / onParticipatingSync take
// the same judgement (same-class extension). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'

const isBadHandler = (err) => err instanceof KernelError && err.code === 'session/bad-node-handler'
const withFields = (value, fields) => Object.assign(value, fields)

const makeClient = () =>
	createClient({
		url: 'wss://example.invalid/ws',
		reconnect: { enabled: false }
	})

test('fix2444 control: a lawful handler registers and unsubscribes', async () => {
	const client = makeClient()
	try {
		const off = client.onNode('iq', withFields(() => {}, { error: '' }))
		assert.equal(typeof off, 'function')
		off()
		const offKeys = client.onAppStateKeyRequest(() => {})
		offKeys()
		const offSync = client.onParticipatingSync(() => {})
		offSync()
	} finally {
		await client.end()
	}
})

for (const [label, fields] of [
	['error', { error: 'refused' }],
	['acknowledged-false', { acknowledged: false }],
	['errors', { errors: ['refused'] }],
	['error-zero (client domain)', { error: 0 }]
]) {
	test(`fix2444: onNode handler ${label} refuses registration`, async () => {
		const client = makeClient()
		try {
			assert.throws(() => client.onNode('iq', withFields(() => {}, fields)), isBadHandler)
		} finally {
			await client.end()
		}
	})
}

test('fix2444 contrast: a non-function handler refuses registration', async () => {
	const client = makeClient()
	try {
		assert.throws(() => client.onNode('iq', 'refused'), isBadHandler)
	} finally {
		await client.end()
	}
})

for (const surface of ['onAppStateKeyRequest', 'onParticipatingSync']) {
	test(`fix2444 same-class: ${surface} handler definitive refuses registration`, async () => {
		const client = makeClient()
		try {
			assert.throws(() => client[surface](withFields(() => {}, { error: 'refused' })), isBadHandler)
		} finally {
			await client.end()
		}
	})
}
