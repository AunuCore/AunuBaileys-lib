// fix332-fix1586 — batch 3.0.32 item 18 (HB-1052 addendum 3,
// run-3072): buildMemberLabelMetaNode re-read the caller's label
// after the encode, so a getter answering "Team" to the encode
// and "" to the meta shipped a proto installing the label beside
// a user_delete meta. The memberLabel build now encodes and
// derives its meta from one pinned snapshot. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOutgoing } from '../dist/esm/services/content.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'

const metaReason = (built) => built.metaNode?.attrs?.tag_reason
const protoLabel = (built) => parseMessageProto(built.protoBytes).content?.memberLabel?.label

test('fix1586: a swapping label getter cannot split meta from proto', () => {
	let labelReads = 0
	const swapLabel = {}
	Object.defineProperty(swapLabel, 'label', {
		enumerable: true,
		get() { labelReads += 1; return labelReads === 1 ? 'Team' : '' }
	})
	const built = buildOutgoing({ memberLabel: swapLabel })
	assert.equal(protoLabel(built), 'Team')
	assert.equal(metaReason(built), 'user_update', 'the meta describes the label the proto carries')
	assert.equal(labelReads, 1, 'the label was read exactly once, into the pinned snapshot')
})

test('fix1586 control: a plain label installs with user_update', () => {
	const built = buildOutgoing({ memberLabel: { label: 'Team' } })
	assert.equal(protoLabel(built), 'Team')
	assert.equal(metaReason(built), 'user_update')
})

test('fix1586 control: an empty label clears with user_delete', () => {
	const built = buildOutgoing({ memberLabel: { label: '' } })
	assert.equal(protoLabel(built), '')
	assert.equal(metaReason(built), 'user_delete')
})
