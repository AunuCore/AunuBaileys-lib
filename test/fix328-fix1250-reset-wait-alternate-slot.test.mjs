// fix1250 (HB-885 add. 10): the reset wait matched bare account names
// only, so a reset tracked under the alternate-form (LID) slot never
// held the canonical encrypt — the candidate walk encrypted under
// the slot being reset.
import assert from 'node:assert/strict'
import test from 'node:test'
import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const PN = '628222@s.whatsapp.net'
const LID = '123456789012345@lid'
const ME = '628111@s.whatsapp.net'
const PN_SLOT = '628222.0'
const LID_SLOT = '123456789012345.0'
const BASE_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='

const uintBE = (n) => new Uint8Array([(n >> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255])
const stripDevice = (jid) => {
	const at = jid.lastIndexOf('@')
	if (at <= 0) return jid
	return `${jid.slice(0, at).split(':')[0]}@${jid.slice(at + 1)}`
}

// Slot spellings differ across builds (the LID class prefix
// 'lid-' landed mid-batch): the rig keys sessions by the
// prefix-stripped slot so the scenario names one session
// under either spelling.
const slotKey = (slot) => (slot.startsWith('lid-') ? slot.slice(4) : slot)

const makeRig = (initialSlots, hangSlot) => {
	const sessions = new Map(initialSlots.map((s) => [slotKey(s), { registrationId: 111 }]))
	const resetStarted = []
	let releaseHang
	const hangPromise = new Promise((r) => { releaseHang = r })
	const signal = {
		encryptForPeer: async (slot) => {
			if (sessions.has(slotKey(slot))) return { kind: 'msg', body: new Uint8Array([1]) }
			throw new SignalError('no-session', 'no session')
		},
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async (slot) => { sessions.set(slotKey(slot), { registrationId: 222 }) },
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async (slot) => {
			resetStarted.push(slot)
			if (slotKey(slot) === slotKey(hangSlot)) await hangPromise
			sessions.delete(slotKey(slot))
		},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 42,
		peerSessionInfo: async (slot) => {
			const s = sessions.get(slotKey(slot))
			return s === undefined ? undefined : { registrationId: s.registrationId, baseKey: BASE_KEY }
		}
	}
	const bus = new TypedBus()
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity: {
			pnFor: (jid) => (stripDevice(jid) === LID || stripDevice(jid) === PN ? PN : undefined),
			lidFor: (jid) => (stripDevice(jid) === LID || stripDevice(jid) === PN ? LID : undefined),
			linkAltClaim: () => false
		},
		sendNode: (n) => { sent.push(n) },
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 2000 })
	svc.start()
	const inject = async (stanza) => {
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) await h(stanza)
	}
	const framesOf = (id) => sent.filter((n) => n.tag === 'message' && n.attrs?.id === id).length
	return { svc, sent, inject, framesOf, sessions, resetStarted, releaseHang: () => releaseHang() }
}

const retryReceipt = () => ({
	tag: 'receipt',
	attrs: { from: LID, id: 'M1', type: 'retry' },
	content: [{ tag: 'registration', content: uintBE(222) }]
})

const waitFor = async (cond, timeoutMs = 3000) => {
	const start = Date.now()
	while (!cond()) {
		if (Date.now() - start > timeoutMs) return false
		await sleep(10)
	}
	return true
}

const runCase = async (initialSlots, hangSlot) => {
	const keepalive = setInterval(() => {}, 1000)
	const h = makeRig(initialSlots, hangSlot)
	try {
		await h.svc.send(PN, { text: 'satu' }, { messageId: 'M1' })
		const injectP = h.inject(retryReceipt())
		const started = await waitFor(() => h.resetStarted.some((s) => slotKey(s) === slotKey(hangSlot)))
		let sendSettled = false
		const sendP = h.svc.send(PN, { text: 'dua' }, { messageId: 'M2' }).then(
			() => { sendSettled = true; return 'resolved' },
			(e) => { sendSettled = true; return `rejected:${e?.code ?? e}` }
		)
		await sleep(300)
		const framesDuringReset = h.framesOf('M2')
		const settledDuringReset = sendSettled
		h.releaseHang()
		const sendVerdict = await sendP
		await injectP
		return { started, framesDuringReset, settledDuringReset, sendVerdict }
	} finally {
		h.svc.dispose()
		clearInterval(keepalive)
	}
}

test('fix1250 a reset on the alternate-form slot holds the canonical send', async () => {
	const r = await runCase([LID_SLOT], LID_SLOT)
	assert.equal(r.started, true)
	assert.equal(r.framesDuringReset, 0)
	assert.equal(r.settledDuringReset, false)
	assert.equal(r.sendVerdict, 'rejected:messages/no-session')
})

test('fix1250 control: a reset on the canonical slot holds the send as before', async () => {
	const r = await runCase([PN_SLOT], PN_SLOT)
	assert.equal(r.started, true)
	assert.equal(r.framesDuringReset, 0)
	assert.equal(r.settledDuringReset, false)
	assert.equal(r.sendVerdict, 'rejected:messages/no-session')
})
