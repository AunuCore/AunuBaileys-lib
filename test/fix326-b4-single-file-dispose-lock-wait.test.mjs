// Item 132 (HB-631 add. 23): SingleFileKeyValueStore
// dispose() did not interrupt a lock wait — the write
// parked until the deadline with its retry timer alive
// past teardown. Dispose now wakes the wait, which
// refuses closed at once.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore } from '../dist/esm/store/index.js'

test('item 132: dispose during a lock wait settles the write closed immediately', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix326-b4-132-'))
	try {
		const file = path.join(dir, 'auth.json')
		// A live holder: this process's pid in the lock token
		// is never age-stolen, so the wait runs to its deadline.
		await fs.writeFile(`${file}.lock`, `${process.pid}:holder:token`)
		const store = new SingleFileKeyValueStore(file, { fileLockTimeoutMs: 3000 })
		const started = Date.now()
		const write = store.set('default:creds', 'x')
		await new Promise((resolve) => setTimeout(resolve, 100))
		store.dispose()
		await assert.rejects(write, (error) => error?.code === 'auth-state/closed')
		assert.ok(Date.now() - started < 2000, 'the write settled at dispose, not at the 3000ms deadline')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
