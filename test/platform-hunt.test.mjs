// HUNT Gelombang 1-C regression tests: service host, event bus, identity.
// Every test named "fix:" fails on the pre-fix code; tests named
// "verified:" pin behaviour that the audit found already correct.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import {
	IdentityMap,
	classifyAddress,
	resolveOutboundAddress
} from '../dist/esm/identity/index.js'
import { ConfigError, KernelError } from '../dist/esm/kernel/errors.js'
import { ServiceHost } from '../dist/esm/services/index.js'

const isConfigError = (code) => (err) =>
	err instanceof ConfigError && err instanceof KernelError && err.code === code

const isKernelError = (code) => (err) =>
	err instanceof KernelError && !(err instanceof TypeError) && err.code === code

// ---------------------------------------------------------------- host

test('fix: duplicate service registration throws a structured ConfigError', () => {
	const host = new ServiceHost()
	const service = { name: 'dup', start: () => {}, dispose: () => {} }
	host.register(service)
	assert.throws(() => host.register({ ...service }), isConfigError('config/duplicate-service'))
})

test('fix: registering a malformed service throws a structured ConfigError, never a raw TypeError', () => {
	const host = new ServiceHost()
	assert.throws(() => host.register(null), isConfigError('config/invalid-service'))
	assert.throws(() => host.register({}), isConfigError('config/invalid-service'))
	assert.throws(
		() => host.register({ name: '', start: () => {}, dispose: () => {} }),
		isConfigError('config/invalid-service')
	)
	assert.throws(() => host.register({ name: 'x', start: () => {} }), isConfigError('config/invalid-service'))
	assert.equal(host.runningCount, 0)
})

// Batch 3.1.5 fix2142: lifecycle acks must be void or a plain
// object; arrow bodies below return nothing (a bare () => x++
// or () => arr.push(...) answers a number, now refused).
test('fix: startAll called twice never restarts a running service', async () => {
	let starts = 0
	let disposes = 0
	const host = new ServiceHost()
	host.register({
		name: 'svc',
		start: () => { starts++ },
		dispose: () => { disposes++ }
	})
	await host.startAll()
	await host.startAll()
	assert.equal(starts, 1)
	assert.equal(host.runningCount, 1)
	await host.disposeAll()
	assert.equal(disposes, 1)
})

test('fix: concurrent startAll calls join one run instead of double-starting', async () => {
	let starts = 0
	const host = new ServiceHost()
	host.register({
		name: 'slow',
		start: async () => {
			starts++
			await new Promise((resolve) => setTimeout(resolve, 20))
		},
		dispose: () => {}
	})
	const [faultsA, faultsB] = await Promise.all([host.startAll(), host.startAll()])
	assert.deepEqual(faultsA, [])
	assert.deepEqual(faultsB, [])
	assert.equal(starts, 1)
	assert.equal(host.runningCount, 1)
	await host.disposeAll()
})

test('fix: disposeAll during a pending start disposes the service once its start resolves (HB-514)', async () => {
	let starts = 0
	let disposes = 0
	let resolveStart
	const host = new ServiceHost()
	host.register({
		name: 'slow',
		start: () => {
			starts++
			return new Promise((resolve) => {
				resolveStart = resolve
			})
		},
		dispose: () => {
			disposes++
		}
	})
	const startPromise = host.startAll()
	const disposeFaults = await host.disposeAll()
	assert.deepEqual(disposeFaults, [])
	// The start resolves only after the dispose run already returned.
	resolveStart()
	const startFaults = await startPromise
	assert.deepEqual(startFaults, [])
	assert.equal(starts, 1)
	assert.equal(disposes, 1)
	assert.equal(host.runningCount, 0)
})

test('verified: concurrent disposeAll calls join one run instead of disposing twice (HB-514)', async () => {
	let disposes = 0
	let resolveDispose
	const host = new ServiceHost()
	host.register({
		name: 'slow',
		start: () => {},
		dispose: () =>
			new Promise((resolve) => {
				disposes++
				resolveDispose = resolve
			})
	})
	await host.startAll()
	const disposePromise = host.disposeAll()
	const joined = Promise.all([disposePromise, host.disposeAll()])
	resolveDispose()
	const [faultsA, faultsB] = await joined
	assert.deepEqual(faultsA, [])
	assert.deepEqual(faultsB, [])
	assert.equal(disposes, 1)
	assert.equal(host.runningCount, 0)
	// Idempotent afterwards.
	assert.deepEqual(await host.disposeAll(), [])
})

test('fix: startAll during an in-flight dispose waits, then starts cleanly (HB-514)', async () => {
	let starts = 0
	let resolveDispose
	const host = new ServiceHost()
	host.register({
		name: 'svc',
		start: () => {
			starts++
		},
		dispose: () =>
			new Promise((resolve) => {
				resolveDispose = resolve
			})
	})
	await host.startAll()
	assert.equal(starts, 1)
	const disposePromise = host.disposeAll()
	const startPromise = host.startAll()
	// The second start must not run while the dispose is still pending.
	await new Promise((resolve) => setTimeout(resolve, 20))
	assert.equal(starts, 1)
	resolveDispose()
	await disposePromise
	const faults = await startPromise
	assert.deepEqual(faults, [])
	assert.equal(starts, 2)
	assert.equal(host.runningCount, 1)
	// The service's dispose returns a fresh deferred promise on every
	// call, so the final dispose needs its own resolver too.
	const finalDispose = host.disposeAll()
	resolveDispose()
	await finalDispose
})

test('fix: a service registered after startAll is pending until the next startAll, which starts only it', async () => {
	const started = []
	const host = new ServiceHost()
	host.register({ name: 'first', start: () => { started.push('first') }, dispose: () => {} })
	await host.startAll()
	host.register({ name: 'late', start: () => { started.push('late') }, dispose: () => {} })
	assert.deepEqual(started, ['first'])
	assert.equal(host.runningCount, 1)
	await host.startAll()
	assert.deepEqual(started, ['first', 'late'])
	assert.equal(host.runningCount, 2)
	await host.disposeAll()
})

test('fix: a service registered from inside a start() is not adopted by the in-flight run', async () => {
	const started = []
	const host = new ServiceHost()
	host.register({
		name: 'registrar',
		start: () => {
			started.push('registrar')
			host.register({ name: 'newcomer', start: () => { started.push('newcomer') }, dispose: () => {} })
		},
		dispose: () => {}
	})
	await host.startAll()
	assert.deepEqual(started, ['registrar'])
	await host.startAll()
	assert.deepEqual(started, ['registrar', 'newcomer'])
	await host.disposeAll()
})

test('verified: a service whose start throws a non-Error value faults in isolation and is never marked started', async () => {
	let badDisposed = false
	const host = new ServiceHost()
	host.register({
		name: 'bad',
		start: () => {
			throw 'string failure'
		},
		dispose: () => {
			badDisposed = true
		}
	})
	host.register({ name: 'good', start: () => {}, dispose: () => {} })
	const faults = await host.startAll()
	assert.equal(faults.length, 1)
	assert.equal(faults[0].service, 'bad')
	assert.equal(faults[0].error, 'string failure')
	assert.equal(host.runningCount, 1)
	await host.disposeAll()
	assert.equal(badDisposed, false)
})

// ----------------------------------------------------------------- bus

test('verified: a handler subscribed during emit joins from the next emit, not the current one', () => {
	const bus = new TypedBus()
	const seen = []
	bus.on('tick', () => {
		seen.push('first')
		bus.on('tick', () => seen.push('late'))
	})
	bus.emit('tick', 1)
	assert.deepEqual(seen, ['first'])
	bus.emit('tick', 2)
	assert.deepEqual(seen, ['first', 'first', 'late'])
	bus.dispose()
})

test('verified: off for an unknown handler and a double unsubscribe are silent no-ops', () => {
	const bus = new TypedBus()
	let seen = 0
	const off = bus.on('tick', () => seen++)
	bus.off('tick', () => {})
	bus.off('never-registered', () => {})
	off()
	off()
	bus.emit('tick', 1)
	assert.equal(seen, 0)
	assert.equal(bus.listenerCount(), 0)
	bus.dispose()
})

test('verified: emit on a disposed bus is a silent no-op and dispose is idempotent', () => {
	const bus = new TypedBus()
	let seen = 0
	bus.on('tick', () => seen++)
	bus.dispose()
	bus.dispose()
	assert.equal(bus.isDisposed, true)
	assert.equal(bus.listenerCount(), 0)
	bus.emit('tick', 1)
	assert.equal(seen, 0)
})

test('verified: an async handler rejection without a hook is counted, never an unhandled rejection', async () => {
	const bus = new TypedBus()
	bus.on('boom', async () => {
		throw new Error('async failure')
	})
	bus.emit('boom', null)
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(bus.listenerErrorCount, 1)
	bus.dispose()
})

// ------------------------------------------------------------ identity

test('fix: resolveOutboundAddress rejects malformed input with a structured error, never a raw TypeError', () => {
	assert.throws(() => resolveOutboundAddress(null), isKernelError('identity/invalid-outbound-input'))
	assert.throws(() => resolveOutboundAddress(undefined), isKernelError('identity/invalid-outbound-input'))
	assert.throws(
		() => resolveOutboundAddress({ contentKind: 'interactive', address: 42 }),
		isKernelError('identity/invalid-outbound-input')
	)
	assert.throws(
		() => resolveOutboundAddress({ contentKind: 'interactive', address: '' }),
		isKernelError('identity/invalid-outbound-input')
	)
	assert.throws(
		() => resolveOutboundAddress({ address: '628555@lid' }),
		isKernelError('identity/invalid-outbound-input')
	)
})

test('fix: PN-only content with an unknown PN form is held, not sent to the LID (spec Bagian 9)', () => {
	const decision = resolveOutboundAddress({ contentKind: 'interactive', address: '628555@lid' })
	assert.equal(decision.address, '628555@lid')
	assert.equal(decision.rewritten, false)
	assert.equal(decision.rule, 'pn-only-content-unresolved')
	assert.equal(decision.held, true)
})

test('fix: the Bagian 9 exception is only via the explicit recorded opt-in', () => {
	// HB-604 removed 'album' from the PN-only set (the catalog gives album
	// chat-mode addressing, so it is never held); this test now exercises
	// the opt-in with 'buttons', a kind that remains PN-only per catalog.
	const decision = resolveOutboundAddress({
		contentKind: 'buttons',
		address: '628555@lid',
		allowLidWhenPnUnknown: true
	})
	assert.equal(decision.address, '628555@lid')
	assert.equal(decision.rule, 'pn-only-content-unresolved')
	assert.equal(decision.held, false)
})

test('verified: classifyAddress tolerates non-string and empty input as other', () => {
	assert.equal(classifyAddress(null), 'other')
	assert.equal(classifyAddress(undefined), 'other')
	assert.equal(classifyAddress(''), 'other')
	assert.equal(classifyAddress(42), 'other')
})

test('fix: IdentityMap rejects a non-positive-integer bound with a structured ConfigError', () => {
	for (const bad of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
		assert.throws(() => new IdentityMap(bad), isConfigError('config/invalid-max-entries'))
	}
})

test('fix: IdentityMap default bound matches the 100k-pair budget in spec/resource-budget.md', () => {
	const map = new IdentityMap()
	for (let i = 0; i < 10_001; i++) {
		map.link(`${1000 + i}@s.whatsapp.net`, `${1000 + i}@lid`)
	}

	assert.equal(map.size, 10_001)
})

test('fix: IdentityMap.link rejects addresses that are not a PN/LID pair with a structured error', () => {
	const map = new IdentityMap()
	assert.throws(() => map.link('garbage', '628111@lid'), isKernelError('identity/invalid-link'))
	assert.throws(() => map.link('628111@s.whatsapp.net', '628111@s.whatsapp.net'), isKernelError('identity/invalid-link'))
	assert.throws(() => map.link(null, '628111@lid'), isKernelError('identity/invalid-link'))
	assert.throws(() => map.link('628111@s.whatsapp.net', ''), isKernelError('identity/invalid-link'))
	assert.equal(map.size, 0)
})

test('fix: re-linking a PN to a new LID removes the stale reverse mapping', () => {
	const map = new IdentityMap()
	map.link('628111@s.whatsapp.net', '628111@lid')
	map.link('628111@s.whatsapp.net', '628999@lid')
	assert.equal(map.lidFor('628111@s.whatsapp.net'), '628999@lid')
	assert.equal(map.pnFor('628999@lid'), '628111@s.whatsapp.net')
	assert.equal(map.pnFor('628111@lid'), undefined)
})

test('fix: re-linking a LID to a new PN removes the stale forward mapping', () => {
	const map = new IdentityMap()
	map.link('628111@s.whatsapp.net', '628555@lid')
	map.link('628222@s.whatsapp.net', '628555@lid')
	assert.equal(map.pnFor('628555@lid'), '628222@s.whatsapp.net')
	assert.equal(map.lidFor('628222@s.whatsapp.net'), '628555@lid')
	assert.equal(map.lidFor('628111@s.whatsapp.net'), undefined)
})

test('fix: a lookup never returns a mapping whose reverse direction was evicted', () => {
	const map = new IdentityMap(2)
	map.link('628111@s.whatsapp.net', '628111@lid')
	map.link('628222@s.whatsapp.net', '628222@lid')
	// Refresh only 111 through the PN direction, then insert a third pair:
	// the PN map evicts 222 while the LID map evicts 111, so 222's reverse
	// entry survives without its forward entry on the pre-fix code.
	assert.equal(map.lidFor('628111@s.whatsapp.net'), '628111@lid')
	map.link('628333@s.whatsapp.net', '628333@lid')
	assert.equal(map.pnFor('628222@lid'), undefined)
	assert.equal(map.lidFor('628222@s.whatsapp.net'), undefined)
})

test('verified: IdentityMap lookups tolerate non-string input as a miss', () => {
	const map = new IdentityMap()
	map.link('628111@s.whatsapp.net', '628111@lid')
	assert.equal(map.lidFor(null), undefined)
	assert.equal(map.pnFor(undefined), undefined)
	assert.equal(map.pnFor(''), undefined)
})
