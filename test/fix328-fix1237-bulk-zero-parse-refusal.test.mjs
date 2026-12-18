// fix1237 (HB-795 add. 70): a bulk participating answer whose group
// records all failed to parse resolved {} and evicted the whole cache.
// Zero-parse with group elements present is an invalid response.
import assert from 'node:assert/strict'
import test from 'node:test'
import { GroupsService } from '../dist/esm/services/groups.js'

const G1 = '120363111111111111@g.us'
const G2 = '120363222222222222@g.us'
const iqResult = (content) => ({ tag: 'iq', attrs: { type: 'result' }, content })
const groupNode = (id, subject) => ({
	tag: 'group', attrs: { id, subject, size: '1' },
	content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' } }]
})
const codeOf = async (fn) => {
	try { await fn(); return 'OK' } catch (err) { return err?.code ?? 'unknown' }
}
const setup = () => {
	let bulkContent = []
	let queries = 0
	const port = {
		query: async (node) => {
			queries += 1
			if (node.content?.[0]?.tag === 'participating') return iqResult(bulkContent)
			return iqResult([groupNode(node.attrs.to, 'Subjek Cache')])
		}
	}
	const bus = { on: () => () => {}, emit: () => {} }
	const svc = new GroupsService(port, bus)
	svc.start()
	return { svc, setBulk: (c) => { bulkContent = c }, queries: () => queries }
}

test('fix1237: all-malformed bulk refuses and keeps the cache', async () => {
	const { svc, setBulk, queries } = setup()
	try {
		await svc.getGroupMetadata(G1)
		setBulk([{ tag: 'groups', attrs: {}, content: [
			{ tag: 'group', attrs: { subject: 'Tanpa Id' }, content: [] },
			{ tag: 'group', attrs: { id: 'abc@g.us', subject: 'Id Hantu' }, content: [] }
		] }])
		assert.equal(await codeOf(() => svc.fetchAllParticipating()), 'groups/invalid-response')
		const before = queries()
		await svc.getGroupMetadata(G1)
		assert.equal(queries(), before, 'cached metadata survives the refused bulk answer')
	} finally { svc.dispose() }
})

test('fix1237 control: a genuinely empty groups node still resolves empty', async () => {
	const { svc, setBulk } = setup()
	try {
		setBulk([{ tag: 'groups', attrs: {}, content: [] }])
		assert.deepEqual(await svc.fetchAllParticipating(), {})
	} finally { svc.dispose() }
})

test('fix1237 control: a malformed record beside a parsed one still resolves', async () => {
	const { svc, setBulk } = setup()
	try {
		setBulk([{ tag: 'groups', attrs: {}, content: [groupNode(G2, 'Grup Dua'), { tag: 'group', attrs: { subject: 'Rusak' }, content: [] }] }])
		const data = await svc.fetchAllParticipating()
		assert.deepEqual(Object.keys(data), [G2])
	} finally { svc.dispose() }
})
