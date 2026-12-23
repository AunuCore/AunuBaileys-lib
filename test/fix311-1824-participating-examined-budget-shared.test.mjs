// fix311-1824 — HB-982 addendum 213: the participating
// examined budget reset per <groups> container, so N junk
// containers forced N x 16385 reads in one answer. The
// budget is now shared across containers. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}

test('fix1824: junk containers share one examined budget per answer', async () => {
	let tagReads = 0
	const junkChild = () => {
		const child = { attrs: {} }
		Object.defineProperty(child, 'tag', {
			get() {
				tagReads += 1
				return 'junk'
			}
		})
		return child
	}
	const container = () => node('groups', {}, Array.from({ length: 20_000 }, junkChild))
	const port = {
		async query() {
			return node('iq', { type: 'result' }, [container(), container(), container(), container()])
		},
		sendNode() {},
		onNode() { return () => {} },
		state() { return 'registered' },
		creds() { return undefined }
	}
	const groups = new GroupsService(port, new TypedBus())
	groups.start()
	const data = await groups.fetchAllParticipating()
	assert.deepEqual(data, {})
	assert.ok(tagReads <= 16_390, `one shared budget bounds the scan (saw ${tagReads} tag reads)`)
	groups.dispose()
})
