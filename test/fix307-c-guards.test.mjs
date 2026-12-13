// fix307-c-guards.test.mjs — Batch C regression tests: constructor
// and argument guards across the domain services (src/services/**).
//
// HB-814: PresenceService(null) constructed; start() threw a raw
//   TypeError ('onNode').
// HB-815: NewsletterService(null) constructed; first method threw
//   a raw TypeError ('query').
// HB-816: MexTransportService(null) -> raw TypeError ('query').
// HB-821: new ChannelStatusReceiver(null).start() -> raw TypeError.
// HB-822: ContactsService.onWhatsApp without an array argument.
// HB-828: new PollManager(null) -> raw TypeError ('onContent').
// HB-829: new QuizPollTracker(null).getResults -> raw TypeError.
// HB-830: new NewsletterVotePoll(undefined, null) -> raw TypeError
//   ('now').
// HB-831: new ReactionTapWatcher(src, handler, null) -> raw
//   TypeError ('now').
// HB-832: new ClientEventBridge(null, svc).start() -> raw
//   TypeError ('on').
// HB-833: AntiDeleteWatcher(msgs, handler, null) -> raw TypeError
//   ('maxMessages').
// HB-834: PrivacyService(null).fetchPrivacySettings() -> raw
//   TypeError ('query').
// HB-835: BusinessService(null).getCatalog() -> raw TypeError
//   ('query').
// HB-842: new SendQueue(fn, null) -> raw TypeError ('minDelayMs').
// HB-850: new IqClient(null) constructed; queryIq -> raw TypeError
//   ('query'). The IqClient guard is also what closes HB-815,
//   HB-816, HB-834 and HB-835, whose services build their client
//   in the constructor.
//
// Every case must now fail (or refuse) with a structured
// KernelError at the boundary, never a raw TypeError. Fully
// offline, against fake ports.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { AntiDeleteWatcher } from '../dist/esm/services/anti-delete.js'
import { BusinessService } from '../dist/esm/services/business.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { ClientEventBridge } from '../dist/esm/services/event-bridge.js'
import { IqClient } from '../dist/esm/services/iq.js'
import { MexTransportService } from '../dist/esm/services/mex-transport.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { ChannelStatusReceiver } from '../dist/esm/services/newsletter-status.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'
import { ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'
import { PollManager } from '../dist/esm/services/poll.js'
import { PresenceService } from '../dist/esm/services/presence.js'
import { PrivacyService } from '../dist/esm/services/privacy.js'
import { QuizPollTracker } from '../dist/esm/services/quiz-poll.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const isInvalidRequest = hasCode('service/invalid-request')

/** A minimal stand-in session port: an object with the subscription seam the receivers use. */
const fakePort = () => ({
	onNode: () => () => {},
	sendNode: () => {},
	creds: () => ({ me: { id: '628111@s.whatsapp.net' } }),
	query: async () => {
		throw new Error('no responder configured')
	}
})

// ---- HB-850: IqClient ------------------------------------------------------------

test('HB-850: IqClient refuses a missing port at construction', () => {
	assert.throws(() => new IqClient(null), isInvalidRequest)
	assert.throws(() => new IqClient(undefined), isInvalidRequest)
	assert.throws(() => new IqClient(42), isInvalidRequest)
	// Control: an object port constructs.
	assert.ok(new IqClient(fakePort()) instanceof IqClient)
})

// ---- HB-814: PresenceService -------------------------------------------------------

test('HB-814: PresenceService refuses a missing port at construction', () => {
	assert.throws(() => new PresenceService(null), isInvalidRequest)
	assert.throws(() => new PresenceService(undefined), isInvalidRequest)
	// Control: a real port constructs, starts and disposes.
	const service = new PresenceService(fakePort())
	service.start()
	service.dispose()
})

// ---- HB-815 / HB-816 / HB-834 / HB-835: services building an IqClient ---------------

test('HB-815: NewsletterService refuses a missing port at construction', () => {
	assert.throws(() => new NewsletterService(null), isInvalidRequest)
	assert.ok(new NewsletterService(fakePort()) instanceof NewsletterService)
})

test('HB-816: MexTransportService refuses a missing port at construction', () => {
	assert.throws(() => new MexTransportService(null), isInvalidRequest)
	assert.ok(new MexTransportService(fakePort()) instanceof MexTransportService)
})

test('HB-834: PrivacyService refuses a missing port at construction', () => {
	assert.throws(() => new PrivacyService(null), isInvalidRequest)
	assert.ok(new PrivacyService(fakePort()) instanceof PrivacyService)
})

test('HB-835: BusinessService refuses a missing port at construction', () => {
	assert.throws(() => new BusinessService(null), isInvalidRequest)
	assert.ok(new BusinessService(fakePort()) instanceof BusinessService)
})

// ---- HB-821: ChannelStatusReceiver ---------------------------------------------------

test('HB-821: ChannelStatusReceiver refuses a missing port at construction', () => {
	assert.throws(() => new ChannelStatusReceiver(null), hasCode('newsletter-status/invalid-port'))
	assert.throws(() => new ChannelStatusReceiver({}), hasCode('newsletter-status/invalid-port'))
	// Control: a port with onNode constructs, starts and disposes.
	const receiver = new ChannelStatusReceiver(fakePort())
	receiver.start()
	receiver.dispose()
})

// ---- HB-822: ContactsService.onWhatsApp ------------------------------------------------

test('HB-822: onWhatsApp refuses a non-array numbers argument', async () => {
	const contacts = new ContactsService(fakePort())
	await assert.rejects(() => contacts.onWhatsApp(null), isInvalidRequest)
	await assert.rejects(() => contacts.onWhatsApp('628111'), isInvalidRequest)
	await assert.rejects(() => contacts.onWhatsApp(42), isInvalidRequest)
	// Control: an empty list checks nothing and resolves empty.
	assert.deepEqual(await contacts.onWhatsApp([]), [])
})

// ---- HB-828: PollManager -----------------------------------------------------------------

test('HB-828: PollManager refuses a missing messages service at construction', () => {
	assert.throws(() => new PollManager(null), isInvalidRequest)
	assert.throws(() => new PollManager(undefined), isInvalidRequest)
	// Control: an object messages service constructs and gets its hook wired.
	const messages = {}
	assert.ok(new PollManager(messages) instanceof PollManager)
	assert.equal(typeof messages.onContent, 'function')
})

// ---- HB-829: QuizPollTracker --------------------------------------------------------------

test('HB-829: QuizPollTracker refuses a missing poll manager at construction', () => {
	assert.throws(() => new QuizPollTracker(null), hasCode('runtime/quiz-invalid-input'))
	assert.throws(() => new QuizPollTracker(undefined), hasCode('runtime/quiz-invalid-input'))
	// Control: a manager-shaped object constructs and answers.
	const tracker = new QuizPollTracker({ getResults: () => undefined, getPoll: () => undefined })
	assert.equal(tracker.getResults('x'), undefined)
})

// ---- HB-830: NewsletterVotePoll --------------------------------------------------------------

test('HB-830: NewsletterVotePoll treats null options like omitted options', async () => {
	const sent = []
	const poll = new NewsletterVotePoll(
		async (vote) => {
			sent.push(vote)
		},
		null
	)
	const receipt = await poll.vote('120363999999999999@newsletter', { serverId: '42', options: ['A'] })
	assert.equal(sent.length, 1)
	assert.ok(Number.isFinite(receipt.sentAt) && receipt.sentAt > 0, 'the default clock supplies sentAt')
	// Control: an injected clock is honoured exactly.
	const fixed = new NewsletterVotePoll(async () => {}, { now: () => 42 })
	const fixedReceipt = await fixed.vote('120363999999999999@newsletter', { serverId: '42', options: ['A'] })
	assert.equal(fixedReceipt.sentAt, 42)
})

// ---- HB-831: ReactionTapWatcher ---------------------------------------------------------------

test('HB-831: ReactionTapWatcher refuses null options at construction', () => {
	const source = { onReaction: () => () => {} }
	const handler = () => {}
	assert.throws(() => new ReactionTapWatcher(source, handler, null), hasCode('runtime/reaction-tap-invalid-options'))
	assert.throws(() => new ReactionTapWatcher(source, handler, 42), hasCode('runtime/reaction-tap-invalid-options'))
	// Control: omitted options construct and stop cleanly.
	const watcher = new ReactionTapWatcher(source, handler)
	watcher.stop()
})

// ---- HB-832: ClientEventBridge ---------------------------------------------------------------------

test('HB-832: ClientEventBridge refuses missing buses at construction', () => {
	const bus = { on: () => () => {}, emit: () => {} }
	assert.throws(() => new ClientEventBridge(null, bus), isInvalidRequest)
	assert.throws(() => new ClientEventBridge(bus, null), isInvalidRequest)
	assert.throws(() => new ClientEventBridge({}, bus), isInvalidRequest)
	assert.throws(() => new ClientEventBridge(bus, {}), isInvalidRequest)
	// Control: two bus-shaped objects construct, start and dispose.
	const bridge = new ClientEventBridge(bus, bus)
	bridge.start()
	bridge.dispose()
})

// ---- HB-833: AntiDeleteWatcher --------------------------------------------------------------------------

test('HB-833: AntiDeleteWatcher refuses null options at construction', () => {
	const handler = () => {}
	assert.throws(() => new AntiDeleteWatcher({}, handler, null), hasCode('runtime/anti-delete-invalid-options'))
	assert.throws(() => new AntiDeleteWatcher({}, handler, 42), hasCode('runtime/anti-delete-invalid-options'))
	// Control: omitted options construct and stop cleanly.
	const watcher = new AntiDeleteWatcher({}, handler)
	watcher.stop()
})

// ---- HB-842: SendQueue -------------------------------------------------------------------------------------------------

test('HB-842: SendQueue refuses null options at construction', () => {
	const port = async () => {}
	assert.throws(() => new SendQueue(port, null), hasCode('runtime/send-queue-invalid-options'))
	assert.throws(() => new SendQueue(port, 42), hasCode('runtime/send-queue-invalid-options'))
	// Control: omitted options construct an empty queue.
	const queue = new SendQueue(port)
	assert.equal(queue.pending, 0)
})
