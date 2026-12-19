// fix332-fix1633-newsletter-batch-error-code-guard —
// HB-1004 addendum 383 (batch 3.0.32 item 65): the
// newsletter batch outcome sites read error.code bare
// after isKernelErrorValue — a throwing code getter made
// the catch itself throw raw, rejecting the batch and
// discarding every collected outcome. Both sites now
// read the code through kernelCodeOf.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'

const port = {
	query: async () => {
		throw new KernelError('iq/error', 'server refused', {})
	}
}
const jids = ['111@newsletter', '222@newsletter']

test('control: plain sleep failure records per-channel outcomes and resolves', async () => {
	const svc = new NewsletterService(port)
	const outcomes = await svc.newsletterBatchAction('follow', jids, {
		delayMs: 1,
		sleep: async () => {
			throw new Error('plain sleep failure')
		}
	})
	assert.equal(outcomes.length, 2)
	assert.equal(outcomes[1].ok, false)
	assert.equal(outcomes[1].errorCode, 'service/batch-sleep-failed')
	svc.dispose()
})

test('sleep throwing a KernelError proxy with a throwing code getter keeps the outcomes', async () => {
	const svc = new NewsletterService(port)
	const codeProxy = new Proxy(new KernelError('service/batch-sleep-failed', 'sleep died', {}), {
		get(target, prop, receiver) {
			if (prop === 'code') throw new TypeError('code boom')
			return Reflect.get(target, prop, receiver)
		}
	})
	const outcomes = await svc.newsletterBatchAction('follow', jids, {
		delayMs: 1,
		sleep: async () => {
			throw codeProxy
		}
	})
	assert.equal(outcomes.length, 2)
	assert.equal(outcomes[1].ok, false)
	assert.equal(outcomes[1].errorCode, 'unknown')
	svc.dispose()
})
