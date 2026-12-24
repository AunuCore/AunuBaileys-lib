// fix2285 (HB-975 addendum 100): a lawful MediaService
// port/bus or query/emit/fetch/now function carrying a
// definitive refusal field was accepted and bound at
// construction. Each now refuses service/invalid-request,
// the error-only verdict; empty refusal fields stay lawful.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const hasCode = (code) => (err) => err && err.code === code
const refused = (value, refusal) => Object.assign(value, refusal)
const makePort = () => ({ query: async () => ({ tag: 'iq', attrs: {}, content: [] }), onNode: () => () => {}, sendNode: () => {} })
const makeBus = () => ({ emit: () => {} })
const makeOptions = () => ({ fetch: async () => { throw new Error('unused') }, now: () => 1_700_000_000_000 })

test('fix2285 control: clean and empty-refusal ports construct', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const port = refused(makePort(), refusal)
		port.query = refused(port.query, refusal)
		const bus = refused(makeBus(), refusal)
		bus.emit = refused(bus.emit, refusal)
		const options = makeOptions()
		options.fetch = refused(options.fetch, refusal)
		options.now = refused(options.now, refusal)
		const media = new MediaService(port, bus, options)
		assert.equal(media.name, 'media')
		media.dispose()
	}
})

test('fix2285: definitive port, bus, and port functions refuse construction', () => {
	const cases = [
		() => new MediaService(refused(makePort(), { error: 'port failed' }), makeBus(), makeOptions()),
		() => new MediaService(makePort(), refused(makeBus(), { acknowledged: false }), makeOptions()),
		() => {
			const port = makePort()
			port.query = refused(port.query, { errors: [{ message: 'query failed' }] })
			return new MediaService(port, makeBus(), makeOptions())
		},
		() => {
			const bus = makeBus()
			bus.emit = refused(bus.emit, { error: 'emit failed' })
			return new MediaService(makePort(), bus, makeOptions())
		},
		() => {
			const options = makeOptions()
			options.fetch = refused(options.fetch, { acknowledged: false })
			return new MediaService(makePort(), makeBus(), options)
		},
		() => {
			const options = makeOptions()
			options.now = refused(options.now, { error: 'clock failed' })
			return new MediaService(makePort(), makeBus(), options)
		}
	]
	for (const build of cases) {
		assert.throws(build, hasCode('service/invalid-request'))
	}
})

test('fix2285 contrast: error-only port and fetch keep the invalid-request verdict', () => {
	assert.throws(() => new MediaService({ error: 'port failed' }, makeBus(), makeOptions()), hasCode('service/invalid-request'))
	const options = makeOptions()
	options.fetch = { error: 'fetch failed' }
	assert.throws(() => new MediaService(makePort(), makeBus(), options), hasCode('service/invalid-request'))
})
