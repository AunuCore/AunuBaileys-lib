// Quiz polls and hidden-voter polls (D-1487-G) — LOCAL surface.
//
// Recorded facts this module implements (spec fragment
// spec/catalog-fragments/p2-runtime.md, entry G, written before this
// code; sourced from the recorded surface description):
// - a poll may carry a correctAnswer (a quiz poll), a hideVoter flag
//   (voters stay hidden) and a canAddOption flag;
// - the poll itself is sent through the ordinary poll content shape
//   ({ name, values } on the recorded example surface, which this
//   tree's pollCreation encoder carries as { name, options }).
//
// NOT recorded, and therefore NOT invented here: wire fields for the
// correct answer, the hide-voter flag or the add-option flag — this
// tree's pollCreation proto has no field numbers for them. Those
// three facts live as LOCAL descriptor metadata in this module and
// are never encoded onto the wire; the wire part of a quiz poll is
// exactly the tree-verified pollCreation shape (see the fragment's
// golden vector). Encoding them stays DEFERRED until field facts are
// recorded. (D-1767-B later recorded the STANZA-level quiz marker —
// <meta polltype="quiz_creation"> + the newsletter-only guard —
// which lives at the bottom of this module; the three descriptor
// facts themselves remain unencoded.)
//
// The tracker wraps the tree's PollManager: aggregation, vote
// decryption and the cross-chat vote guard (HB-606) stay the poll
// manager's. The tracker adds only the descriptor bookkeeping, the
// hidden-voter result rule (counts without voter identities), and
// grading against the descriptor's correct answer.

import { classifyAddress } from '../identity/identity.js'
import type { BinaryNode } from '../kernel/codec/node.js'
import { KernelError } from '../kernel/errors.js'
import { BoundedMap } from '../store/bounded-map.js'
import type { PollCreationInput } from './message-proto.js'
import { sha256HexOf, type PollManager, type PollResults } from './poll.js'

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`runtime/${code}`, message, context)
}

const MAX_QUIZ_DESCRIPTORS = 1_000
/** The tree encoder's recorded poll option cap. */
const MAX_POLL_OPTIONS = 64

export interface QuizPollInput {
	name: string
	/** Option names (the recorded example calls this list `values`). */
	values: string[]
	/** The correct option name; must be one of `values` when present. */
	correctAnswer?: string
	/** When true, results never expose voter identities. */
	hideVoter?: boolean
	/** When true, the descriptor records that voters may add options (local metadata only). */
	canAddOption?: boolean
}

export interface QuizPollDescriptor {
	name: string
	values: string[]
	/** The tree-verified poll content to send for this quiz poll. */
	pollCreation: PollCreationInput
	/** Index into `values` of the correct answer, when this is a graded quiz. Local metadata only. */
	correctAnswerIndex?: number
	/** Local metadata only — never encoded. */
	hideVoters: boolean
	/** Local metadata only — never encoded. */
	canAddOption: boolean
}

/** Build the local quiz descriptor for one poll input, validating every recorded rule at the boundary. */
export const buildQuizPoll = (input: QuizPollInput): QuizPollDescriptor => {
	if (!input || typeof input !== 'object') {
		fail('quiz-invalid-input', 'buildQuizPoll requires an input object')
	}

	const record = input as unknown as Record<string, unknown>
	if (typeof record['name'] !== 'string' || (record['name'] as string).length === 0) {
		fail('quiz-invalid-input', 'a quiz poll requires a non-empty name')
	}

	const values = record['values']
	if (!Array.isArray(values) || values.length < 2 || values.length > MAX_POLL_OPTIONS) {
		fail('quiz-invalid-input', `a quiz poll requires between 2 and ${MAX_POLL_OPTIONS} option names`, {
			count: Array.isArray(values) ? values.length : -1
		})
	}

	for (const value of values as unknown[]) {
		if (typeof value !== 'string' || value.length === 0) {
			fail('quiz-invalid-input', 'every quiz poll option must be a non-empty string')
		}
	}

	const options = [...(values as string[])]
	let correctAnswerIndex: number | undefined
	if (record['correctAnswer'] !== undefined) {
		if (typeof record['correctAnswer'] !== 'string') {
			fail('quiz-invalid-input', 'correctAnswer must be a string when present')
		}

		correctAnswerIndex = options.indexOf(record['correctAnswer'] as string)
		if (correctAnswerIndex < 0) {
			fail('quiz-answer-not-an-option', 'correctAnswer must be one of the poll options', { correctAnswer: record['correctAnswer'] as string })
		}
	}

	// The two flags are validated as booleans, never coerced: a
	// non-boolean truthy value (a string, a 1) silently becoming
	// `false` could expose the voter list of a poll the caller meant
	// to hide, with no signal anywhere.
	const optFlag = (value: unknown, what: string): boolean => {
		if (value === undefined) {
			return false
		}

		if (typeof value !== 'boolean') {
			fail('quiz-invalid-input', `${what} must be a boolean when present`)
		}

		return value as boolean
	}

	const descriptor: QuizPollDescriptor = {
		name: record['name'] as string,
		values: options,
		pollCreation: {
			name: record['name'] as string,
			options: [...options],
			...(correctAnswerIndex !== undefined ? { selectableCount: 1 } : {})
		},
		hideVoters: optFlag(record['hideVoter'], 'hideVoter'),
		canAddOption: optFlag(record['canAddOption'], 'canAddOption')
	}
	if (correctAnswerIndex !== undefined) {
		descriptor.correctAnswerIndex = correctAnswerIndex
	}

	return descriptor
}

export interface QuizPollResults extends PollResults {
	/** Voter identities — present only when the poll does not hide its voters. */
	voters?: string[]
	/** The correct option name for graded quizzes. */
	correctAnswer?: string
}

export type QuizGrade = 'correct' | 'incorrect' | 'no-vote' | 'ungraded'

/**
 * Tracks quiz descriptors alongside a PollManager. Register the
 * descriptor under the sent poll's id after creating the poll
 * through the manager; results and grading then apply the
 * descriptor's rules on top of the manager's aggregation.
 */
export class QuizPollTracker {
	private readonly descriptors = new BoundedMap<string, QuizPollDescriptor>({ maxEntries: MAX_QUIZ_DESCRIPTORS })

	constructor(private readonly polls: PollManager) {
		// HB-829: refuse a missing poll manager at construction
		// with a structured error instead of letting the first
		// getResults call throw a raw TypeError.
		if (!polls || typeof polls !== 'object') {
			fail('quiz-invalid-input', 'QuizPollTracker requires a poll manager')
		}
	}

	/** Bind a descriptor to a poll id (the id returned when the poll was created). */
	register(pollId: string, descriptor: QuizPollDescriptor): void {
		if (typeof pollId !== 'string' || pollId.length === 0 || !descriptor || typeof descriptor !== 'object') {
			fail('quiz-invalid-input', 'register requires a poll id and a descriptor built by buildQuizPoll')
		}

		this.descriptors.set(pollId, descriptor)
	}

	descriptorFor(pollId: string): QuizPollDescriptor | undefined {
		return this.descriptors.get(pollId)
	}

	/**
	 * Results for one poll. For a hidden-voter poll the result carries
	 * counts only — voter identities are withheld even though the
	 * underlying manager knows them. For a visible poll the voter list
	 * is included.
	 */
	getResults(pollId: string): QuizPollResults | undefined {
		const base = this.polls.getResults(pollId)
		if (base === undefined) {
			return undefined
		}

		const descriptor = this.descriptors.get(pollId)
		const result: QuizPollResults = { ...base }
		if (descriptor?.correctAnswerIndex !== undefined) {
			result.correctAnswer = descriptor.values[descriptor.correctAnswerIndex] as string
		}

		if (descriptor?.hideVoters !== true) {
			const poll = this.polls.getPoll(pollId)
			if (poll !== undefined) {
				result.voters = poll.voters.filter((voter) => poll.votes.get(voter) !== undefined)
			}
		}

		return result
	}

	/**
	 * Grade one voter's current selection against the descriptor's
	 * correct answer. A voter whose latest selection is exactly the
	 * correct option is 'correct'; any other selection is
	 * 'incorrect'; no recorded vote is 'no-vote'; a poll without a
	 * correct answer is 'ungraded'.
	 */
	grade(pollId: string, voter: string): QuizGrade {
		const descriptor = this.descriptors.get(pollId)
		if (descriptor === undefined || descriptor.correctAnswerIndex === undefined) {
			return 'ungraded'
		}

		const poll = this.polls.getPoll(pollId)
		if (poll === undefined) {
			return 'no-vote'
		}

		const selection = poll.votes.get(voter)
		if (selection === undefined || selection.length === 0) {
			return 'no-vote'
		}

		const correctHash = sha256HexOf(descriptor.values[descriptor.correctAnswerIndex] as string)
		return selection.length === 1 && (selection[0] as string).toLowerCase() === correctHash ? 'correct' : 'incorrect'
	}
}

// ---- quiz wire marker (D-1767-B) -------------------------------------------------
//
// The donor recorded the stanza-level facts the local surface above
// was waiting for: a quiz poll sent to a newsletter carries a
// <meta polltype="quiz_creation"> node (a plain poll carries
// "creation") plus contenttype 'text', and a quiz sent anywhere else
// is refused ("Quiz are only allowed for newsletter", donor Boom
// 400). The plan below is the recorded send shape: the tree-verified
// pollCreation content plus that meta node, gated to newsletters.

/** The recorded polltype for a quiz poll stanza (D-1767-B). */
export const QUIZ_POLTYPE = 'quiz_creation'

/** The recorded polltype for an ordinary poll stanza. */
export const POLL_POLTYPE_CREATION = 'creation'

export interface QuizPollSendPlan {
	/** The descriptor (its pollCreation is the content to send). */
	descriptor: QuizPollDescriptor
	/** The <meta polltype="quiz_creation"> stanza child. */
	metaNode: BinaryNode
	/** The recorded stanza contenttype for a newsletter quiz poll. */
	contenttype: 'text'
}

/**
 * Build the recorded quiz send plan for one target (D-1767-B): a
 * quiz poll may only be planned for a newsletter target — any other
 * target is a structured 'runtime/quiz-newsletter-only' refusal,
 * mirroring the donor's 400.
 */
export const buildQuizPollSendPlan = (input: QuizPollInput, targetJid: string): QuizPollSendPlan => {
	if (typeof targetJid !== 'string' || classifyAddress(targetJid) !== 'newsletter') {
		fail('quiz-newsletter-only', 'quiz polls are only allowed for newsletter targets', { target: String(targetJid) })
	}

	return {
		descriptor: buildQuizPoll(input),
		metaNode: { tag: 'meta', attrs: { polltype: QUIZ_POLTYPE } },
		contenttype: 'text'
	}
}
