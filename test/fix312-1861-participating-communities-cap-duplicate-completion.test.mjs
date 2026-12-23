// fix1861 (HB-795 addendum 137): the participating-
// communities cap broke the scan at 2048 parsed communities
// before an entry was read, so a rich duplicate behind a
// full listing never completed the sparse first copy. The
// cap now stops only new ids; duplicates complete under the
// examined budget (mirrors fix1860). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}

test('fix1861: a rich duplicate behind the cap completes the sparse community', async () => {
	const sparseId = '120363000000001000'
	const communities = [node('community', { id: sparseId })]
	for (let i = 1; i < 2048; i += 1) {
		communities.push(node('community', { id: `12036300000000${2000 + i}`, subject: `C${i}` }))
	}

	communities.push(node('community', { id: sparseId, subject: 'Halo', creator: '628111@s.whatsapp.net' }))
	const port = {
		async query() {
			return node('iq', { type: 'result' }, [node('communities', {}, communities)])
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
	const service = new CommunitiesService(port, new TypedBus())
	service.start()
	const data = await service.communityFetchAllParticipating()
	assert.equal(Object.keys(data).length, 2048, 'the listing stays at the cap')
	const sparse = data[`${sparseId}@g.us`]
	assert.equal(sparse?.subject, 'Halo', 'the duplicate completed the subject')
	assert.equal(sparse?.owner, '628111@s.whatsapp.net', 'the duplicate completed the owner')
	service.dispose()
})
