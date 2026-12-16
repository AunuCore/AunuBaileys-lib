// fix326-b5-groups-field-scan-shared-budget.test.mjs — batch 3.0.26 B5
// item 92 (HB-982 addendum 149): each description/encryption
// candidate scanned its children under its own budget, so
// inner work multiplied with the candidate count while the
// outer walk counted candidates only. Trials fail without
// the fix; controls pin a usable body still winning.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseCommunityNode } from '../dist/esm/services/communities.js'
import { parseGroupNode } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const junkChildren = (count, counter) =>
	Array.from({ length: count }, () => {
		const junk = {}
		Object.defineProperty(junk, 'tag', {
			enumerable: true,
			get() {
				counter.reads += 1
				return 'junk'
			}
		})
		junk.attrs = {}
		return junk
	})

const groupWithDescriptions = (candidates) =>
	node('group', { id: '120363000000000111', subject: 'Grup' }, candidates)

test('item 92: twelve description candidates share one inner-scan budget', () => {
	const single = { reads: 0 }
	parseGroupNode(groupWithDescriptions([node('description', { id: 'd1' }, junkChildren(5000, single))]))
	assert.ok(single.reads >= 5000, `one candidate scans its junk (reads=${single.reads})`)

	const dozen = { reads: 0 }
	const candidates = Array.from({ length: 12 }, (_, index) => node('description', { id: `d${index}` }, junkChildren(5000, dozen)))
	parseGroupNode(groupWithDescriptions(candidates))
	assert.ok(dozen.reads <= 9000, `twelve candidates stay inside the shared budget (reads=${dozen.reads})`)
	assert.ok(dozen.reads < single.reads * 3, 'inner work no longer multiplies with the candidate count')
})

test('item 92: the community parser shares the budget the same way', () => {
	const dozen = { reads: 0 }
	const candidates = Array.from({ length: 12 }, (_, index) => node('description', { id: `d${index}` }, junkChildren(5000, dozen)))
	parseCommunityNode(node('community', { id: '120363000000000111', subject: 'Komunitas' }, candidates))
	assert.ok(dozen.reads <= 9000, `community inner scans stay bounded (reads=${dozen.reads})`)
})

test('item 92 control: a usable body behind junk still wins within the budget', () => {
	const counter = { reads: 0 }
	const metadata = parseGroupNode(
		groupWithDescriptions([
			node('description', { id: 'd1' }, junkChildren(100, counter)),
			node('description', { id: 'd2' }, [node('body', {}, 'Deskripsi nyata')])
		])
	)
	assert.equal(metadata.description, 'Deskripsi nyata')
	assert.equal(metadata.descriptionId, 'd2')
})
