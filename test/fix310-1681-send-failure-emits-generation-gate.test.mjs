// fix310-1681-send-failure-emits-generation-gate.test.mjs
// HB-698 addendum 58 (fix1681, batch 3.1.0 item 13): the
// 'messages.bundle-fetch-failed' and
// 'messages.tc-token-issuance-failed' emits gated on !disposed
// only. A dispose+restart landing during the await made
// disposed false again before the failure settled, so the dead
// generation's verdict — for the bundle fetch, the disposed
// verdict itself — announced into the restarted lifecycle. Both
// emits now also require the generation captured when the
// fetch/issuance started, and a dead generation's fetch verdict
// no longer stamps the failure TTL the new lifecycle reads.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const tick = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn) => {
	for (let i = 0; i < 200 && !fn(); i++) await tick(5)
}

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

const makeSvc = (signal, portOver = {}) => {
	const bus = new TypedBus()
	const seq = []
	bus.on('messages.bundle-fetch-failed', (p) => seq.push(`bundle-fetch-failed:${p.code}`))
	bus.on('messages.tc-token-issuance-failed', (p) => seq.push(`tc-token-issuance-failed:${p.code}`))
	const sent = []
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => {
			sent.push(n)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: () => () => {},
		creds: () => ({ me: { id: ME } }),
		...portOver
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

const bundleFetch = async (mode) => {
	let queryEntered = false
	let queries = 0
	let resolveQuery
	const gate = new Promise((r) => {
		resolveQuery = r
	})
	const signal = baseSignal({
		encryptForPeer: async () => {
			throw new SignalError('encrypt-failed', 'no session record for peer', {})
		}
	})
	const h = makeSvc(signal, {
		query: async () => {
			queries += 1
			queryEntered = true
			return gate
		}
	})
	try {
		const sendP = h.svc.send(PEER, { text: 'halo' })
		await waitFor(() => queryEntered)
		if (mode === 'dispose') {
			h.seq.push('DISPOSE')
			h.svc.dispose()
		}
		if (mode === 'restart') {
			h.seq.push('DISPOSE')
			h.svc.dispose()
			h.svc.start()
			h.seq.push('RESTART')
		}
		resolveQuery({ tag: 'iq', attrs: { type: 'result' }, content: [] })
		const out = await outcome(sendP)
		await tick(30)
		const seqAfterFirst = [...h.seq]
		let secondQueries = queries
		if (mode === 'restart') {
			// The restarted lifecycle's own send must re-issue
			// the fetch: the dead generation's verdict may not
			// stamp the TTL that suppresses it.
			await outcome(h.svc.send(PEER, { text: 'halo lagi' }))
			await tick(30)
			secondQueries = queries
		}
		return { out, seq: seqAfterFirst, queriesBeforeSecond: queries, secondQueries, queriesAfterFirst: seqAfterFirst.length >= 0 ? 1 : 0 }
	} finally {
		h.svc.dispose()
	}
}

const tcToken = async (mode) => {
	let rejectIssuance
	const gate = new Promise((_r, rej) => {
		rejectIssuance = rej
	})
	gate.catch(() => {})
	const h = makeSvc(baseSignal({}), { issueTcTokenIfNeeded: () => gate })
	try {
		const out = await outcome(h.svc.send(PEER, { text: 'halo' }))
		if (mode === 'dispose') {
			h.seq.push('DISPOSE')
			h.svc.dispose()
		}
		if (mode === 'restart') {
			h.seq.push('DISPOSE')
			h.svc.dispose()
			h.svc.start()
			h.seq.push('RESTART')
		}
		rejectIssuance(new Error('issuance boom'))
		await tick(30)
		return { out, seq: h.seq }
	} finally {
		h.svc.dispose()
	}
}

test('HB-698 addendum 58: bundle-fetch and tc-token failure emits are generation-gated', async () => {
	const liveFetch = await bundleFetch('live')
	assert.ok(
		liveFetch.seq.some((entry) => entry.startsWith('bundle-fetch-failed:')),
		'control: a live fetch failure still announces'
	)

	const disposeFetch = await bundleFetch('dispose')
	assert.ok(!disposeFetch.seq.some((entry) => entry.startsWith('bundle-fetch-failed:')), 'control: dispose without restart stays silent')

	const restartFetch = await bundleFetch('restart')
	assert.ok(
		!restartFetch.seq.some((entry) => entry.startsWith('bundle-fetch-failed:')),
		`treatment: no bundle-fetch-failed into the restarted lifecycle, seq=${restartFetch.seq.join('|')}`
	)
	assert.ok(restartFetch.secondQueries > 1, 'treatment: the restarted lifecycle re-issues the fetch instead of reading a dead-generation TTL stamp')

	const liveTc = await tcToken('live')
	assert.ok(liveTc.seq.some((entry) => entry.startsWith('tc-token-issuance-failed:')), 'control: a live issuance failure still announces')

	const restartTc = await tcToken('restart')
	assert.ok(
		!restartTc.seq.some((entry) => entry.startsWith('tc-token-issuance-failed:')),
		`treatment: no tc-token-issuance-failed into the restarted lifecycle, seq=${restartTc.seq.join('|')}`
	)
})
