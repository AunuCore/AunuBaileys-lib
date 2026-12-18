// fix316-b3-newsletter.test.mjs — 3.0.16 regression tests
// (heartbeat run-2571 + run-2573):
// - HB-1018 add. 9: whitespace-only jid/name/messageId across the
//   newsletter surface, star messageId, vote serverId/id/option
//   and the status ack identity passed length-only guards and
//   departed verbatim (a follow for channel ' ' resolved and
//   emitted success). Identifiers now refuse whitespace anywhere;
//   display text refuses only trim-empty.
// - HB-907 add. 1: a pairing window starting far in the future was
//   accepted by both bundled stores and poisoned the HB-732
//   monotonic guard — every real save and the clamped snapshot a
//   restarted machine persists were dropped as stale, re-latching
//   `failed` on every restart. Far-future saves are refused, a
//   stored far-future start counts as corrupt/absent for the
//   guard, and attempts must be a safe integer.
// Fully offline: fake ports/backends only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { MemoryCredsStore } from '../dist/esm/kernel/session/creds.js'
import { PAIRING_ATTEMPT_WINDOW_MS, PairingMachine } from '../dist/esm/kernel/session/pairing.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { NewsletterService, normalizeForwardedNewsletterInfo } from '../dist/esm/services/newsletter.js'
import { parseNewsletterStatusAck } from '../dist/esm/services/newsletter-status.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const hasCode = (code) => (err) => err && err.code === code
const CHANNEL = '999@newsletter'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const makePort = () => {
	const port = {
		queries: [],
		sent: [],
		lastVars: undefined,
		me: { id: '628111@s.whatsapp.net' },
		sendNode(sent) {
			port.sent.push(sent)
		},
		async query(sent) {
			port.queries.push(sent)
			if (sent.tag === 'message') {
				return node('iq', { type: 'result' })
			}

			const body = JSON.parse(Buffer.from(sent.content[0].content).toString('utf-8'))
			port.lastVars = body.variables
			const data = {
				xwa2_newsletter: {
					id: CHANNEL,
					thread_metadata: { name: { text: 'Ch' }, description: { text: 'd' }, subscribers_count: '1', creation_time: '1700000000' },
					viewer_metadata: { mute: 'OFF' }
				},
				xwa2_newsletter_create: { id: CHANNEL, thread_metadata: { name: { text: 'Ch' } } },
				xwa2_newsletter_join_v2: { id: CHANNEL },
				xwa2_newsletter_update: {}
			}
			return node('iq', { type: 'result' }, [node('result', {}, JSON.stringify({ data }))])
		},
		onNode() {
			return () => {}
		}
	}
	return port
}

const makeNewsletter = () => {
	const bus = new TypedBus()
	const events = []
	for (const event of ['newsletter-participants.update', 'newsletter-settings.update', 'newsletter.reaction', 'newsletter.status']) {
		bus.on(event, (payload) => events.push(`${event}:${JSON.stringify(payload)}`))
	}

	const port = makePort()
	return { port, events, newsletter: new NewsletterService(port, bus) }
}

// ---- HB-1018 add. 9: newsletter jid guards -------------------------------------

test('HB-1018 add. 9: whitespace jid is refused by every single-channel operation before any query', async () => {
	const { port, events, newsletter } = makeNewsletter()
	const operations = [
		['getNewsletterMetadata', (jid) => newsletter.getNewsletterMetadata(jid)],
		['deleteNewsletter', (jid) => newsletter.deleteNewsletter(jid)],
		['followNewsletter', (jid) => newsletter.followNewsletter(jid)],
		['unfollowNewsletter', (jid) => newsletter.unfollowNewsletter(jid)],
		['muteNewsletter', (jid) => newsletter.muteNewsletter(jid)],
		['unmuteNewsletter', (jid) => newsletter.unmuteNewsletter(jid)],
		['getSubscribers', (jid) => newsletter.getSubscribers(jid)],
		['updateNewsletterName', (jid) => newsletter.updateNewsletterName(jid, 'New Name')],
		['fetchInsights', (jid) => newsletter.fetchInsights(jid, ['views'])]
	]
	for (const [name, run] of operations) {
		for (const badJid of [' ', ' \n\t', '999 @newsletter']) {
			const queriesBefore = port.queries.length
			const eventsBefore = events.length
			await assert.rejects(run(badJid), hasCode('service/invalid-request'), `${name} ${JSON.stringify(badJid)}`)
			assert.equal(port.queries.length, queriesBefore, `${name} sent no query`)
			assert.equal(events.length, eventsBefore, `${name} emitted no success event`)
		}
	}

	// Controls: the normal channel still works end to end.
	await newsletter.followNewsletter(CHANNEL)
	assert.deepEqual(port.lastVars, { newsletter_id: CHANNEL })
	const metadata = await newsletter.getNewsletterMetadata(CHANNEL)
	assert.equal(metadata.id, CHANNEL)
	// HB-888 addendum 4 (fix1194): the count rides the
	// metadata binding now (subscribers_count '1' above).
	assert.deepEqual(await newsletter.getSubscribers(CHANNEL), { subscribers: 1 })
	await newsletter.updateNewsletterName(CHANNEL, 'New Name')
})

test('HB-1018 add. 9: whitespace name/metric/country/userId refused, internal spaces stay legal', async () => {
	const { port, newsletter } = makeNewsletter()
	for (const badName of [' ', ' \n\t']) {
		const queriesBefore = port.queries.length
		await assert.rejects(newsletter.createNewsletter(badName), hasCode('service/invalid-request'))
		await assert.rejects(newsletter.updateNewsletterName(CHANNEL, badName), hasCode('service/invalid-request'))
		assert.equal(port.queries.length, queriesBefore, 'no query departed for a blank name')
	}

	const created = await newsletter.createNewsletter('My Channel')
	assert.equal(created.id, CHANNEL)
	assert.equal(port.lastVars.input.name, 'My Channel')

	await assert.rejects(newsletter.fetchInsights(CHANNEL, [' ']), hasCode('service/invalid-request'))
	await assert.rejects(newsletter.fetchPendingInvites(' ', 'ID'), hasCode('service/invalid-request'))
	await assert.rejects(newsletter.fetchPendingInvites('6281281@s.whatsapp.net', ' '), hasCode('service/invalid-request'))
	await assert.rejects(newsletter.fetchPendingInvites('6281 @s.whatsapp.net', 'ID'), hasCode('service/invalid-request'))

	// Display-text controls: internal spaces depart verbatim (the
	// generic fake payload may not parse, departure is the evidence).
	const queriesBefore = port.queries.length
	await newsletter.fetchInsights(CHANNEL, ['daily views']).catch(() => {})
	assert.equal(port.queries.length, queriesBefore + 1)
	assert.deepEqual(port.lastVars.metric_ids, ['daily views'])
	await newsletter.fetchPendingInvites('6281281@s.whatsapp.net', 'United States').catch(() => {})
	assert.equal(port.lastVars.country, 'United States')
})

test('HB-1018 add. 9: reactToMessage refuses whitespace jid/messageId before sending', async () => {
	const { port, events, newsletter } = makeNewsletter()
	for (const [jid, messageId] of [
		[' ', 'MSG1'],
		[CHANNEL, ' '],
		[CHANNEL, 'MSG 1']
	]) {
		const queriesBefore = port.queries.length
		const eventsBefore = events.length
		await assert.rejects(newsletter.reactToMessage(jid, messageId, '👍'), hasCode('service/invalid-request'))
		assert.equal(port.queries.length, queriesBefore)
		assert.equal(events.length, eventsBefore)
	}

	await newsletter.reactToMessage(CHANNEL, 'MSG1', '👍')
	assert.equal(port.queries.at(-1).attrs.server_id, 'MSG1')
})

test('HB-1018 add. 9: forwarded attribution refuses blank name/contentType/accessibilityText', () => {
	assert.throws(
		() => normalizeForwardedNewsletterInfo({ newsletterJid: CHANNEL, newsletterName: ' ' }),
		hasCode('service/invalid-request')
	)
	assert.throws(
		() => normalizeForwardedNewsletterInfo({ newsletterJid: CHANNEL, newsletterName: 'Ch', contentType: '' }),
		hasCode('service/invalid-request')
	)
	assert.throws(
		() => normalizeForwardedNewsletterInfo({ newsletterJid: CHANNEL, newsletterName: 'Ch', accessibilityText: ' ' }),
		hasCode('service/invalid-request')
	)

	const normalized = normalizeForwardedNewsletterInfo({
		newsletterJid: CHANNEL,
		newsletterName: 'My Channel',
		contentType: 'image/jpeg',
		accessibilityText: 'a photo'
	})
	assert.equal(normalized.newsletterName, 'My Channel')
	assert.equal(normalized.contentType, 'image/jpeg')
	assert.equal(normalized.accessibilityText, 'a photo')
})

test('HB-1018 add. 9: star messageId with whitespace never reaches the patcher', async () => {
	const patches = []
	const chats = new ChatsService(makePort(), undefined, {
		async applyPatch(spec) {
			patches.push(spec)
		}
	})
	for (const badId of [' ', 'MSG 1']) {
		await assert.rejects(
			chats.chatModify('6281281@s.whatsapp.net', { star: { messageId: badId, starred: true } }),
			hasCode('service/invalid-request')
		)
	}

	assert.equal(patches.length, 0)
	await chats.chatModify('6281281@s.whatsapp.net', { star: { messageId: 'MSG1', starred: true } })
	assert.equal(patches.length, 1)
	assert.ok(patches[0].index.includes('MSG1'))
})

test('HB-1018 add. 9: vote serverId/id/option whitespace refused before the port', async () => {
	let portCalls = 0
	const voter = new NewsletterVotePoll(
		async () => {
			portCalls++
			return { acknowledged: true }
		},
		{ now: () => 1700000000000 }
	)
	await assert.rejects(voter.vote(CHANNEL, { serverId: ' ', options: ['Yes'] }), hasCode('runtime/newsletter-vote-invalid-input'))
	await assert.rejects(voter.vote(CHANNEL, { id: 'M 1', options: ['Yes'] }), hasCode('runtime/newsletter-vote-invalid-input'))
	await assert.rejects(voter.vote(CHANNEL, { id: 'M1', options: [' '] }), hasCode('runtime/newsletter-vote-invalid-input'))
	assert.equal(portCalls, 0)

	const receipt = await voter.vote(CHANNEL, { serverId: 'S1', options: ['Yes please'] })
	assert.equal(portCalls, 1)
	assert.deepEqual(receipt.options, ['Yes please'])
})

test('HB-1018 add. 9: status ack whitespace id/server_id counts as absent', () => {
	assert.throws(() => parseNewsletterStatusAck(node('iq', { id: ' ' })), hasCode('newsletter-status/invalid-ack'))
	assert.throws(() => parseNewsletterStatusAck(node('iq', { server_id: ' \n' })), hasCode('newsletter-status/invalid-ack'))
	assert.deepEqual(parseNewsletterStatusAck(node('iq', { id: ' ', server_id: 'S1' })), { serverId: 'S1' })
	assert.deepEqual(parseNewsletterStatusAck(node('iq', { id: 'A1', server_id: 'S1' })), { id: 'A1', serverId: 'S1' })
})

// ---- HB-907 add. 1: far-future pairing window -----------------------------------

const FUTURE = () => Date.now() + 10 * 365 * 24 * 3600 * 1000

test('HB-907 add. 1: adapter refuses a far-future save and a real save lands after it', async () => {
	const state = makeAuthStateFromStore(new MemoryAuthKeyValueStore(), {})
	await assert.rejects(
		state.credsStore.savePairingWindow({ attempts: 5, windowStartedAt: FUTURE() }),
		hasCode('auth-state/invalid-pairing-window')
	)
	assert.equal(await state.credsStore.loadPairingWindow(), undefined)

	const now = Date.now()
	await state.credsStore.savePairingWindow({ attempts: 1, windowStartedAt: now })
	assert.deepEqual(await state.credsStore.loadPairingWindow(), { attempts: 1, windowStartedAt: now })

	// A start inside the skew tolerance is still accepted.
	await state.credsStore.savePairingWindow({ attempts: 2, windowStartedAt: now + 60_000 })
	assert.deepEqual(await state.credsStore.loadPairingWindow(), { attempts: 2, windowStartedAt: now + 60_000 })
	state.dispose()
})

test('HB-907 add. 1: memory store refuses a far-future save and a real save lands after it', async () => {
	const store = new MemoryCredsStore()
	await assert.rejects(store.savePairingWindow({ attempts: 5, windowStartedAt: FUTURE() }), hasCode('session/bad-pairing-window'))
	assert.equal(await store.loadPairingWindow(), undefined)

	const now = Date.now()
	await store.savePairingWindow({ attempts: 1, windowStartedAt: now })
	assert.deepEqual(await store.loadPairingWindow(), { attempts: 1, windowStartedAt: now })
})

test('HB-907 add. 1: a stored far-future window no longer vetoes the clamped snapshot (adapter)', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const future = FUTURE()
	// A pre-fix / hand-written record already sitting in the backend.
	await backend.set('default:pairing-window', JSON.stringify({ attempts: 5, windowStartedAt: future }))
	const state = makeAuthStateFromStore(backend, {})
	// Batch 3.0.26 amendment (item 129, HB-907 add. 3): the
	// load domain now mirrors the save domain — a stored
	// far-future window is a corrupt record at load, not a
	// spent budget handed to the machine to clamp silently
	// on every restart. The add. 1 substance stands at the
	// save boundary: the corrupt stored start still counts
	// as absent for the monotonic guard, so the clamped
	// snapshot lands instead of dropping as stale.
	await assert.rejects(state.credsStore.loadPairingWindow(), hasCode('auth-state/corrupt-record'))

	// Restart: the machine clamps the future start to now in memory
	// and persists that snapshot — it must land, not drop as stale.
	let clock = Date.now()
	const machine = new PairingMachine({ now: () => clock })
	machine.restoreAttemptWindow({ attempts: 5, windowStartedAt: future })
	assert.equal(machine.state, 'failed')
	const clamped = machine.snapshotAttemptWindow()
	assert.equal(clamped.attempts, 5)
	assert.ok(clamped.windowStartedAt <= clock)
	await state.credsStore.savePairingWindow(clamped)
	assert.deepEqual(await state.credsStore.loadPairingWindow(), clamped)

	// Next restart, two windows later: the budget has decayed and
	// nothing re-latches.
	clock += 2 * PAIRING_ATTEMPT_WINDOW_MS + 1000
	const restarted = new PairingMachine({ now: () => clock })
	restarted.restoreAttemptWindow(await state.credsStore.loadPairingWindow())
	assert.equal(restarted.attempts, 0)
	assert.notEqual(restarted.state, 'failed')
	state.dispose()
})

test('HB-907 add. 1: a stored far-future window no longer vetoes a real save (memory store)', async () => {
	const store = new MemoryCredsStore()
	// Simulate a pre-fix record: the save boundary refuses this
	// shape now, so seed the stored slot directly.
	store.pairingWindow = { attempts: 5, windowStartedAt: FUTURE() }
	const now = Date.now()
	await store.savePairingWindow({ attempts: 5, windowStartedAt: now })
	assert.deepEqual(await store.loadPairingWindow(), { attempts: 5, windowStartedAt: now })
})

test('HB-907 add. 1: attempts must be a safe integer in both stores', async () => {
	const state = makeAuthStateFromStore(new MemoryAuthKeyValueStore(), {})
	await assert.rejects(
		state.credsStore.savePairingWindow({ attempts: 2 ** 53, windowStartedAt: Date.now() }),
		hasCode('auth-state/invalid-pairing-window')
	)
	state.dispose()

	const store = new MemoryCredsStore()
	await assert.rejects(store.savePairingWindow({ attempts: 2 ** 53, windowStartedAt: Date.now() }), hasCode('session/bad-pairing-window'))
})

test('HB-907 add. 1 controls: stale save still dropped, newer lands, escape hatches work', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const state = makeAuthStateFromStore(backend, {})
	const base = Date.now() - 60 * 60 * 1000
	await state.credsStore.savePairingWindow({ attempts: 2, windowStartedAt: base })
	await state.credsStore.savePairingWindow({ attempts: 1, windowStartedAt: base })
	assert.deepEqual(await state.credsStore.loadPairingWindow(), { attempts: 2, windowStartedAt: base }, 'stale same-window save dropped')
	await state.credsStore.savePairingWindow({ attempts: 1, windowStartedAt: base + PAIRING_ATTEMPT_WINDOW_MS })
	assert.deepEqual(
		await state.credsStore.loadPairingWindow(),
		{ attempts: 1, windowStartedAt: base + PAIRING_ATTEMPT_WINDOW_MS },
		'newer window lands'
	)

	// The cleared state overwrites even a stored far-future window.
	await backend.set('default:pairing-window', JSON.stringify({ attempts: 5, windowStartedAt: FUTURE() }))
	await state.credsStore.savePairingWindow({ attempts: 0, windowStartedAt: 0 })
	assert.deepEqual(await state.credsStore.loadPairingWindow(), { attempts: 0, windowStartedAt: 0 })

	await backend.set('default:pairing-window', JSON.stringify({ attempts: 5, windowStartedAt: FUTURE() }))
	await state.credsStore.clearPairingWindow()
	assert.equal(await state.credsStore.loadPairingWindow(), undefined)
	state.dispose()

	const store = new MemoryCredsStore()
	await store.savePairingWindow({ attempts: 2, windowStartedAt: base })
	await store.savePairingWindow({ attempts: 1, windowStartedAt: base })
	assert.deepEqual(await store.loadPairingWindow(), { attempts: 2, windowStartedAt: base })
	await store.savePairingWindow({ attempts: 0, windowStartedAt: 0 })
	assert.deepEqual(await store.loadPairingWindow(), { attempts: 0, windowStartedAt: 0 })
	await store.clearPairingWindow()
	assert.equal(await store.loadPairingWindow(), undefined)
})
