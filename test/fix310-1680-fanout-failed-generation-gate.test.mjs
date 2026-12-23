// fix310-1680-fanout-failed-generation-gate.test.mjs
// HB-698 addendum 57 (fix1680, batch 3.1.0 item 12): the three
// per-device fan-out catches (status, 1:1 companion, own-device
// copy) emitted 'messages.fanout-failed' with no disposed or
// generation gate. A provider encrypt that reentrantly disposes
// (and restarts) the service and then throws its own verdict
// announced the dead generation's failure from the dead service
// or into the restarted lifecycle. The emits now take the
// distribution arm's gate (HB-698 addendum 18).

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const PEER2 = '628333@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const tick = (ms) => new Promise((r) => setTimeout(r, ms))

const baseSignal = (over) => ({
	encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
	encryptForGroup: async () => new Uint8Array([1]),
	createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
	processPeerBundle: async () => {},
	decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
	decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
	processGroupDistribution: async () => {},
	resetPeer: async () => {},
	ownPreKeyBundle: async () => ({}),
	identityKeyPair: async () => ({}),
	registrationId: async () => 1,
	peerSessionInfo: async () => undefined,
	...over
})

const makeSvc = (signal) => {
	const bus = new TypedBus()
	const seq = []
	bus.on('messages.fanout-failed', (p) => seq.push(`fanout-failed:${p.device}:${p.code}`))
	bus.on('messages.distribution-failed', (p) => seq.push(`distribution-failed:${p.member}:${p.code}`))
	const sent = []
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => {
			sent.push(n)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: () => () => {},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 100 })
	svc.start()
	return { svc, seq, sent }
}

const outcome = async (p) => {
	try {
		await p
		return 'resolved'
	} catch (e) {
		return `rejected:${e?.code ?? e}`
	}
}

const reentrant = (svcRef, seqRef, mode) => {
	if (mode === 'reentrant-dispose') {
		seqRef.push('DISPOSE')
		svcRef.dispose()
	}
	if (mode === 'reentrant-restart') {
		seqRef.push('DISPOSE')
		svcRef.dispose()
		svcRef.start()
		seqRef.push('RESTART')
	}
}

const companion = async (mode) => {
	let calls = 0
	let svcRef
	let seqRef
	const signal = baseSignal({
		encryptForPeer: async () => {
			calls += 1
			if (calls === 1) return { kind: 'msg', body: new Uint8Array([1]) }
			reentrant(svcRef, seqRef, mode)
			throw new SignalError('encrypt-failed', 'encrypt boom', {})
		}
	})
	const h = makeSvc(signal)
	svcRef = h.svc
	seqRef = h.seq
	try {
		const out = await outcome(h.svc.send(PEER, { text: 'halo' }, { peerDevices: [PEER, '628222:5@s.whatsapp.net'] }))
		await tick(30)
		return { out, seq: h.seq }
	} finally {
		h.svc.dispose()
	}
}

const ownDevice = async (mode) => {
	let svcRef
	let seqRef
	const signal = baseSignal({
		encryptForPeer: async (slot) => {
			if (String(slot).includes('628111')) {
				reentrant(svcRef, seqRef, mode)
				throw new SignalError('encrypt-failed', 'encrypt boom', {})
			}
			return { kind: 'msg', body: new Uint8Array([1]) }
		}
	})
	const h = makeSvc(signal)
	svcRef = h.svc
	seqRef = h.seq
	try {
		const out = await outcome(h.svc.send(PEER, { text: 'halo' }, { ownDevices: ['628111:5@s.whatsapp.net'] }))
		await tick(30)
		return { out, seq: h.seq }
	} finally {
		h.svc.dispose()
	}
}

const status = async (mode) => {
	let svcRef
	let seqRef
	const signal = baseSignal({
		encryptForPeer: async (slot) => {
			if (String(slot).includes('628333')) {
				reentrant(svcRef, seqRef, mode)
				throw new SignalError('encrypt-failed', 'encrypt boom', {})
			}
			return { kind: 'msg', body: new Uint8Array([1]) }
		}
	})
	const h = makeSvc(signal)
	svcRef = h.svc
	seqRef = h.seq
	try {
		const out = await outcome(h.svc.send('status@broadcast', { text: 'status' }, { statusAudience: [PEER, PEER2] }))
		await tick(30)
		return { out, seq: h.seq }
	} finally {
		h.svc.dispose()
	}
}

const noFanoutAfterDispose = (seq) => {
	const at = seq.indexOf('DISPOSE')
	assert.ok(at >= 0, 'staging: the reentrant dispose landed')
	assert.ok(
		!seq.slice(at).some((entry) => entry.startsWith('fanout-failed:')),
		`no fanout-failed emit after disposal, seq=${seq.join('|')}`
	)
}

test('HB-698 addendum 57: fanout-failed emits are generation-gated at all three fan-out sites', async () => {
	const live = await companion('live')
	assert.ok(live.seq.some((entry) => entry.startsWith('fanout-failed:')), 'control: a live companion failure still announces')

	noFanoutAfterDispose((await companion('reentrant-dispose')).seq)
	noFanoutAfterDispose((await companion('reentrant-restart')).seq)
	noFanoutAfterDispose((await ownDevice('reentrant-dispose')).seq)
	noFanoutAfterDispose((await ownDevice('reentrant-restart')).seq)
	noFanoutAfterDispose((await status('reentrant-dispose')).seq)
	noFanoutAfterDispose((await status('reentrant-restart')).seq)
})
