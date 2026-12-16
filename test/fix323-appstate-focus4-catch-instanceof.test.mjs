// fix323-appstate-focus4-catch-instanceof.test.mjs —
// batch 3.0.23 item 95 (HB-1004 addendum 233), F2 slice:
// `instanceof KernelError` inside catch blocks threw a
// fresh raw TypeError when the caught value was a revoked
// proxy, replacing the structured verdict. The catch
// classifications now run through a guarded predicate.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { ContactsService } from '../dist/esm/services/contacts.js'

const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const port = () => ({ query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) })

const testKeys = () => {
	const seed = (label) => new Uint8Array(createHash('sha256').update(label).digest())
	return {
		keyId: new Uint8Array([9]),
		indexKey: seed('index'),
		valueEncryptionKey: seed('enc'),
		valueMacKey: seed('vmac'),
		snapshotMacKey: seed('smac'),
		patchMacKey: seed('pmac')
	}
}

test('HB-1004 add.233: a patcher throwing a revoked proxy takes the provider-failed verdict', async () => {
	const patcher = {
		applyPatch: () => {
			throw revoked({})
		}
	}
	const chats = new ChatsService(port(), undefined, patcher)
	await assert.rejects(() => chats.chatModify('628222@s.whatsapp.net', { archive: true }), hasCode('service/app-state-provider-failed'))
})

test('HB-1004 add.233: a favorites element getter throwing a revoked proxy takes the invalid-request verdict', async () => {
	const chats = new ChatsService(port())
	const jids = new Proxy(['628222@s.whatsapp.net'], {
		get(target, prop, receiver) {
			if (prop === '0') {
				throw revoked({})
			}
			return Reflect.get(target, prop, receiver)
		}
	})
	await assert.rejects(() => chats.addToFavorites(jids), hasCode('service/invalid-request'))
})

test('HB-1004 add.233: an onWhatsApp element getter throwing a revoked proxy takes the invalid-request verdict', async () => {
	const contacts = new ContactsService(port())
	const numbers = new Proxy(['628123456789'], {
		get(target, prop, receiver) {
			if (prop === '0') {
				throw revoked({})
			}
			return Reflect.get(target, prop, receiver)
		}
	})
	await assert.rejects(() => contacts.onWhatsApp(numbers), hasCode('service/invalid-request'))
})

test('HB-1004 add.233: a spec index getter throwing a revoked proxy takes the invalid-request verdict', () => {
	const patcher = new AppStatePatcher(port(), { keys: () => testKeys() })
	const spec = {
		collection: 'regular_low',
		get index() {
			throw revoked({})
		},
		apiVersion: 5,
		operation: 'SET',
		actionField: 56,
		actionInner: new Uint8Array([1])
	}
	assert.throws(() => patcher.buildPatchNode(spec), hasCode('service/invalid-request'))
})

test('HB-1004 add.233: an indexValueMap iterator throwing a revoked proxy takes the invalid-request verdict', async () => {
	const map = new Map()
	map[Symbol.iterator] = () => {
		throw revoked({})
	}
	const patcher = new AppStatePatcher(port(), {
		keys: () => testKeys(),
		state: () => ({ version: 0, hash: new Uint8Array(128), indexValueMap: map })
	})
	await assert.rejects(
		() =>
			patcher.applyPatch({
				collection: 'regular_low',
				index: ['favorites'],
				apiVersion: 5,
				operation: 'SET',
				actionField: 56,
				actionInner: new Uint8Array([1])
			}),
		hasCode('service/invalid-request')
	)
})
