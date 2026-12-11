// Newsletter poll vote (D-1487-H) — LOCAL surface, wire DEFERRED.
//
// Recorded facts this module implements (spec fragment
// spec/catalog-fragments/p2-runtime.md, entry H, written before this
// code): the surface name `newsletterVotePoll` exists on the
// newsletter (channel) surface, next to the other channel
// operations. That is the whole of the recorded fact set.
//
// NOT recorded, and therefore NOT invented here: any Mex query id,
// data path, stanza shape, or ack shape for a newsletter poll vote.
// This module invents none of them. Following the BanChecker
// precedent, the local surface validates the vote completely at the
// boundary (newsletter address, poll message identity, non-empty
// option selection) and sends only through a caller-injected port;
// without a port the vote refuses structurally with
// 'runtime/newsletter-vote-no-transport'. The wire surface stays
// DEFERRED until its facts are recorded.

import { classifyAddress } from '../identity/identity.js'
import { KernelError } from '../kernel/errors.js'

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`runtime/${code}`, message, context)
}

const MAX_VOTE_OPTIONS = 64

/**
 * HB-1018 addendum 9: the length-only guards let a whitespace-only
 * serverId/id reach the port and the receipt as the poll identity,
 * and a whitespace-only option as a selected option. Identifiers
 * refuse whitespace anywhere; an option name refuses only a
 * trim-empty value (internal spaces stay legal).
 */
const reqNonBlank = (value: unknown, message: string): string => {
	if (typeof value !== 'string' || value.trim().length === 0) {
		fail('newsletter-vote-invalid-input', message)
	}

	return value as string
}

const reqNonBlankId = (value: unknown, message: string): string => {
	if (typeof value !== 'string' || value.length === 0 || /\s/.test(value)) {
		fail('newsletter-vote-invalid-input', message)
	}

	return value as string
}

export interface NewsletterPollVoteInput {
	/** Identity of the poll message being voted on: its server id and/or its message id. */
	serverId?: string
	id?: string
	/** Selected option names: a non-empty list of non-empty strings. */
	options: string[]
}

/** The validated vote the port receives (this tree's own contract, not a wire shape). */
export interface NewsletterPollVote {
	jid: string
	serverId?: string
	id?: string
	options: string[]
}

/** Port result: the port may acknowledge with an object; anything else is malformed. */
export interface NewsletterVotePortResult {
	acknowledged?: boolean
}

/** Send port: the caller wires whatever transport the vote eventually rides. */
export type NewsletterVotePort = (vote: NewsletterPollVote) => Promise<NewsletterVotePortResult | void>

export interface NewsletterVoteReceipt {
	jid: string
	serverId?: string
	id?: string
	options: string[]
	/** Epoch milliseconds when this module produced the local receipt. */
	sentAt: number
}

/**
 * Newsletter poll voter with an injectable send port. One instance,
 * no module-level state. Without a port, votes refuse structurally —
 * the wire shape is not recorded in this tree.
 */
export class NewsletterVotePoll {
	private readonly now: () => number

	constructor(
		private readonly sendVote?: NewsletterVotePort,
		options: { now?: () => number } = {}
	) {
		// HB-830: a null options argument is treated like an
		// omitted one (the default only covers undefined, so null
		// used to throw a raw TypeError reading .now).
		// HB-830 add. 1: a PRESENT but non-function `now` slipped
		// past the ?? the same way and threw a raw TypeError at
		// vote() time — validate it at the boundary instead, with
		// a structured error (mirroring the HB-676 add. 11 guard
		// for injected sleep functions). A null `now` keeps the
		// HB-830 treatment (absent -> Date.now).
		const now = options?.now
		if (now !== undefined && now !== null && typeof now !== 'function') {
			fail('newsletter-vote-invalid-options', 'NewsletterVotePoll now must be a function when supplied')
		}

		this.now = now ?? Date.now
	}

	/** Validate and cast one vote on a newsletter poll message. */
	async vote(jid: string, input: NewsletterPollVoteInput): Promise<NewsletterVoteReceipt> {
		if (typeof jid !== 'string' || classifyAddress(jid) !== 'newsletter') {
			fail('newsletter-vote-invalid-target', 'a newsletter poll vote needs a newsletter address', { jid: String(jid) })
		}

		if (!input || typeof input !== 'object') {
			fail('newsletter-vote-invalid-input', 'a newsletter poll vote requires an input object')
		}

		const record = input as unknown as Record<string, unknown>
		const serverId = record['serverId']
		const id = record['id']
		if (serverId !== undefined) {
			reqNonBlankId(serverId, 'serverId must be a non-empty string when present')
		}

		if (id !== undefined) {
			reqNonBlankId(id, 'id must be a non-empty string when present')
		}

		if (serverId === undefined && id === undefined) {
			fail('newsletter-vote-invalid-input', 'a newsletter poll vote needs the poll message identity (serverId or id)')
		}

		const options = record['options']
		if (!Array.isArray(options) || options.length === 0) {
			fail('newsletter-vote-invalid-input', `a newsletter poll vote needs between 1 and ${MAX_VOTE_OPTIONS} selected options`, {
				count: Array.isArray(options) ? options.length : -1
			})
		}

		// HB-1004 addenda 37 + 41: snapshot the elements exactly
		// once (bounded by the cap) and validate the snapshot.
		// Validating the live list and spreading it again let a
		// getter element reach the port and the receipt as '' or
		// a number the plain form of which is refused above.
		const optionsSnapshot: unknown[] = []
		for (const option of options as unknown[]) {
			optionsSnapshot.push(option)
			if (optionsSnapshot.length > MAX_VOTE_OPTIONS) {
				fail('newsletter-vote-invalid-input', `a newsletter poll vote needs between 1 and ${MAX_VOTE_OPTIONS} selected options`, {
					count: optionsSnapshot.length
				})
			}
		}

		for (const option of optionsSnapshot) {
			reqNonBlank(option, 'every selected option must be a non-empty string')
		}

		if (this.sendVote === undefined) {
			fail(
				'newsletter-vote-no-transport',
				'no newsletter vote transport is configured: the wire shape of a newsletter poll vote is not recorded in this tree, so a send port must be injected'
			)
		}

		const vote: NewsletterPollVote = {
			jid,
			options: [...(optionsSnapshot as string[])]
		}
		if (typeof serverId === 'string') {
			vote.serverId = serverId
		}

		if (typeof id === 'string') {
			vote.id = id
		}

		let raw: unknown
		try {
			raw = await (this.sendVote as NewsletterVotePort)(vote)
		} catch (error) {
			return fail('newsletter-vote-failed', 'the newsletter vote port failed', {
				reason: error instanceof Error ? error.message : String(error)
			})
		}

		if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
			fail('newsletter-vote-invalid-response', 'the newsletter vote port answered with a malformed result')
		}

		// HB-728: the port's `acknowledged` field was never read, so a
		// vote the port explicitly declined still produced a success
		// receipt. An explicit `acknowledged: false` is a failed vote,
		// not a cast one; `true` and a void answer keep the old receipt.
		if (raw !== undefined && (raw as NewsletterVotePortResult).acknowledged === false) {
			return fail('newsletter-vote-not-acknowledged', 'the newsletter vote port did not acknowledge the vote', { jid })
		}

		// HB-1004 addendum 37: the receipt is built from the
		// validated snapshot, never from the vote object handed to
		// the port — a port mutating its argument used to falsify
		// the receipt's options and identity after the await.
		const receipt: NewsletterVoteReceipt = { jid, options: [...(optionsSnapshot as string[])], sentAt: this.now() }
		if (typeof serverId === 'string') {
			receipt.serverId = serverId
		}

		if (typeof id === 'string') {
			receipt.id = id
		}

		return receipt
	}
}
