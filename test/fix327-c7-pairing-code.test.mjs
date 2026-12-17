// fix327-c7-pairing-code.test.mjs — batch 3.0.27 cluster
// C7 items 53 (HB-1004 addendum 327) and 62 (HB-496
// addendum 2).
//
// Item 53: a non-function onCredsRestored (string, null)
// was silently dropped by the PairingCodeManager
// constructor while every sibling option refused with
// session/bad-pairing-code-options — the host believed its
// restore announcement was wired and it never ran.
// Item 62: the manager's default timers were unref'd, so
// a process whose only pending work was a pairing verdict
// (a save bound, a query bound, dispose's save bound)
// drained its event loop and exited before the verdict
// published. The timers are ref'd now; dispose still
// clears every one of them. Proven in a child process
// with no other ref'd work: before the fix it exits
// silently, after it the verdict prints.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

import { generateX25519KeyPair, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const execFileAsync = promisify(execFile)

const PAIR_A = generateX25519KeyPair()
const PAIR_B = generateX25519KeyPair()
const baseCreds = () =>
	normalizeCredentials({
		identityKey: { public: PAIR_A.publicKey, private: PAIR_A.privateKey },
		noiseKey: { public: PAIR_B.publicKey, private: PAIR_B.privateKey },
		registrationId: 42
	})

const helloResponse = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'link_code_companion_reg',
			attrs: { stage: 'companion_hello' },
			content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-test-01') }]
		}
	]
})

const makeManager = (hostOverrides = {}) => {
	let current = baseCreds()
	return new PairingCodeManager({
		port: { query: async () => helloResponse(), sendNode: () => {} },
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async () => {},
			isRegistered: () => false,
			...hostOverrides
		},
		timeoutMs: 60_000,
		saveTimeoutMs: 40
	})
}

test('HB-1004 add.327: a non-function onCredsRestored refuses construction', () => {
	const isBadOptions = (err) => err?.code === 'session/bad-pairing-code-options'
	assert.throws(() => makeManager({ onCredsRestored: 'announce' }), isBadOptions)
	assert.throws(() => makeManager({ onCredsRestored: null }), isBadOptions)
	assert.throws(() => makeManager({ onCredsRestored: 42 }), isBadOptions)
	// Controls: omitted and function values construct.
	makeManager()
	makeManager({ onCredsRestored: () => {} })
})

const childSource = (mode) => `
import { generateX25519KeyPair, normalizeCredentials } from ${JSON.stringify(new URL('../dist/esm/kernel/session/index.js', import.meta.url).href)}
import { PairingCodeManager } from ${JSON.stringify(new URL('../dist/esm/kernel/session/pairing-code.js', import.meta.url).href)}

const pairA = generateX25519KeyPair()
const pairB = generateX25519KeyPair()
let current = normalizeCredentials({
	identityKey: { public: pairA.publicKey, private: pairA.privateKey },
	noiseKey: { public: pairB.publicKey, private: pairB.privateKey },
	registrationId: 42
})
const manager = new PairingCodeManager({
	port: {
		query: async () => ({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'link_code_companion_reg',
					attrs: { stage: 'companion_hello' },
					content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-test-01') }]
				}
			]
		}),
		sendNode: () => {}
	},
	host: {
		getCreds: () => current,
		setCreds: (creds) => {
			current = creds
		},
		saveCreds: () => new Promise(() => {}),
		isRegistered: () => false
	},
	timeoutMs: 60000,
	saveTimeoutMs: 50
})
const request = manager.requestPairingCode('6281234567890')
${
	mode === 'verdict'
		? `request.then(
	() => console.log('VERDICT ok'),
	(err) => console.log('VERDICT ' + (err?.code ?? 'unknown'))
)`
		: `request.catch(() => {})
manager.dispose().then(() => console.log('DISPOSED'))`
}
`

const runChild = async (mode) => {
	const dir = mkdtempSync(join(tmpdir(), 'fix327-c7-'))
	const file = join(dir, 'child.mjs')
	writeFileSync(file, childSource(mode))
	const { stdout } = await execFileAsync(process.execPath, [file], { timeout: 20_000 })
	return stdout
}

test('HB-496 add.2: a process awaiting only the save verdict stays alive for it', async () => {
	const stdout = await runChild('verdict')
	assert.match(stdout, /VERDICT session\//, `the save-bound verdict must publish before exit, got: ${JSON.stringify(stdout)}`)
})

test('HB-496 add.2: dispose awaiting a stuck save stays alive for its bound', async () => {
	const stdout = await runChild('dispose')
	assert.match(stdout, /DISPOSED/, `dispose must reach its save bound before exit, got: ${JSON.stringify(stdout)}`)
})
