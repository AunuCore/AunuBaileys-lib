// fix310-1705-singlefile-invalid-utf8.test.mjs —
// HB-1018 addendum 126 (fix1705): the single-file read
// decoded lossily, so an invalid UTF-8 byte inside a
// JSON string loaded as U+FFFD and the next save
// persisted the mangled record — the record read was
// not the record on disk. The decode is now fatal:
// invalid UTF-8 is corrupt-file.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore } from '../dist/esm/store/auth-state.js'

test('control: valid multibyte UTF-8 loads verbatim', async () => {
	const dir = await fs.mkdtemp(join(tmpdir(), 'fix1705-'))
	try {
		const p = join(dir, 'auth.json')
		await fs.writeFile(p, Buffer.from(JSON.stringify({ version: 1, entries: { k: 'café' } }), 'utf8'))
		const store = new SingleFileKeyValueStore(p)
		try {
			assert.equal(await store.get('k'), 'café')
		} finally {
			store.dispose()
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('an invalid UTF-8 byte inside a string is corrupt-file, never a mangled load', async () => {
	const dir = await fs.mkdtemp(join(tmpdir(), 'fix1705-'))
	try {
		const p = join(dir, 'auth.json')
		const head = Buffer.from('{"version":1,"entries":{"k":"abc', 'utf8')
		const tail = Buffer.from('def"}}', 'utf8')
		const original = Buffer.concat([head, Buffer.from([0xff]), tail])
		await fs.writeFile(p, original)
		const store = new SingleFileKeyValueStore(p)
		try {
			await assert.rejects(store.get('k'), (err) => err && err.code === 'auth-state/corrupt-file')
			await assert.rejects(store.set('k2', 'x'), (err) => err && err.code === 'auth-state/corrupt-file')
			assert.ok((await fs.readFile(p)).equals(original), 'the file on disk is never rewritten mangled')
		} finally {
			store.dispose()
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('a BOM-prefixed file stays corrupt-file', async () => {
	const dir = await fs.mkdtemp(join(tmpdir(), 'fix1705-'))
	try {
		const p = join(dir, 'auth.json')
		await fs.writeFile(p, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ version: 1, entries: { k: 'v' } }), 'utf8')]))
		const store = new SingleFileKeyValueStore(p)
		try {
			await assert.rejects(store.get('k'), (err) => err && err.code === 'auth-state/corrupt-file')
		} finally {
			store.dispose()
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
