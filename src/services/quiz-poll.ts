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
	// HB-1004 addendum 41: snapshot every field exactly once.
	// The name getter used to answer validation with a real name
	// and the descriptor/pollCreation reads with '' and a number.
	const name = record['name']
	// HB-1018 addendum 52: a blank or control-bearing name
	// names no quiz.
	if (typeof name !== 'string' || name.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(name)) {
		fail('quiz-invalid-input', 'a quiz poll requires a non-empty name')
	}

	const values = record['values']
	if (!Array.isArray(values) || values.length < 2) {
		fail('quiz-invalid-input', `a quiz poll requires between 2 and ${MAX_POLL_OPTIONS} option names`, {
			count: Array.isArray(values) ? values.length : -1
		})
	}

	const valuesSnapshot: unknown[] = []
	for (const value of values as unknown[]) {
		valuesSnapshot.push(value)
		if (valuesSnapshot.length > MAX_POLL_OPTIONS) {
			fail('quiz-invalid-input', `a quiz poll requires between 2 and ${MAX_POLL_OPTIONS} option names`, {
				count: valuesSnapshot.length
			})
		}
	}

	for (const value of valuesSnapshot) {
		if (typeof value !== 'string' || value.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)) {
			fail('quiz-invalid-input', 'every quiz poll option must be a non-empty string')
		}
	}

	const options = valuesSnapshot as string[]
	const correctAnswer = record['correctAnswer']
	let correctAnswerIndex: number | undefined
	if (correctAnswer !== undefined) {
		if (typeof correctAnswer !== 'string') {
			fail('quiz-invalid-input', 'correctAnswer must be a string when present')
		}

		correctAnswerIndex = options.indexOf(correctAnswer as string)
		if (correctAnswerIndex < 0) {
			fail('quiz-answer-not-an-option', 'correctAnswer must be one of the poll options', { correctAnswer: correctAnswer as string })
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

	const hideVoter = record['hideVoter']
	const canAddOption = record['canAddOption']
	const descriptor: QuizPollDescriptor = {
		name: name as string,
		values: [...options],
		pollCreation: {
			name: name as string,
			options: [...options],
			...(correctAnswerIndex !== undefined ? { selectableCount: 1 } : {})
		},
		hideVoters: optFlag(hideVoter, 'hideVoter'),
		canAddOption: optFlag(canAddOption, 'canAddOption')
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

const copyDescriptor = (descriptor: QuizPollDescriptor): QuizPollDescriptor => {
	const record = descriptor as unknown as Record<string, unknown>
	const name = record['name']
	const values = record['values']
	const pollCreation = record['pollCreation']
	const correctAnswerIndex = record['correctAnswerIndex']
	const hideVoters = record['hideVoters']
	const canAddOption = record['canAddOption']
	if (
		typeof name !== 'string' ||
		name.trim().length === 0 ||
		/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(name) ||
		!Array.isArray(values) ||
		values.length === 0 ||
		!pollCreation ||
		typeof pollCreation !== 'object' ||
		typeof hideVoters !== 'boolean' ||
		typeof canAddOption !== 'boolean'
	) {
		fail('quiz-invalid-input', 'a quiz descriptor must be built by buildQuizPoll')
	}

	// HB-950 addendum 4: the copy mirrors buildQuizPoll's
	// domain — a forged descriptor with a single value (or
	// past the option cap) was stored whole.
	if ((values as unknown[]).length < 2 || (values as unknown[]).length > MAX_POLL_OPTIONS) {
		fail('quiz-invalid-input', `a quiz descriptor requires between 2 and ${MAX_POLL_OPTIONS} option names`)
	}

	const valuesSnapshot: unknown[] = [...(values as unknown[])]
	for (const value of valuesSnapshot) {
		if (typeof value !== 'string' || value.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)) {
			fail('quiz-invalid-input', 'a quiz descriptor values must be non-empty strings')
		}
	}

	if (
		correctAnswerIndex !== undefined &&
		(typeof correctAnswerIndex !== 'number' ||
			!Number.isSafeInteger(correctAnswerIndex) ||
			correctAnswerIndex < 0 ||
			correctAnswerIndex >= valuesSnapshot.length)
	) {
		fail('quiz-invalid-input', 'a quiz descriptor correctAnswerIndex must index its values')
	}

	const creation = pollCreation as unknown as Record<string, unknown>
	const creationName = creation['name']
	const creationOptions = creation['options']
	const selectableCount = creation['selectableCount']
	if (typeof creationName !== 'string' || !Array.isArray(creationOptions)) {
		fail('quiz-invalid-input', 'a quiz descriptor pollCreation must carry a name and options')
	}

	// HB-950 addendum 4: the pollCreation half is validated
	// to the same domain buildQuizPoll writes — an empty
	// creation name, non-string options, or a selectableCount
	// outside [1, options] (or a non-number silently dropped)
	// used to be stored as a descriptor no builder made. The
	// creation mirrors the descriptor's own name/values, and
	// selectableCount is exactly the builder's graded-quiz 1.
	if (creationName !== name) {
		fail('quiz-invalid-input', 'a quiz descriptor pollCreation name must match the descriptor name')
	}
	const creationOptionsSnapshot: unknown[] = [...(creationOptions as unknown[])]
	if (
		creationOptionsSnapshot.length !== valuesSnapshot.length ||
		creationOptionsSnapshot.some((option, index) => option !== valuesSnapshot[index])
	) {
		fail('quiz-invalid-input', 'a quiz descriptor pollCreation options must match the descriptor values')
	}
	if (selectableCount !== undefined && selectableCount !== 1) {
		fail('quiz-invalid-input', 'a quiz descriptor pollCreation selectableCount must be 1 when present')
	}
	if ((correctAnswerIndex === undefined) !== (selectableCount === undefined)) {
		fail('quiz-invalid-input', 'a quiz descriptor pollCreation selectableCount must be present exactly for a graded quiz')
	}

	const copy: QuizPollDescriptor = {
		name: name as string,
		values: [...(valuesSnapshot as string[])],
		pollCreation: {
			name: creationName as string,
			options: [...(creationOptionsSnapshot as string[])],
			...(selectableCount !== undefined ? { selectableCount: 1 } : {})
		},
		hideVoters: hideVoters as boolean,
		canAddOption: canAddOption as boolean
	}
	if (correctAnswerIndex !== undefined) {
		copy.correctAnswerIndex = correctAnswerIndex as number
	}

	return copy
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

		// HB-1004 addendum 41: store a snapshot, not the caller's
		// live descriptor — mutating the alias after register used
		// to un-hide voters and rewrite the correct answer, so a
		// legitimate voter graded incorrect.
		this.descriptors.set(pollId, copyDescriptor(descriptor))
	}

	descriptorFor(pollId: string): QuizPollDescriptor | undefined {
		const descriptor = this.descriptors.get(pollId)
		return descriptor === undefined ? undefined : copyDescriptor(descriptor)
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
