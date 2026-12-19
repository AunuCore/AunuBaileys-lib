// fix332-fix1629-signal-error-code-guard — HB-1004
// addendum 379 (batch 3.0.32 item 61): err.code reads after
// isSignalError ran without the addendum-230 guard — a
// host store throwing a SignalError whose code is numeric
// (startsWith site) or behind a throwing getter made a raw
// TypeError / raw getter throw escape the provider API.
// The classification now reads the code through one
// guarded helper; an unreadable code is not a structured
// verdict and takes the raw-throw branch.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const hostile = (mode) => {
	const err = new SignalError('store-failed', 'hostile store verdict')
	if (mode === 'num') err.code = 42
	if (mode === 'getter') {
		Object.defineProperty(err, 'code', {
			get() {
				throw new Error('code-getter-boom')
			}
		})
	}
	return err
}

const codeOf = (err) => {
	try {
		return typeof err?.code === 'string' ? err.code : 'NONE'
	} catch {
		return 'THREW'
	}
}

class RetiredStore extends InMemorySignalStore {
	constructor() {
		super()
		this.mode = 'healthy'
	}

	async loadRetiredSenderKeyIds() {
		if (this.mode === 'num' || this.mode === 'getter') throw hostile(this.mode)
		if (this.mode === 'corrupt') throw new SignalError('corrupt-sender-key-state', 'stored text refused')
		if (this.mode === 'storefailed') throw new SignalError('store-failed', 'disk gone')
		return undefined
	}
}

test('control: corrupt retired slot heals, store-failed propagates structured', async () => {
	const sender = new EngineSignalProvider()
	const { distributionMessage } = await sender.createGroupSession('g1')
	{
		const store = new RetiredStore()
		store.mode = 'corrupt'
		const provider = new EngineSignalProvider(store)
		await provider.processGroupDistribution('g1', 'sender1', distributionMessage)
	}
	{
		const store = new RetiredStore()
		store.mode = 'storefailed'
		const provider = new EngineSignalProvider(store)
		await assert.rejects(
			provider.processGroupDistribution('g1', 'sender1', distributionMessage),
			(err) => codeOf(err) === 'signal/store-failed'
		)
	}
})

test('numeric / throwing-getter code at the retired-slot site takes the structured store-failed verdict', async () => {
	const sender = new EngineSignalProvider()
	const { distributionMessage } = await sender.createGroupSession('g1')
	for (const mode of ['num', 'getter']) {
		const store = new RetiredStore()
		store.mode = mode
		const provider = new EngineSignalProvider(store)
		await assert.rejects(
			provider.processGroupDistribution('g1', 'sender1', distributionMessage),
			(err) => !(err instanceof TypeError) && codeOf(err) === 'signal/store-failed',
			`mode ${mode} must refuse structured, never raw`
		)
	}
})

class SpkStore extends InMemorySignalStore {
	constructor() {
		super()
		this.mode = 'healthy'
	}

	async loadSignedPreKey(id) {
		if (id === 2 && this.mode !== 'healthy') {
			if (this.mode === 'corrupt') throw new SignalError('corrupt-signed-pre-key', 'record refused')
			if (this.mode === 'storefailed') throw new SignalError('store-failed', 'disk gone')
			throw hostile(this.mode)
		}
		return super.loadSignedPreKey(id)
	}
}

test('control: corrupt signed pre-key load heals by rotation, store-failed propagates', async () => {
	{
		const store = new SpkStore()
		const provider = new EngineSignalProvider(store)
		await provider.generateSignedPreKey(1)
		store.mode = 'corrupt'
		const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true })
		assert.equal(bundle.signedPreKey.keyId, 3)
	}
	{
		const store = new SpkStore()
		const provider = new EngineSignalProvider(store)
		await provider.generateSignedPreKey(1)
		store.mode = 'storefailed'
		await assert.rejects(
			provider.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true }),
			(err) => codeOf(err) === 'signal/store-failed'
		)
	}
})

test('numeric / throwing-getter code at the heal classification heals like a raw load throw', async () => {
	for (const mode of ['num', 'getter']) {
		const store = new SpkStore()
		const provider = new EngineSignalProvider(store)
		await provider.generateSignedPreKey(1)
		store.mode = mode
		const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true })
		assert.equal(bundle.signedPreKey.keyId, 3, `mode ${mode} must heal, never throw raw`)
	}
})
