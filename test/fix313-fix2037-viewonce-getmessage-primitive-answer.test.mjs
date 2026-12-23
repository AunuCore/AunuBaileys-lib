// fix2037 (HB-909 addendum 9): resolveSufficient read a
// primitive/array getMessage answer as absent, so no
// re-fetch failure was recorded and the verdict blamed the
// media. Only undefined or a non-array object is a lawful
// answer now; anything else is a re-fetch failure like a
// throw. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const KEY = new Uint8Array(32).fill(9)
const stub = {
	id: 'm1',
	chatId: 'c1',
	from: '6281281@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	content: {}
}
const intact = {
	id: 'm1',
	chatId: 'c1',
	from: '6281281@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	content: { image: { mediaKey: KEY, url: 'https://mmg.whatsapp.net/dl/x', viewOnce: true } }
}
const makeDownloader = (answer) =>
	new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]), { getMessage: async () => answer })
const label = (answer) => (Array.isArray(answer) ? 'array' : `${typeof answer}:${String(answer)}`)

for (const answer of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2037: a getMessage answer of ${label(answer)} refuses view-once-refetch-failed`, async () => {
		await assert.rejects(
			makeDownloader(answer).downloadViewOnce(stub),
			(err) => err.code === 'runtime/view-once-refetch-failed'
		)
	})
}

test('fix2037 control: an absent answer still falls back, an intact copy still downloads', async () => {
	await assert.rejects(
		makeDownloader(undefined).downloadViewOnce(stub),
		(err) => err.code === 'runtime/view-once-no-media'
	)
	const result = await makeDownloader(intact).downloadViewOnce(stub)
	assert.equal(result.data.length, 3)
})
