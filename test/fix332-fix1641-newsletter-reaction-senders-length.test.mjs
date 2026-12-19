// fix332-fix1641-newsletter-reaction-senders-length —
// HB-982 addendum 195 (batch 3.0.32 item 73): the
// reaction-senders examined bound was judged from the
// claimed `length` — a 20000-entry list claiming 3
// passed the bound and surfaced as 3 senders with no
// signal. The bound now comes from the examined count
// of an index walk that probes past the claimed length.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { parseNewsletterReactionSenders } from '../dist/esm/services/newsletter.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('control: a small list returns its senders, a huge honest list refuses the bound', () => {
	const senders = parseNewsletterReactionSenders(['111@s.whatsapp.net', '222@s.whatsapp.net'])
	assert.deepEqual(senders, ['111@s.whatsapp.net', '222@s.whatsapp.net'])
	assert.throws(
		() => parseNewsletterReactionSenders(Array.from({ length: 20000 }, (_, i) => `${100000 + i}@s.whatsapp.net`)),
		hasCode('service/invalid-response')
	)
})

test('a huge list claiming length 3 refuses like the honest huge list', () => {
	const shadowed = new Proxy(Array.from({ length: 20000 }, (_, i) => `${100000 + i}@s.whatsapp.net`), {
		get(target, prop, receiver) {
			if (prop === 'length') return 3
			return Reflect.get(target, prop, receiver)
		}
	})
	assert.throws(() => parseNewsletterReactionSenders(shadowed), hasCode('service/invalid-response'))
})
