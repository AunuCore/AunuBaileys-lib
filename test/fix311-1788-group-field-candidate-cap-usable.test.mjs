// fix311-1788 — HB-982 addendum 207: the field candidate
// collection stopped at 1024 raw candidates before the
// usable judgement ran, so a valid body/key at position
// 1025 vanished. Judgement now runs during the scan under
// the shared examined budget. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseGroupNode } from '../dist/esm/services/groups.js'

const X = '120363000000000001'
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}

test('fix1788: a usable description body behind 1024 blank bodies is read', () => {
	const blanks = Array.from({ length: 1024 }, () => node('body', {}, '   '))
	const parsed = parseGroupNode(node('group', { id: X, subject: 'S', size: '0' }, [
		node('description', { id: 'd1' }, [...blanks, node('body', {}, 'Halo')])
	]))
	assert.equal(parsed.description, 'Halo')
	const control = parseGroupNode(node('group', { id: X, subject: 'S', size: '0' }, [
		node('description', { id: 'd1' }, [node('body', {}, 'Halo')])
	]))
	assert.equal(control.description, 'Halo', 'control still reads')
})
