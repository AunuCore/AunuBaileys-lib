// fix328-fix1171 — batch 3.0.28 item 5 (HB-609 addendum 118):
// newsletter metadata resolved invite/verification/picture
// by candidate PRESENCE and only then validated, so an
// unbound thread value shadowed the valid flat value
// behind it (and the thread picture record won wholesale).
// Each field now resolves to the first candidate that
// binds, thread first. Trials fail without the fix;
// controls pin flat-only, thread-wins and garbage-only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseNewsletterMetadata } from '../dist/esm/services/newsletter.js'

test('fix1171: unbound thread values fall back to the valid flat values', () => {
	const metadata = parseNewsletterMetadata({
		id: '123@newsletter',
		thread_metadata: {
			invite: 'not a code!',
			verification: 'bad verif!',
			picture: { direct_path: '/v/../../etc/passwd', id: 'bad id!' }
		},
		invite: 'AbC123xYz',
		verification: 'verified',
		picture: { direct_path: '/mms/image/abc', id: 'pic123' }
	})
	assert.equal(metadata.invite, 'AbC123xYz')
	assert.equal(metadata.verification, 'verified')
	assert.equal(metadata.pictureDirectPath, '/mms/image/abc')
	assert.equal(metadata.pictureId, 'pic123')
})

test('fix1171: picture fields resolve per candidate, not per record', () => {
	const metadata = parseNewsletterMetadata({
		id: '123@newsletter',
		thread_metadata: { picture: { direct_path: '/mms/image/thread', id: 'bad id!' } },
		picture: { direct_path: '/mms/image/abc', id: 'pic123' }
	})
	assert.equal(metadata.pictureDirectPath, '/mms/image/thread')
	assert.equal(metadata.pictureId, 'pic123')
})

test('fix1171 controls: flat-only, thread-wins and garbage-only stand', () => {
	const flat = parseNewsletterMetadata({
		id: '123@newsletter',
		invite: 'AbC123xYz',
		verification: 'verified',
		picture: { direct_path: '/mms/image/abc', id: 'pic123' }
	})
	assert.equal(flat.invite, 'AbC123xYz')
	assert.equal(flat.verification, 'verified')
	assert.equal(flat.pictureDirectPath, '/mms/image/abc')
	assert.equal(flat.pictureId, 'pic123')
	const threadWins = parseNewsletterMetadata({
		id: '123@newsletter',
		thread_metadata: { invite: 'ThreadCode1', verification: 'threadok', picture: { direct_path: '/mms/image/thread', id: 'threadpic' } },
		invite: 'AbC123xYz',
		verification: 'verified',
		picture: { direct_path: '/mms/image/abc', id: 'pic123' }
	})
	assert.equal(threadWins.invite, 'ThreadCode1')
	assert.equal(threadWins.verification, 'threadok')
	assert.equal(threadWins.pictureDirectPath, '/mms/image/thread')
	assert.equal(threadWins.pictureId, 'threadpic')
	const garbageOnly = parseNewsletterMetadata({
		id: '123@newsletter',
		thread_metadata: { invite: 'not a code!', verification: 'bad verif!', picture: { direct_path: '/v/../../etc/passwd', id: 'bad id!' } }
	})
	assert.equal(garbageOnly.invite, undefined)
	assert.equal(garbageOnly.verification, undefined)
	assert.equal(garbageOnly.pictureDirectPath, undefined)
	assert.equal(garbageOnly.pictureId, undefined)
})
