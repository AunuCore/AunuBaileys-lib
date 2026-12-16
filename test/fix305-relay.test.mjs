// Fix batch 3.0.5 — catch-up regressions.
//
// HB-753 (BroadcastRelay legacy buttons/list parity): the relay's
// returned protoBytes must be the bytes the per-JID send actually
// emits for legacy buttons/list content — in the default preserved
// form (the catalog rule + the HB-740 parity options) AND in the
// explicitly requested converted form (legacyInteractive: false),
// which the relay now accepts as a caller option and mirrors in
// both its single shared build and every per-JID forward.
// HB-632 addendum 2 (downloadViewOnce quoted validation): a null
// or wrong-typed `quoted` argument rejects with the structured
// runtime/view-once-invalid-input error, never a raw TypeError;
// a valid quoted message still downloads.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing, MentionReconciler } from '../dist/esm/services/content.js'
import { BroadcastRelay, broadcastJidList } from '../dist/esm/services/relay-extras.js'
import { ViewOnceDownloader, downloadViewOnce } from '../dist/esm/services/view-once-download.js'

const hex = (bytes) => Buffer.from(bytes).toString('hex')
const BROADCAST_JIDS = ['111@broadcast', '222@broadcast']

const legacyButtons = {
	buttons: {
		contentText: 'pick one',
		footerText: 'foot',
		buttons: [
			{ buttonId: 'b1', displayText: 'One' },
			{ buttonId: 'b2', displayText: 'Two' }
		]
	}
}

const legacyList = {
	list: {
		title: 'choose',
		buttonText: 'Open',
		sections: [{ title: 'S1', rows: [{ title: 'R1', description: 'd1', rowId: 'r1' }] }]
	}
}

/** A sender that rebuilds exactly like MessagesService.sendOnce does (shims on, caller options honoured). */
const makeSendOnceLikeSender = () => {
	const reconciler = new MentionReconciler({ identity: new IdentityMap() })
	const sent = []
	return {
		sent,
		send: async (jid, content, options = {}) => {
			sent.push(
				buildOutgoing(content, {
					...(options.messageSecret !== undefined ? { messageSecret: options.messageSecret } : {}),
					legacyInteractive: options.legacyInteractive === true,
					mentionReconciler: reconciler,
					chatJid: jid,
					...(options.mentionFormat !== undefined ? { mentionFormat: options.mentionFormat } : {})
				})
			)
			return { ok: true }
		}
	}
}

const isCode = (code) => (error) => {
	assert.ok(error instanceof KernelError, `expected a KernelError, got ${error}`)
	assert.ok(!(error instanceof TypeError), 'the error must not be a raw TypeError')
	assert.equal(error.code, code)
	return true
}

// ---- HB-753: BroadcastRelay legacy buttons/list parity ----------------------------

test('HB-753: BroadcastRelay of legacy buttons returns bytes identical to what the per-JID send emits', async () => {
	const sender = makeSendOnceLikeSender()
	const result = await new BroadcastRelay(sender).relay(BROADCAST_JIDS, legacyButtons)
	assert.deepEqual(result.delivered, BROADCAST_JIDS)
	assert.equal(sender.sent.length, 2)
	for (const sentBuild of sender.sent) {
		assert.equal(hex(sentBuild.protoBytes), hex(result.protoBytes), 'each per-JID send delivered the returned build')
	}

	// The default form is the preserved legacy shape, not the native card.
	const preserved = buildOutgoing(legacyButtons, { messageSecret: result.messageSecret })
	const converted = buildOutgoing(legacyButtons, { messageSecret: result.messageSecret, legacyInteractive: false })
	assert.equal(hex(result.protoBytes), hex(preserved.protoBytes), 'the returned build is the legacy build')
	assert.notEqual(hex(result.protoBytes), hex(converted.protoBytes), 'the legacy and converted builds really do differ')
})

test('HB-753: BroadcastRelay of legacy list returns bytes identical to what the per-JID send emits', async () => {
	const sender = makeSendOnceLikeSender()
	const result = await new BroadcastRelay(sender).relay(BROADCAST_JIDS, legacyList)
	assert.deepEqual(result.delivered, BROADCAST_JIDS)
	assert.equal(sender.sent.length, 2)
	for (const sentBuild of sender.sent) {
		assert.equal(hex(sentBuild.protoBytes), hex(result.protoBytes), 'each per-JID send delivered the returned build')
	}

	const preserved = buildOutgoing(legacyList, { messageSecret: result.messageSecret })
	const converted = buildOutgoing(legacyList, { messageSecret: result.messageSecret, legacyInteractive: false })
	assert.equal(hex(result.protoBytes), hex(preserved.protoBytes), 'the returned build is the legacy build')
	assert.notEqual(hex(result.protoBytes), hex(converted.protoBytes), 'the legacy and converted builds really do differ')
})

test('HB-753: BroadcastRelay with legacyInteractive:false returns the converted bytes the per-JID send emits (buttons)', async () => {
	const sender = makeSendOnceLikeSender()
	const result = await new BroadcastRelay(sender).relay(BROADCAST_JIDS, legacyButtons, { legacyInteractive: false })
	assert.deepEqual(result.delivered, BROADCAST_JIDS)
	for (const sentBuild of sender.sent) {
		assert.equal(hex(sentBuild.protoBytes), hex(result.protoBytes), 'each per-JID send delivered the returned converted build')
	}

	const converted = buildOutgoing(legacyButtons, { messageSecret: result.messageSecret, legacyInteractive: false })
	const preserved = buildOutgoing(legacyButtons, { messageSecret: result.messageSecret })
	assert.equal(hex(result.protoBytes), hex(converted.protoBytes), 'the returned build is the native-card build')
	assert.notEqual(hex(result.protoBytes), hex(preserved.protoBytes), 'the returned build is not the legacy build nobody was sent')
})

test('HB-753: BroadcastRelay with legacyInteractive:false returns the converted bytes the per-JID send emits (list, via broadcastJidList)', async () => {
	const sender = makeSendOnceLikeSender()
	const result = await broadcastJidList(sender, BROADCAST_JIDS, legacyList, { legacyInteractive: false })
	assert.deepEqual(result.delivered, BROADCAST_JIDS)
	for (const sentBuild of sender.sent) {
		assert.equal(hex(sentBuild.protoBytes), hex(result.protoBytes), 'each per-JID send delivered the returned converted build')
	}

	const converted = buildOutgoing(legacyList, { messageSecret: result.messageSecret, legacyInteractive: false })
	assert.equal(hex(result.protoBytes), hex(converted.protoBytes), 'the returned build is the native-card build')
})

test('HB-753: BroadcastRelay rejects a wrong-typed legacyInteractive option structurally and sends nothing', async () => {
	const sender = makeSendOnceLikeSender()
	const relay = new BroadcastRelay(sender)
	await assert.rejects(() => relay.relay(BROADCAST_JIDS, legacyButtons, { legacyInteractive: 'yes' }), isCode('service/invalid-request'))
	await assert.rejects(() => relay.relay(BROADCAST_JIDS, legacyButtons, 'not-an-object'), isCode('service/invalid-request'))
	assert.equal(sender.sent.length, 0, 'no per-JID send may happen for invalid relay options')
})

// ---- HB-632 addendum 2: downloadViewOnce quoted validation -------------------------

const voMessage = (content, viewOnce) => ({
	chatId: '6281212@s.whatsapp.net',
	id: 'm1',
	content,
	...(viewOnce !== undefined ? { viewOnce } : {})
})

const plainMessage = () => voMessage({ text: 'a reply with no view-once media of its own' })

const viewOnceImage = () =>
	voMessage({ image: { mediaKey: new Uint8Array(32).fill(7), url: 'https://mmg.whatsapp.net/x' } }, 'v2')

test('HB-632 add.2: downloadViewOnce with quoted=null rejects structured, never a raw TypeError', async () => {
	let calls = 0
	const downloader = new ViewOnceDownloader(async () => {
		calls += 1
		return new Uint8Array([1, 2, 3])
	})
	await assert.rejects(() => downloader.downloadViewOnce(plainMessage(), null), isCode('runtime/view-once-invalid-input'))
	assert.equal(calls, 0, 'the download port must not be called for an invalid quoted message')
})

test('HB-632 add.2: downloadViewOnce with a wrong-typed quoted rejects structured for every wrong shape', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]))
	const wrongQuoteds = [42, 'a-quoted-id', true, [], {}, { content: null }, { content: 'junk' }, { content: 42 }]
	for (const quoted of wrongQuoteds) {
		await assert.rejects(() => downloader.downloadViewOnce(plainMessage(), quoted), isCode('runtime/view-once-invalid-input'))
	}
})

test('HB-632 add.2: the standalone downloadViewOnce helper validates quoted the same way', async () => {
	await assert.rejects(
		() => downloadViewOnce(async () => new Uint8Array([1]), plainMessage(), null),
		isCode('runtime/view-once-invalid-input')
	)
})

test('HB-632 add.2: a valid quoted view-once message still downloads through the reply (control)', async () => {
	let calls = 0
	const downloader = new ViewOnceDownloader(async () => {
		calls += 1
		return new Uint8Array([9, 8, 7])
	})
	const result = await downloader.downloadViewOnce(plainMessage(), viewOnceImage())
	assert.equal(result.type, 'image')
	assert.deepEqual([...result.data], [9, 8, 7])
	assert.equal(calls, 1)
})

test('HB-632 add.2: a direct view-once message with quoted omitted still downloads (control)', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]))
	const result = await downloader.downloadViewOnce(viewOnceImage())
	assert.equal(result.type, 'image')
	assert.deepEqual([...result.data], [1, 2, 3])
})
