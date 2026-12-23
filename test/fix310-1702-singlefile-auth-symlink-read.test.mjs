// fix310-1702-singlefile-auth-symlink-read.test.mjs —
// HB-1036 addendum 2 (fix1702): the single-file auth
// read followed a symlink planted at the auth path,
// loading the victim file as the store's own creds and
// landing the load-time 0600 chmod on the victim. The
// read now opens with O_NOFOLLOW and tightens through
// the read handle, bound to the inode actually read.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore } from '../dist/esm/store/auth-state.js'

const fileJson = JSON.stringify({ version: 1, entries: { k: 'v' } })
const modeOf = async (p) => (await fs.stat(p)).mode & 0o777

test('control: a regular 0644 auth file loads and tightens to 0600', async () => {
	const dir = await fs.mkdtemp(join(tmpdir(), 'fix1702-'))
	try {
		const p = join(dir, 'auth.json')
		await fs.writeFile(p, fileJson, { mode: 0o644 })
		await fs.chmod(p, 0o644)
		const store = new SingleFileKeyValueStore(p)
		try {
			assert.equal(await store.get('k'), 'v')
			assert.equal(await modeOf(p), 0o600)
		} finally {
			store.dispose()
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('a symlink at the auth path is refused corrupt-file and the victim is untouched', async () => {
	const dir = await fs.mkdtemp(join(tmpdir(), 'fix1702-'))
	try {
		const victim = join(dir, 'victim.json')
		const link = join(dir, 'auth.json')
		await fs.writeFile(victim, fileJson, { mode: 0o644 })
		await fs.chmod(victim, 0o644)
		await fs.symlink(victim, link)
		const store = new SingleFileKeyValueStore(link)
		try {
			await assert.rejects(store.get('k'), (err) => err && err.code === 'auth-state/corrupt-file')
			assert.equal(await modeOf(victim), 0o644, 'the victim mode never tightened')
			assert.equal((await fs.lstat(link)).isSymbolicLink(), true, 'the link itself is left in place')
		} finally {
			store.dispose()
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('a write over a symlinked path replaces the link, never writes through it', async () => {
	const dir = await fs.mkdtemp(join(tmpdir(), 'fix1702-'))
	try {
		const victim = join(dir, 'victim.json')
		const link = join(dir, 'auth.json')
		await fs.writeFile(victim, fileJson, { mode: 0o644 })
		await fs.chmod(victim, 0o644)
		await fs.symlink(victim, link)
		const store = new SingleFileKeyValueStore(link)
		try {
			// The load inside the write refuses the link
			// structured, so nothing lands anywhere.
			await assert.rejects(store.set('k2', 'x'), (err) => err && err.code === 'auth-state/corrupt-file')
			assert.equal(await fs.readFile(victim, 'utf8'), fileJson, 'victim bytes unchanged')
			assert.equal(await modeOf(victim), 0o644, 'victim mode unchanged')
		} finally {
			store.dispose()
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
