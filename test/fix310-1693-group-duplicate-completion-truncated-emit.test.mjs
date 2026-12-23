// fix310-1693-group-duplicate-completion-truncated-emit.test.mjs
// — HB-897 addendum 19 (batch 3.1.0 G3 item 25): a
// duplicate bulk copy whose completion turned the
// combined record truncated never joined truncatedIds,
// so the emit published the partial combined roster
// while the cache kept serving the first copy. The
// completion now syncs the withholding with the
// combined verdict. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const X = '120363000000000001@g.us'
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)

test('fix1693: a duplicate completion that truncates is withheld from the emit and refetched', async () => {
	const junk = Array.from({ length: 8200 }, () => node('junk'))
	const firstCopy = node('group', { id: X.split('@')[0], subject: 'S', size: '0' }, [])
	const duplicateCopy = node('group', { id: X.split('@')[0], subject: 'S', size: '5' }, [
		node('participant', { jid: '628111@s.whatsapp.net' }),
		node('participant', { jid: '628222@s.whatsapp.net' }),
		...junk
	])
	let queries = 0
	const port = {
		async query(sent) {
			queries += 1
			const child = sent.content[0]
			if (child.tag === 'participating') {
				return iqResult([node('groups', {}, [firstCopy, duplicateCopy])])
			}
			return iqResult([node('group', { id: X.split('@')[0], subject: 'S', size: '5' }, [node('participant', { jid: '628111@s.whatsapp.net' })])])
		},
		sendNode() {},
		onNode() { return () => {} },
		state() { return 'registered' },
		creds() { return undefined }
	}
	const bus = new TypedBus()
	let emitParticipants = -1
	bus.on('groups.update', (payload) => {
		const record = payload.groups.find((entry) => entry.id === X)
		if (record && Array.isArray(record.participants)) emitParticipants = record.participants.length
	})
	const groups = new GroupsService(port, bus)
	groups.start()
	const data = await groups.fetchAllParticipating()
	assert.equal(data[X]?.participants.length, 2, 'the return keeps the combined best answer')
	assert.equal(emitParticipants, -1, 'the truncated combined roster is withheld from the emit')
	const queriesAfterBulk = queries
	const cached = await groups.getGroupMetadata(X)
	assert.ok(queries > queriesAfterBulk, 'the next read refetches instead of serving the first copy')
	assert.equal(cached.participants.length, 1, 'the refetched record answers')
	groups.dispose()
})
