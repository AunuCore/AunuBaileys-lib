// fix325-coord13-disposed-retention.test.mjs — COORD13 (batch 3.0.25)
//
// Item 384 (HB-1043 addendum 26): every host-port await
//   registered a permanent .then reaction on the
//   instance's shared disposedSignal promise — the
//   reject closure was never released when the port
//   settled, so retention grew without bound over the
//   instance's life (invariant A). Awaits now register
//   a waiter they remove as they settle.
//
// Retention is a heap property, so the trial runs in a
// child process with --expose-gc: many sendStickerReaction
// calls (count 30) on ONE PhotoReactions instance must
// not retain materially more heap than the same work
// spread over fresh instances. The old shared-signal
// shape retains one reaction per await on the shared
// instance and grows by megabytes.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const childSource = `
import { createHash } from 'node:crypto'
import { PhotoReactions } from ${JSON.stringify(new URL('../dist/esm/services/photo-reactions.js', import.meta.url).href)}

const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const KEY32 = new Uint8Array(32).fill(0x44)
const webpChunk = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	out.set(new TextEncoder().encode(fourCC), 0)
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}
const WEBP = (() => {
	const data = new Uint8Array(15)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, ((10 - 1) | ((12 - 1) << 14)) >>> 0, true)
	const chunkBytes = webpChunk('VP8L', data)
	const out = new Uint8Array(12 + chunkBytes.length)
	out.set(new TextEncoder().encode('RIFF'), 0)
	new DataView(out.buffer).setUint32(4, 4 + chunkBytes.length, true)
	out.set(new TextEncoder().encode('WEBP'), 8)
	out.set(chunkBytes, 12)
	return out
})()
const mk = () =>
	new PhotoReactions({
		upload: async (bytes) => ({
			url: 'https://mmg.whatsapp.net/v/s1',
			directPath: '/v/s1',
			mimetype: 'image/webp',
			fileSha256: sha(bytes),
			mediaKey: KEY32
		}),
		send: async () => {},
		sleep: async () => {}
	})
const heap = () => {
	globalThis.gc()
	globalThis.gc()
	return process.memoryUsage().heapUsed
}
const CALLS = 3000
const key = { chat: '628123@s.whatsapp.net', id: 'M1' }

// Shared instance: warm up (upload cache, JIT), then measure.
const shared = mk()
for (let i = 0; i < 20; i++) {
	await shared.sendStickerReaction(key, WEBP, { count: 30 })
}
const sharedBefore = heap()
for (let i = 0; i < CALLS; i++) {
	await shared.sendStickerReaction(key, WEBP, { count: 30 })
}
const sharedDelta = heap() - sharedBefore

// Fresh instances: the same total work, one instance per call.
const freshBefore = heap()
for (let i = 0; i < CALLS; i++) {
	const reactions = mk()
	await reactions.sendStickerReaction(key, WEBP, { count: 30 })
}
const freshDelta = heap() - freshBefore

process.stdout.write(JSON.stringify({ sharedDelta, freshDelta }))
`

test('item 384 (HB-1043 add. 26): port awaits leave no per-await retention on a shared instance', () => {
	const dir = mkdtempSync(join(tmpdir(), 'coord13-retention-'))
	const script = join(dir, 'probe.mjs')
	writeFileSync(script, childSource)
	const out = execFileSync(process.execPath, ['--expose-gc', script], { encoding: 'utf8', timeout: 180_000 })
	const { sharedDelta, freshDelta } = JSON.parse(out)
	const MB = 1024 * 1024
	assert.ok(
		sharedDelta < freshDelta + 2 * MB,
		`shared-instance heap growth ${(sharedDelta / MB).toFixed(2)} MiB must stay within 2 MiB of fresh-instance growth ${(freshDelta / MB).toFixed(2)} MiB`
	)
	assert.ok(sharedDelta < 4 * MB, `shared-instance heap growth ${(sharedDelta / MB).toFixed(2)} MiB must stay bounded`)
})
