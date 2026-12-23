// fix310-1736-bulk-duplicate-whole-roster-supersedes-truncated.test.mjs —
// HB-897 addendum 20 (batch 3.1.0 item 67): when the first
// bulk copy was roster-truncated with a partial non-empty
// roster and a duplicate copy in the same response stated
// the whole roster, completion never adopted it (the target
// roster was not empty) and combinedTruncated inherited
// the first copy's true with no recovery — the bulk answer
// returned the partial roster and the next read refetched.
// A whole duplicate roster now completes a truncated
// target, and the combined verdict recovers to whole.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const PN = '628111@s.whatsapp.net'
const GID = '12345@g.us'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)
const participant = (jid) => node('participant', { jid, type: 'superadmin' })
const truncatedCopy = () => {
	const children = [participant('628111@s.whatsapp.net')]
	for (let i = 0; i < 8200; i += 1) children.push(node('junk', {}))
	children.push(participant('628222@s.whatsapp.net'), participant('628333@s.whatsapp.net'))
	return node('group', { id: '12345', subject: 'G', creator: PN, creation: '1700000000', size: '3' }, children)
}
const fullCopy = () =>
	node('group', { id: '12345', subject: 'G', creator: PN, creation: '1700000000', size: '3' }, [
		participant('628111@s.whatsapp.net'),
		participant('628222@s.whatsapp.net'),
		participant('628333@s.whatsapp.net')
	])

class K2Port {
	constructor(bulkGroups) {
		this.queries = []
		this.identity = new IdentityMap()
		this.signal = undefined
		this.bulkGroups = bulkGroups
	}
	sendNode() {}
	query(queriedNode) {
		this.queries.push(queriedNode)
		const child = queriedNode.content?.[0]
		if (child?.tag === 'participating') return Promise.resolve(iqResult([node('groups', {}, this.bulkGroups)]))
		return Promise.resolve(iqResult([fullCopy()]))
	}
	onNode() {
		return () => {}
	}
	state() {
		return 'registered'
	}
	creds() {
		return { me: { id: PN }, registrationId: 42 }
	}
}

const runK2 = async (bulkGroups) => {
	const port = new K2Port(bulkGroups)
	const bus = new TypedBus()
	const emits = []
	bus.on('groups.update', (payload) => {
		for (const g of payload.groups) emits.push(`${g.id}:p${g.participants.length}:s${g.size}`)
	})
	const groups = new GroupsService(port, bus)
	const bulk = await groups.fetchAllParticipating()
	const ret = bulk[GID]
	const queriesAfterBulk = port.queries.length
	const cached = await groups.getGroupMetadata(GID)
	const refetched = port.queries.length > queriesAfterBulk
	groups.dispose()
	return {
		retP: ret ? ret.participants.length : 'none',
		retSize: ret ? ret.size : 'none',
		emits: emits.join(',') || 'none',
		cacheP: cached.participants.length,
		refetched
	}
}

test('control: a single whole copy returns, emits and caches the whole roster', async () => {
	const control = await runK2([fullCopy()])
	assert.equal(control.retP, 3)
	assert.equal(control.retSize, 3)
	assert.equal(control.emits, `${GID}:p3:s3`)
	assert.equal(control.cacheP, 3)
	assert.equal(control.refetched, false)
})

test('a whole duplicate supersedes the truncated first copy', async () => {
	const treatment = await runK2([truncatedCopy(), fullCopy()])
	assert.equal(treatment.retP, 3, 'the bulk answer carries the whole roster the response stated')
	assert.equal(treatment.retSize, 3)
	assert.equal(treatment.emits, `${GID}:p3:s3`, 'the completed record emits as whole')
	assert.equal(treatment.cacheP, 3)
	assert.equal(treatment.refetched, false, 'the completed record is cached; no refetch')
})

test('control: a truncated copy alone still withholds its partial roster', async () => {
	const control = await runK2([truncatedCopy()])
	assert.equal(control.retP, 1)
	assert.equal(control.emits, 'none', 'a truncated record never emits as whole')
})
