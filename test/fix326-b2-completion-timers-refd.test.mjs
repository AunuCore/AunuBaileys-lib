// Fix 3.0.26 regression tests — HB-496 addendum 1 (item
// 62): the pre-transport completion-race timers (store load,
// prewarm delay) were unref'd, so a plain host script
// awaiting connect()/prewarm() over a never-settling store
// promise exited silently — promise unsettled, no verdict.
// Those timers now stay ref'd until their race settles.
// Observable only at process exit, so each case runs in a
// child process. Fully offline.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const distClient = fileURLToPath(new URL('../dist/esm/client/index.js', import.meta.url))

const runChild = async (body) => {
	const dir = mkdtempSync(join(tmpdir(), 'fix326-b2-unref-'))
	const script = join(dir, 'probe.mjs')
	writeFileSync(
		script,
		`
import { createClient } from ${JSON.stringify(distClient)}

const wedgedStore = {
	load: () => new Promise(() => {}),
	save: async () => {},
	clear: async () => {}
}
const client = createClient({
	url: 'ws://rig.invalid',
	credsStore: wedgedStore,
	credsLoadTimeoutMs: 200,
	prewarmDelayMs: 200,
	transportFactory: () => { throw new Error('no transport in this probe') },
	reconnect: { enabled: false }
})
${body}
`
	)
	return new Promise((resolve, reject) => {
		execFile(process.execPath, [script], { timeout: 20_000 }, (error, stdout, stderr) => {
			if (error && !stdout) {
				reject(new Error(`probe child failed: ${error.message}\n${stderr}`))
				return
			}

			resolve(stdout)
		})
	})
}

test('HB-496 add. 1: connect() over a wedged store settles with its verdict instead of the process exiting silently', async () => {
	const output = await runChild(`
try {
	await client.connect()
	console.log('SETTLED:ok')
} catch (err) {
	console.log('SETTLED:' + (err && err.code ? err.code : 'unknown'))
}
`)
	assert.match(output, /SETTLED:session\/creds-load-timeout/)
})

test('HB-496 add. 1: prewarm() over a wedged store settles instead of the process exiting silently', async () => {
	const output = await runChild(`
await client.prewarm()
console.log('SETTLED:prewarm')
`)
	assert.match(output, /SETTLED:prewarm/)
})
