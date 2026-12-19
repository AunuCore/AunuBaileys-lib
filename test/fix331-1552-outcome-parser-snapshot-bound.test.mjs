// fix331-1552 — HB-982 addendum 189: parseParticipantOutcomes
// snapshotted the requested list unbounded (50,000
// entries read for one outcome).

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseParticipantOutcomes } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const countingArray = (arr) => {
	let reads = 0
	const proxy = new Proxy(arr, {
		get(target, prop, receiver) {
			if (typeof prop === 'string' && /^\d+$/.test(prop)) reads += 1
			return Reflect.get(target, prop, receiver)
		}
	})
	return { proxy, reads: () => reads }
}

const outcomeNode = node('add', {}, [node('participant', { jid: '628111@s.whatsapp.net' }, [])])

test('fix1552: a 50,000-entry participant list refuses under the examined bound', () => {
	const list = Array.from({ length: 50000 }, (_, i) => `${1000000000 + i}@s.whatsapp.net`)
	list[49999] = '628111@s.whatsapp.net'
	const { proxy, reads } = countingArray(list)
	assert.throws(
		() => parseParticipantOutcomes(outcomeNode, 'add', proxy),
		(err) => err && err.code === 'groups/invalid-response'
	)
	assert.ok(reads() <= 16384, `index reads stay bounded (got ${reads()})`)
})

test('fix1552 control: an ordinary list still parses its outcome', () => {
	const outcomes = parseParticipantOutcomes(outcomeNode, 'add', ['628111@s.whatsapp.net'])
	assert.equal(outcomes.length, 1)
	assert.equal(outcomes[0].jid, '628111@s.whatsapp.net')
})
