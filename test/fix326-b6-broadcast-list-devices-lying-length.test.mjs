// Fix 3.0.26 regression tests, cluster B6-content item 42
// (HB-1004 addendum 307): validateBroadcastListDevices read
// the caller's live list unguarded — a throwing length or
// element escaped raw, and a length answering small at the
// cap check then growing with the index walked without
// bound. The walk now runs under one structured guard with
// the sibling validator's examined budget and in-loop cap.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MAX_BROADCAST_LIST_DEVICES, validateBroadcastListDevices } from '../dist/esm/services/relay-extras.js'

const device = (index) => `628${100000 + index}@s.whatsapp.net`

const isStructuredRefusal = (error) => error instanceof KernelError && error.code === 'service/broadcast-list-invalid-devices'

test('HB-1004 add.307: a length that throws on the second read takes the structured refusal', () => {
	let reads = 0
	const lying = new Proxy([], {
		get(target, property) {
			if (property === 'length') {
				reads += 1
				if (reads > 1) {
					throw new Error('host boom')
				}

				return 1
			}

			return Reflect.get(target, property)
		}
	})
	assert.throws(() => validateBroadcastListDevices(lying), isStructuredRefusal)
})

test('HB-1004 add.307: a length growing with the index hits the in-loop cap', () => {
	let reads = 0
	const lying = new Proxy([], {
		get(target, property) {
			if (property === 'length') {
				reads += 1
				return reads
			}

			if (typeof property === 'string' && /^\d+$/.test(property)) {
				return device(Number(property))
			}

			return Reflect.get(target, property)
		}
	})
	assert.throws(() => validateBroadcastListDevices(lying), isStructuredRefusal)
})

test('HB-1004 add.307: a duplicate flood is bounded by the examined budget, not walked whole', () => {
	let reads = 0
	let indexReads = 0
	const flooding = new Proxy([], {
		get(target, property) {
			if (property === 'length') {
				reads += 1
				return reads
			}

			if (typeof property === 'string' && /^\d+$/.test(property)) {
				indexReads += 1
				return '628111@s.whatsapp.net'
			}

			return Reflect.get(target, property)
		}
	})
	assert.throws(() => validateBroadcastListDevices(flooding), isStructuredRefusal)
	assert.ok(indexReads <= MAX_BROADCAST_LIST_DEVICES * 64 + 16, `the walk stopped at the budget, examined ${indexReads}`)
})

test('HB-1004 add.307: honest lists validate and cap as before', () => {
	assert.deepEqual(validateBroadcastListDevices(['628111@s.whatsapp.net', '628222:3@s.whatsapp.net']), [
		'628111@s.whatsapp.net',
		'628222:3@s.whatsapp.net'
	])
	assert.throws(
		() => validateBroadcastListDevices(Array.from({ length: MAX_BROADCAST_LIST_DEVICES + 1 }, (_, index) => device(index))),
		isStructuredRefusal
	)
	assert.throws(() => validateBroadcastListDevices([]), isStructuredRefusal)
})
