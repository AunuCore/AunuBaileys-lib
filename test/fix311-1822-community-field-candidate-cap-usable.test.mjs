// fix311-1822 — HB-982 addendum 212: the community field
// candidate collection stopped at 1024 raw candidates
// before the usable judgement ran (the groups twin is
// fix1788). Judgement now runs during the scan under the
// shared examined budget. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseCommunityNode } from '../dist/esm/services/communities.js'

const X = '120363000000000001'
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}

test('fix1822: a usable description body behind 1024 blank bodies is read', () => {
	const blanks = Array.from({ length: 1024 }, () => node('body', {}, '   '))
	const parsed = parseCommunityNode(node('community', { id: X, subject: 'S', size: '0' }, [
		node('description', { id: 'd1' }, [...blanks, node('body', {}, 'Halo')])
	]))
	assert.equal(parsed.description, 'Halo')
})
