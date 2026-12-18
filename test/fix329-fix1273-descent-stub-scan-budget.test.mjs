// fix1273 (HB-982 addendum 167): the descent budget charged
// one unit per node, but the per-node stub scan examined up to
// 8193 messageStubParameters entries uncharged — the two caps
// multiplied into ~67M iterations inside one inspection. Stub
// entries examined during a descent probe now charge the same
// budget.

import assert from 'node:assert/strict'
import test from 'node:test'

import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'

const makeCountingArray = (counter) => {
	const backing = new Array(8192).fill(0)
	return new Proxy(backing, {
		get(target, prop, receiver) {
			if (typeof prop === 'string' && /^\d+$/.test(prop)) counter.count += 1
			return Reflect.get(target, prop, receiver)
		}
	})
}
const buildGraph = (stubParams, depth) => {
	let nodeObj = { messageStubParameters: stubParams }
	for (let i = 0; i < depth; i++) {
		nodeObj = { messageStubParameters: stubParams, message: nodeObj, quotedMessage: nodeObj, content: nodeObj }
	}
	return nodeObj
}

test('fix1273: stub entries examined in descent probes charge the shared budget', () => {
	const counter = { count: 0 }
	const graph = buildGraph(makeCountingArray(counter), 10)
	const result = inspectMediaDownload(graph)
	assert.ok(result.status !== undefined)
	// The shared stub array is scanned once per inspection
	// (memo) and every examined entry charges the 8192-unit
	// descent budget; the pre-fix multiplication read ~991k
	// indices on this graph.
	assert.ok(counter.count <= 16_384, `indexReads=${counter.count}`)
})

test('fix1273 control: a stub reason still surfaces through the descent', () => {
	const single = inspectMediaDownload({ messageStubParameters: ['view once unavailable'] })
	assert.equal(single.status, 'unavailable')
	assert.equal(single.reason, 'view-once-unavailable')
	const nested = inspectMediaDownload({
		message: { message: { messageStubParameters: ['view once unavailable'] } }
	})
	assert.equal(nested.reason, 'view-once-unavailable')
})
