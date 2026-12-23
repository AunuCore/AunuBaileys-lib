// fix1859 (HB-982 addendum 216): the bulk-communities
// examined budget reset per candidate container, so N junk
// containers forced N x 16385 reads in one answer while
// every other budget was already shared. The budget is now
// shared across containers (mirrors fix1824). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}

test('fix1859: junk containers share one examined budget per answer', async () => {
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
	const container = () => node('communities', {}, Array.from({ length: 20_000 }, junkChild))
	const port = {
		async query() {
			return node('iq', { type: 'result' }, [container(), container(), container(), container()])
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
	}
	const communities = new CommunitiesService(port, new TypedBus())
	communities.start()
	const data = await communities.communityFetchAllParticipating()
	assert.deepEqual(data, {})
	assert.ok(tagReads <= 16_390, `one shared budget bounds the scan (saw ${tagReads} tag reads)`)
	communities.dispose()
})
