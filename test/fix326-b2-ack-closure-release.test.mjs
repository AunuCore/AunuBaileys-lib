// Fix 3.0.26 regression tests — HB-1035 addendum 40 (item
// 3): after the ack settle bound fired and the ack went out,
// the settlement chain behind a host-rooted never-settling
// handler promise still referenced the whole stanza through
// the ackOnce closure — one retained stanza per ackable
// stanza, unbounded, invisible to the timer cap. The stanza
// now rides a holder that empties at the ack decision. The
// retention is observable only through GC, so the probe
// runs in a child process with --expose-gc. Fully offline.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const rigPath = fileURLToPath(new URL('./helpers/fix326-b2-rig.mjs', import.meta.url))

const childScript = `
import { acksFor, makeClient, makeRig, registeredRaw, sleep, waitFor } from ${JSON.stringify(rigPath)}

const rig = makeRig()
const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
await client.connect()
let ref
let rooted
client.session.onNode('message', (node) => {
	ref = new WeakRef(node)
	rooted = new Promise(() => {})
	return rooted
})
holder.transport.sendNode({ tag: 'message', attrs: { id: 'RET-1', from: '628123456789@s.whatsapp.net', type: 'chat' }, content: [] })
await waitFor(() => ref !== undefined, 'handler ran')
globalThis.gc()
await sleep(20)
console.log('before-bound:' + (ref.deref() !== undefined ? 'retained' : 'released'))
await waitFor(() => acksFor(rig, 'RET-1').length >= 1, 'bound ack', 9000)
globalThis.gc()
await sleep(20)
globalThis.gc()
await sleep(20)
console.log('after-ack:' + (ref.deref() !== undefined ? 'retained' : 'released'))
console.log('rooted-alive:' + (rooted !== undefined ? 'yes' : 'no'))
await client.end().catch(() => {})
`

test('HB-1035 add. 40: the stanza is released once its ack decision lands', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix326-b2-closure-'))
	const script = join(dir, 'probe.mjs')
	writeFileSync(script, childScript)
	const output = await new Promise((resolve, reject) => {
		execFile(process.execPath, ['--expose-gc', script], { timeout: 30_000 }, (error, stdout, stderr) => {
			if (error) {
				reject(new Error(`probe child failed: ${error.message}\n${stderr}`))
				return
			}

			resolve(stdout)
		})
	})
	assert.match(output, /before-bound:retained/, 'control: the rooted chain retains the stanza before the bound')
	assert.match(output, /after-ack:released/, 'the stanza is released after the ack decision')
	assert.match(output, /rooted-alive:yes/)
})
