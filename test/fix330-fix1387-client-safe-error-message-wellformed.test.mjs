// fix1387 (HB-1018 addendum 115): the client's local
// safeErrorMessage capped foreign error text with a raw
// slice(0, 512) — a slice landing between the halves of
// a surrogate pair echoed a manufactured U+FFFD artifact
// into the structured error's reason. The cap now uses
// the kernel well-formed renderer: the dangling high
// surrogate drops instead of echoing half a character.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const ASTRAL = '\u{1F600}'

const connectError = async (message) => {
	const client = createClient({
		url: 'wss://fake.invalid',
		reconnect: { enabled: false },
		transportFactory: () => {
			throw new Error(message)
		}
	})
	try {
		return await client.connect().then(
			() => undefined,
			(err) => err
		)
	} finally {
		await client.end().catch(() => {})
	}
}

test('fix1387: an astral character straddling the 512 cap drops whole instead of echoing U+FFFD', async () => {
	const err = await connectError(`${'a'.repeat(511)}${ASTRAL}${'b'.repeat(32)}`)
	assert.equal(err?.code, 'session/invalid-transport')
	const reason = err.context?.reason
	assert.equal(typeof reason, 'string')
	assert.equal(reason.length, 511, 'the dangling high surrogate is dropped, not replaced')
	assert.ok(!reason.endsWith('\uFFFD'), 'no manufactured replacement artifact')
	assert.equal(reason, 'a'.repeat(511))
})

test('fix1387 control: a pair fully inside the cap survives, and short text passes through', async () => {
	const inside = await connectError(`${'a'.repeat(510)}${ASTRAL}${'b'.repeat(32)}`)
	assert.equal(inside.context?.reason, `${'a'.repeat(510)}${ASTRAL}`)

	const short = await connectError('plain failure')
	assert.equal(short.context?.reason, 'plain failure')
})
