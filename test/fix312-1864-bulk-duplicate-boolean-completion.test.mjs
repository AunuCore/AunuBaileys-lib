// fix1864 (HB-795 addendum 140): duplicate completion
// skipped every boolean, reasoning a default false is
// indistinguishable from a stated false — but true is a
// stated child presence and false is its absence, so a
// sparse first copy shadowed the rich copy's announcement/
// locked/approval/community markers in both bulk passes.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const ID = '120363000000001000'
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const richChildren = () => [
	node('announcement'),
	node('locked'),
	node('membership_approval_mode', {}, [node('community_join', { state: 'on' })]),
	node('parent')
]
const portFor = (answer) => ({
	async query() {
		return answer
	},
	sendNode() {},
	onNode() {
		return () => {}
	},
	state() {
		return 'registered'
	},
	creds() {
		return undefined
	}
})

test('fix1864: a rich group duplicate completes the sparse booleans', async () => {
	const groups = [
		node('group', { id: ID }),
		node('group', { id: ID, subject: 'Halo' }, richChildren())
	]
	const service = new GroupsService(
		portFor(node('iq', { type: 'result' }, [node('groups', {}, groups)])),
		new TypedBus()
	)
	service.start()
	const data = await service.fetchAllParticipating()
	const record = data[`${ID}@g.us`]
	assert.equal(record?.subject, 'Halo')
	assert.equal(record?.announce, true)
	assert.equal(record?.restrict, true)
	assert.equal(record?.joinApprovalMode, true)
	assert.equal(record?.isCommunity, true)
	service.dispose()
})

test('fix1864: a rich community duplicate completes the sparse booleans', async () => {
	const communities = [
		node('community', { id: ID }),
		node('community', { id: ID, subject: 'Halo' }, richChildren())
	]
	const service = new CommunitiesService(
		portFor(node('iq', { type: 'result' }, [node('communities', {}, communities)])),
		new TypedBus()
	)
	service.start()
	const data = await service.communityFetchAllParticipating()
	const record = data[`${ID}@g.us`]
	assert.equal(record?.subject, 'Halo')
	assert.equal(record?.announce, true)
	assert.equal(record?.restrict, true)
	assert.equal(record?.joinApprovalMode, true)
	assert.equal(record?.isCommunity, true)
	service.dispose()
})

test('fix1864 control: a sparse duplicate never erases stated booleans', async () => {
	const groups = [
		node('group', { id: ID, subject: 'Halo' }, richChildren()),
		node('group', { id: ID })
	]
	const service = new GroupsService(
		portFor(node('iq', { type: 'result' }, [node('groups', {}, groups)])),
		new TypedBus()
	)
	service.start()
	const data = await service.fetchAllParticipating()
	const record = data[`${ID}@g.us`]
	assert.equal(record?.announce, true)
	assert.equal(record?.restrict, true)
	assert.equal(record?.joinApprovalMode, true)
	assert.equal(record?.isCommunity, true)
	service.dispose()
})
