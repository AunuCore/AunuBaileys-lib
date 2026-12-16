// fix325-coord10-wa-version-swjs-mask-scan.test.mjs —
// batch 3.0.25 COORD10 item 361 (HB-1012 addendum 8).
//
// The sw.js client_revision scan ran over the raw body: a
// revision inside a comment or a string example won the max
// scan over the code revision, was reported isLatest, and
// the monotonic resolver locked that never-issued version
// in for the life of the process. The scan now runs over
// the masked source (comments and literals blanked), with
// the key literal itself preserved in code position — the
// pin scan's discipline (HB-609 addenda 51/62).

import assert from 'node:assert/strict'
import test from 'node:test'

import { BUNDLED_WA_VERSION, fetchLatestWaWebVersion } from '../dist/esm/client/index.js'

const fetchWith = (body) => async () => ({ ok: true, status: 200, text: async () => body, body: null })

const floor = { version: [...BUNDLED_WA_VERSION], isLatest: false }
const genuine = BUNDLED_WA_VERSION[2] + 5000
const poison = 4294967295

test('item 361 / HB-1012 add. 8: a revision in a line comment never wins the scan', async () => {
	const body = `// "client_revision":${poison}\nself.__x={"client_revision":${genuine}}`
	assert.deepEqual(await fetchLatestWaWebVersion({ fetchImpl: fetchWith(body) }), { version: [2, 3000, genuine], isLatest: true })
})

test('item 361 / HB-1012 add. 8: a revision in a block comment never wins the scan', async () => {
	const body = `/* example:\n"client_revision":${poison}\n*/\n{"client_revision":${genuine}}`
	assert.deepEqual(await fetchLatestWaWebVersion({ fetchImpl: fetchWith(body) }), { version: [2, 3000, genuine], isLatest: true })
})

test('item 361 / HB-1012 add. 8: a revision inside a string literal never wins the scan', async () => {
	const body = `const example = "see \\"client_revision\\":${poison} for details";\n{"client_revision":${genuine}}`
	assert.deepEqual(await fetchLatestWaWebVersion({ fetchImpl: fetchWith(body) }), { version: [2, 3000, genuine], isLatest: true })
})

test('item 361 / HB-1012 add. 8: a revision inside a template literal never wins the scan', async () => {
	const body = 'const example = `{"client_revision":' + poison + '}`;\n{"client_revision":' + genuine + '}'
	assert.deepEqual(await fetchLatestWaWebVersion({ fetchImpl: fetchWith(body) }), { version: [2, 3000, genuine], isLatest: true })
})

test('item 361 / HB-1012 add. 8: a body whose only revision is commented out falls back to the floor', async () => {
	const body = `// "client_revision":${poison}\nconst nothing = 1`
	assert.deepEqual(await fetchLatestWaWebVersion({ fetchImpl: fetchWith(body) }), floor)
})

test('item 361 control: code revisions in both quote forms still scan', async () => {
	assert.deepEqual(await fetchLatestWaWebVersion({ fetchImpl: fetchWith(`x"client_revision":${genuine},y`) }), {
		version: [2, 3000, genuine],
		isLatest: true
	})
	const escapedBody = 'x' + String.fromCharCode(92) + '"client_revision' + String.fromCharCode(92) + '"' + ':' + genuine + ',y'
	assert.deepEqual(await fetchLatestWaWebVersion({ fetchImpl: fetchWith(escapedBody) }), {
		version: [2, 3000, genuine],
		isLatest: true
	})
	// The largest CODE revision still wins among code occurrences.
	assert.deepEqual(
		await fetchLatestWaWebVersion({ fetchImpl: fetchWith(`{"client_revision":${genuine},"x":{"client_revision":${genuine + 7}}}`) }),
		{ version: [2, 3000, genuine + 7], isLatest: true }
	)
})
