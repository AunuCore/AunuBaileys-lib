// fix323-groups-outcome-snapshot-fallback.test.mjs — batch
// 3.0.23 group G1 regressions:
//
//   item 19 HB-1004 addendum 208: the groups outcome fallback
//     re-read attrs.jid after the participant chain rejected
//     the first read, so a flipping getter retargeted the
//     outcome at a participant the first read never named.
//   item 24 HB-852 addendum 5: the communities outcome scan
//     had no raw-jid fallback, so a leading-zero answer with
//     an explicit 403 read as 'missing'.
//
// Both scans now resolve identity from one snapshot read per
// attribute (chain + fallback). Fully offline; fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)

const outcomePort = (entries) => ({
	onNode: () => () => {},
	sendNode: () => {},
	query: async () => iqResult([node('add', {}, entries)])
})

const byJid = (outcomes) => Object.fromEntries(outcomes.map((entry) => [entry.jid, entry.status]))

const PN_A = '628111@s.whatsapp.net'
const PN_B = '628222@s.whatsapp.net'

// A participant entry whose jid getter answers a leading-zero
// spelling of A on the first read and B on every later read.
const flippingEntry = () => {
	let jidReads = 0
	const attrs = { error: '403' }
	Object.defineProperty(attrs, 'jid', {
		enumerable: true,
		get() {
			jidReads += 1
			return jidReads === 1 ? '0628111@s.whatsapp.net' : PN_B
		}
	})
	return { entry: node('participant', attrs), reads: () => jidReads }
}

test('HB-1004 add. 208: a flipping jid getter cannot retarget the groups outcome', async () => {
	const { entry, reads } = flippingEntry()
	const groups = new GroupsService(outcomePort([entry]), new TypedBus())
	const outcomes = await groups.participantsUpdate('111@g.us', [PN_A, PN_B], 'add')
	assert.equal(reads(), 1, 'attrs.jid is read exactly once for chain + fallback')
	assert.deepEqual(byJid(outcomes), {
		[PN_A]: '403',
		[PN_B]: 'missing'
	})
	groups.dispose()
})

test('HB-852 add. 5: the community outcome scan credits a leading-zero answer', async () => {
	const communities = new CommunitiesService(
		outcomePort([node('participant', { jid: '0628111@s.whatsapp.net', error: '403' })]),
		new TypedBus()
	)
	const outcomes = await communities.communityParticipantsUpdate('111@g.us', [PN_A, PN_B], 'add')
	assert.deepEqual(byJid(outcomes), {
		[PN_A]: '403',
		[PN_B]: 'missing'
	})
	communities.dispose()
})

test('HB-852 add. 5 + HB-1004 add. 208: the community fallback reads the same snapshot', async () => {
	const { entry, reads } = flippingEntry()
	const communities = new CommunitiesService(outcomePort([entry]), new TypedBus())
	const outcomes = await communities.communityParticipantsUpdate('111@g.us', [PN_A, PN_B], 'add')
	assert.equal(reads(), 1, 'attrs.jid is read exactly once for chain + fallback')
	assert.deepEqual(byJid(outcomes), {
		[PN_A]: '403',
		[PN_B]: 'missing'
	})
	communities.dispose()
})

test('HB-852 add. 5 control: the groups leading-zero fallback still credits the explicit verdict', async () => {
	const groups = new GroupsService(
		outcomePort([node('participant', { jid: '0628111@s.whatsapp.net', error: '403' })]),
		new TypedBus()
	)
	const outcomes = await groups.participantsUpdate('111@g.us', [PN_A], 'add')
	assert.deepEqual(outcomes, [{ jid: PN_A, status: '403' }])
	groups.dispose()
})
