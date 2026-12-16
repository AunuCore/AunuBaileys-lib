// Item 133 (HB-725 add. 9): the SQL/Mongo/Redis list()
// enumeration cap refused at 50.001 keys, so the adapter
// cap trim never ran on those backends past that flood.
// The backends now expose a bounded trim listing that
// counts past the cap, and the trim converges.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SqlKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

test('item 133: a save over a 50.001-key SQL flood trims instead of dying on the enumeration cap', async () => {
	const rows = new Map()
	const client = {
		execute: async (sql, params) => {
			if (sql.startsWith('INSERT')) {
				rows.set(params[0], params[1])
			} else if (sql.startsWith('DELETE')) {
				rows.delete(params[0])
			}
		},
		query: async (sql, params) => {
			if (sql.includes('WHERE k =')) {
				const value = rows.get(params[0])
				return value === undefined ? [] : [{ k: params[0], v: value }]
			}

			const limit = Number(/LIMIT (\d+)/.exec(sql)?.[1] ?? Number.MAX_SAFE_INTEGER)
			const pattern = String(params[0]).replace(/\\%/g, '%').replace(/\\_/g, '_').replace(/\\\\/g, '\\')
			const prefix = pattern.endsWith('%') ? pattern.slice(0, -1) : pattern
			return [...rows.keys()].filter((key) => key.startsWith(prefix)).slice(0, limit).map((key) => ({ k: key }))
		}
	}
	for (let id = 1; id <= 50_001; id += 1) {
		rows.set(`default:pre-key:${id}`, 'x')
	}

	const auth = makeAuthStateFromStore(new SqlKeyValueStore(client, 'sqlite'))
	const bundle = await new EngineSignalProvider(new InMemorySignalStore()).ownPreKeyBundle({ oneTimeCount: 1 })
	const record = bundle.preKeys[0]
	await auth.signalStore.savePreKey({ keyId: 60_000, keyPair: record.keyPair })
	assert.ok(rows.size < 50_002, `the trim deleted victims past the enumeration cap (rows=${rows.size})`)
	assert.ok(rows.has('default:pre-key:60000'), 'the just-saved pre-key survives its own trim')
})
