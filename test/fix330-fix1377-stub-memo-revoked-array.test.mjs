// fix1377 (HB-1004 addendum 343): the stub memo probes added
// by fix1273 sat behind raw Array.isArray calls outside the
// stub walk's guard — Array.isArray on a revoked proxy throws,
// so an unreadable stub degraded the whole inspection to
// message-absent, complete media included. The memo probes
// now answer through the guarded shape probe: an unreadable
// stub declares no reason and the media verdict stands.

import assert from 'node:assert/strict'
import test from 'node:test'

import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'

const KEYED_IMAGE = {
	url: 'https://mmg.whatsapp.net/mms/image/s',
	mimetype: 'image/jpeg',
	mediaKey: new Uint8Array(32).fill(9),
	fileSha256: new Uint8Array(32).fill(5),
	fileEncSha256: new Uint8Array(32).fill(6)
}

const revokedArray = () => {
	const revocable = Proxy.revocable([], {})
	revocable.revoke()
	return revocable.proxy
}

test('fix1377: a revoked stub array does not degrade complete media to message-absent', () => {
	const result = inspectMediaDownload({
		messageStubParameters: revokedArray(),
		content: { image: KEYED_IMAGE }
	})
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'image')
})

test('fix1377: a revoked stub array alone declares no stub reason', () => {
	const result = inspectMediaDownload({ messageStubParameters: revokedArray() })
	assert.notEqual(result.reason, 'message-absent')
	assert.equal(result.status, 'unavailable')
})

test('fix1377 control: a plain stub still declares its reason, and plain media stays ready', () => {
	const stubbed = inspectMediaDownload({ messageStubParameters: ['view once unavailable'] })
	assert.equal(stubbed.status, 'unavailable')
	assert.equal(stubbed.reason, 'view-once-unavailable')

	const ready = inspectMediaDownload({
		messageStubParameters: ['unrelated'],
		content: { image: KEYED_IMAGE }
	})
	assert.equal(ready.status, 'ready')
})
