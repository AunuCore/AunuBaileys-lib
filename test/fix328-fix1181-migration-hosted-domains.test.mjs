// fix328-fix1181 — batch 3.0.28 item 15 (HB-975 addendum 83):
// migration refused session and sender-key files naming
// hosted/hosted.lid user domains — the suffix whitelist
// named only s.whatsapp.net/lid, so every hosted user's
// sessions and sender-key states were lost in migration
// although the same converter already folds hosted
// servers for LID mappings. Hosted spellings now fold
// onto the same provider address as their plain twins.
// Trials fail without the fix; controls pin the plain
// domains and the non-user refusal.

import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { convertLegacyAuthState } from '../dist/esm/migration/convert.js'

const b64 = (bytes) => Buffer.from(bytes).toString('base64')

const legacyDir = async () => {
	const fixtures = new URL('./fixtures/migration/legacy-auth/', import.meta.url)
	const sessionText = await readFile(new URL('session-628222-5@s_whatsapp_net.json', fixtures), 'utf8')
	const senderText = await readFile(new URL('sender-key-120363012345678901@g.us__628222@s.whatsapp.net.json', fixtures), 'utf8')
	const dir = await mkdtemp(join(tmpdir(), 'fix328-mig-'))
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	await writeFile(
		join(dir, 'creds.json'),
		JSON.stringify({
			registered: true,
			signedIdentityKey: {
				public: { type: 'Buffer', data: b64(identity.publicKey) },
				private: { type: 'Buffer', data: b64(identity.privateKey) }
			},
			noiseKey: {
				public: { type: 'Buffer', data: b64(noise.publicKey) },
				private: { type: 'Buffer', data: b64(noise.privateKey) }
			},
			registrationId: 42,
			me: { id: '628111111111@s.whatsapp.net', lid: '123456789012345@lid' }
		})
	)
	return { dir, sessionText, senderText }
}

test('fix1181: hosted and hosted.lid sessions and sender-keys migrate', async () => {
	const { dir, sessionText, senderText } = await legacyDir()
	await writeFile(join(dir, 'session-628222-5@s_whatsapp_net.json'), sessionText)
	await writeFile(join(dir, 'session-628333-5@hosted.json'), sessionText)
	await writeFile(join(dir, 'session-123456789012345-5@hosted_lid.json'), sessionText)
	await writeFile(join(dir, 'sender-key-120363012345678901@g.us__628222@s.whatsapp.net.json'), senderText)
	await writeFile(join(dir, 'sender-key-120363012345678902@g.us__628333@hosted.json'), senderText)
	await writeFile(join(dir, 'sender-key-120363012345678903@g.us__123456789012999@hosted_lid.json'), senderText)
	const result = await convertLegacyAuthState(dir)
	assert.deepEqual(
		result.sessions.map((session) => session.address).sort(),
		['123456789012345.5', '628222.5', '628333.5']
	)
	assert.deepEqual(
		result.senderKeys.map((senderKey) => senderKey.stateKey).sort(),
		[
			'peer:120363012345678901@g.us:628222.0',
			'peer:120363012345678902@g.us:628333.0',
			'peer:120363012345678903@g.us:123456789012999.0'
		]
	)
})

test('fix1181 control: a non-user domain still refuses', async () => {
	const { dir, sessionText } = await legacyDir()
	await writeFile(join(dir, 'session-628444-5@g.us.json'), sessionText)
	const result = await convertLegacyAuthState(dir)
	assert.deepEqual(result.sessions, [])
	assert.ok(result.report.some((entry) => entry.status === 'rejected' && entry.component.startsWith('session/')))
})
