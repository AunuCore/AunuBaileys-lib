// fix321-media-inspect-envelope-mark.test.mjs — batch 3.0.21
// item 26 (HB-687 addendum 1): the inspector recognised only
// true/1 as a view-once mark, so a message carrying this tree's
// own parsed envelope version ('v2') inspected ready with
// viewOnce:false while the downloader treated it as view-once —
// a host policy keyed on the inspector flag was misled. The
// inspector now recognises the same envelope version set
// ('v1' | 'v2' | 'v2ext') as the downloader. The media-level
// viewOnce:1 divergence (O-1825-A) is untouched.

import assert from 'node:assert/strict'
import test from 'node:test'

import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'

const KEY = new Uint8Array(32).fill(7)
const parsed = (viewOnce) => ({
	id: 'm1',
	chatId: '628111@s.whatsapp.net',
	viewOnce,
	content: { image: { mediaKey: KEY, url: 'https://mmg.whatsapp.net/x', fileSha256: new Uint8Array(32).fill(5) } }
})

test('item 26: envelope version strings mark the inspection view-once', () => {
	for (const version of ['v1', 'v2', 'v2ext']) {
		const result = inspectMediaDownload(parsed(version))
		assert.equal(result.status, 'ready')
		assert.equal(result.viewOnce, true, `envelope version ${version} must mark view-once`)
	}
})

test('item 26 controls: non-version values stay unmarked, true/1 and wrappers still mark', () => {
	assert.equal(inspectMediaDownload(parsed('v9')).viewOnce, false)
	assert.equal(inspectMediaDownload(parsed('')).viewOnce, false)
	assert.equal(inspectMediaDownload(parsed(0)).viewOnce, false)
	assert.equal(inspectMediaDownload(parsed(true)).viewOnce, true)
	assert.equal(inspectMediaDownload(parsed(1)).viewOnce, true)
	const wrapped = inspectMediaDownload({
		viewOnceMessage: { message: { imageMessage: { mediaKey: KEY, url: 'https://mmg.whatsapp.net/x', fileSha256: new Uint8Array(32).fill(5) } } }
	})
	assert.equal(wrapped.viewOnce, true)
	const mediaNumeric = inspectMediaDownload({ imageMessage: { mediaKey: KEY, url: 'https://mmg.whatsapp.net/x', viewOnce: 1, fileSha256: new Uint8Array(32).fill(5) } })
	assert.equal(mediaNumeric.viewOnce, true, 'the media-level numeric mark keeps its recorded inspector reading')
})
