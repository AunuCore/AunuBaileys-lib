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
import { sliceWellFormed } from '../kernel/safe-render.js'
import { BoundedMap } from '../store/bounded-map.js'
import type { PollCreationInput } from './message-proto.js'
import { sha256HexOf, type PollManager, type PollResults } from './poll.js'

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`runtime/${code}`, message, context)
}

// HB-1004 addendum 288: instanceof on a revoked thrown
// value throws afresh inside the catch that exists to
// produce the structured verdict.
const isKernelErrorValue = (error: unknown): error is KernelError => {
	try {
		return error instanceof KernelError
	} catch {
		return false
	}
}

// HB-1004 addendum 288: Array.isArray on a revoked proxy
// throws a raw TypeError; the guarded probe answers
// false so the site's structured refusal runs instead.
const isArrayValue = (value: unknown): value is unknown[] => {
	try {
		return Array.isArray(value)
	} catch {
		return false
	}
}

const isRecordValue = (value: unknown): value is Record<string, unknown> => {
	try {
		return typeof value === 'object' && value !== null && !isArrayValue(value)
	} catch {
		return false
	}
}

// HB-1004 addendum 288: a revoked callable proxy throws
// on prototype probing; probe liveness guarded.
const isLiveFunction = (value: unknown): value is (...args: never[]) => unknown => {
	try {
		return typeof value === 'function' && Object.getPrototypeOf(value) !== undefined
	} catch {
		return false
	}
}

// fix2492 (HB-950 addendum 11): the definitive failure
// fields — acknowledged false, or a non-empty
// error/errors — beside lawful material mark that
// material's read as failed. A throwing accessor is a
// failure verdict.
const hasDefinitiveFailureFields = (value: unknown): boolean => {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
		return false
	}

	try {
		const record = value as { acknowledged?: unknown; error?: unknown; errors?: unknown }
		if (record.acknowledged === false) {
			return true
		}

		const isRefusal = (field: unknown): boolean =>
			field !== undefined && field !== null && field !== false && field !== 0 && field !== '' && !(Array.isArray(field) && field.length === 0)
		return isRefusal(record.error) || isRefusal(record.errors)
	} catch {
		return true
	}
}

const hostReadQuiz = <T>(read: () => T, message: string): T => {
	try {
		return read()
	} catch (error) {
		if (isKernelErrorValue(error)) {
			throw error
		}

		return fail('quiz-invalid-input', message)
	}
}

// HB-1018 addendum 100: a poll id takes the identifier
// predicate the poll register boundary uses — bounded,
// no whitespace/control/invisible/lone-surrogate
// characters. A whitespace or 100,000-character id used
// to register a descriptor no poll lookup could match.
const isQuizPollId = (value: unknown): value is string =>
	typeof value === 'string' &&
	value.length >= 1 &&
	value.length <= 1024 &&
	!/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)

const MAX_QUIZ_DESCRIPTORS = 1_000
/** The tree encoder's recorded poll option cap. */
const MAX_POLL_OPTIONS = 64
/** The tree encoder's content-string cap, mirrored at the descriptor boundary. */
const MAX_QUIZ_STRING_LENGTH = 262_144
const QUIZ_POLL_KEYS: ReadonlySet<string> = new Set(['name', 'values', 'correctAnswer', 'hideVoter', 'canAddOption'])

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
	if (hasDefinitiveFailureFields(input) || !isRecordValue(input)) {
		fail('quiz-invalid-input', 'buildQuizPoll requires an input object')
	}

	const record = input as unknown as Record<string, unknown>
	// HB-729 addendum 55 (fix1753): a typo'd key
	// ('hideVoterr' / 'correctAnswerr') was dropped
	// silently — the descriptor published with voters
	// exposed and no correct answer, against the caller's
	// stated intent. Unknown keys refuse up front.
	let inputKeys: string[]
	try {
		inputKeys = Object.keys(record)
	} catch {
		return fail('quiz-invalid-input', 'a quiz poll input could not be read (an accessor threw)')
	}

	for (const key of inputKeys) {
		if (!QUIZ_POLL_KEYS.has(key)) {
			fail('quiz-invalid-input', `buildQuizPoll received an unrecognised key: ${sliceWellFormed(key, 512)}`, { key: sliceWellFormed(key, 512) })
		}
	}
	// HB-1004 addendum 41: snapshot every field exactly once.
	// The name getter used to answer validation with a real name
	// and the descriptor/pollCreation reads with '' and a number.
	// HB-1004 addendum 288: the reads are guarded — a
	// throwing getter or iterator used to escape raw.
	const unreadable = 'a quiz poll input could not be read (an accessor threw)'
	const name = hostReadQuiz(() => record['name'], unreadable)
	// HB-1018 addendum 52: a blank or control-bearing name
	// names no quiz.
	if (typeof name !== 'string' || name.trim().length === 0 || name.length > MAX_QUIZ_STRING_LENGTH || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(name)) {
		fail('quiz-invalid-input', 'a quiz poll requires a non-empty name within the encoder string cap')
	}

	const values = hostReadQuiz(() => record['values'], unreadable)
	// fix2492 (HB-950 addendum 11): a values array
	// carrying definitive failure fields is an option
	// read marked failed, not a quiz to build.
	if (hasDefinitiveFailureFields(values) || !isArrayValue(values)) {
		fail('quiz-invalid-input', `a quiz poll requires between 2 and ${MAX_POLL_OPTIONS} option names`, {
			count: -1
		})
	}

	// HB-982 addendum 133: the pinned length is judged
	// before the walk and the walk must account for it —
	// an iterator yielding fewer entries than the length
	// promised built a descriptor from a list whose tail
	// was never judged (the walk cap alone cannot see
	// entries that were never presented).
	let valuesLength = -1
	try {
		valuesLength = (values as unknown[]).length
	} catch {
		fail('quiz-invalid-input', unreadable)
	}

	if (!Number.isSafeInteger(valuesLength) || valuesLength < 0) {
		fail('quiz-invalid-input', unreadable)
	}

	const valuesSnapshot: unknown[] = []
	try {
		for (const value of values as unknown[]) {
			valuesSnapshot.push(value)
			if (valuesSnapshot.length > MAX_POLL_OPTIONS) {
				fail('quiz-invalid-input', `a quiz poll requires between 2 and ${MAX_POLL_OPTIONS} option names`, {
					count: valuesSnapshot.length
				})
			}
		}
	} catch (error) {
		if (isKernelErrorValue(error)) {
			throw error
		}

		fail('quiz-invalid-input', unreadable)
	}

	if (valuesSnapshot.length !== valuesLength) {
		fail('quiz-invalid-input', unreadable)
	}

	if (valuesSnapshot.length < 2) {
		fail('quiz-invalid-input', `a quiz poll requires between 2 and ${MAX_POLL_OPTIONS} option names`, {
			count: valuesSnapshot.length
		})
	}

	for (const value of valuesSnapshot) {
		if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_QUIZ_STRING_LENGTH || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)) {
			fail('quiz-invalid-input', 'every quiz poll option must be a non-empty string within the encoder string cap')
		}
	}

	// HB-729 addendum 55 (fix1753): the descriptor shares
	// the encoder's domain — a duplicated option name the
	// builder accepted was refused only at encode time,
	// so a descriptor declared sound could not be sent.
	if (new Set(valuesSnapshot as string[]).size !== valuesSnapshot.length) {
		fail('quiz-invalid-input', 'quiz poll options must not repeat an option name')
	}

	const options = valuesSnapshot as string[]
	const correctAnswer = hostReadQuiz(() => record['correctAnswer'], unreadable)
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

	const hideVoter = hostReadQuiz(() => record['hideVoter'], unreadable)
	const canAddOption = hostReadQuiz(() => record['canAddOption'], unreadable)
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
	// fix2492 (HB-950 addendum 11): every descriptor
	// layer — the record, its values, the pollCreation
	// record and its options — takes the definitive
	// judgement, so refused material never registers or
	// grades.
	if (hasDefinitiveFailureFields(descriptor) || !isRecordValue(descriptor)) {
		fail('quiz-invalid-input', 'a quiz descriptor must be built by buildQuizPoll')
	}

	const record = descriptor as unknown as Record<string, unknown>
	// HB-1004 addendum 288: every read below is guarded —
	// a forged descriptor with a throwing getter or
	// iterator used to escape raw from register().
	const unreadable = 'a quiz descriptor could not be read (an accessor threw)'
	const name = hostReadQuiz(() => record['name'], unreadable)
	const values = hostReadQuiz(() => record['values'], unreadable)
	const pollCreation = hostReadQuiz(() => record['pollCreation'], unreadable)
	const correctAnswerIndex = hostReadQuiz(() => record['correctAnswerIndex'], unreadable)
	const hideVoters = hostReadQuiz(() => record['hideVoters'], unreadable)
	const canAddOption = hostReadQuiz(() => record['canAddOption'], unreadable)
	if (
		typeof name !== 'string' ||
		name.trim().length === 0 ||
		/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(name) ||
		hasDefinitiveFailureFields(values) ||
		!isArrayValue(values) ||
		hasDefinitiveFailureFields(pollCreation) ||
		!isRecordValue(pollCreation) ||
		typeof hideVoters !== 'boolean' ||
		typeof canAddOption !== 'boolean'
	) {
		fail('quiz-invalid-input', 'a quiz descriptor must be built by buildQuizPoll')
	}

	// HB-982 addendum 133: pin and judge the length,
	// then require the walk to account for it — the
	// walk cap stops a lying iterator from overrunning
	// 64, but only the accounting stops it from
	// underrunning the pinned length and registering a
	// descriptor whose tail was never judged.
	let valuesLength = -1
	try {
		valuesLength = (values as unknown[]).length
	} catch {
		fail('quiz-invalid-input', unreadable)
	}

	if (!Number.isSafeInteger(valuesLength) || valuesLength < 0) {
		fail('quiz-invalid-input', unreadable)
	}

	const valuesSnapshot: unknown[] = []
	try {
		for (const value of values as unknown[]) {
			valuesSnapshot.push(value)
			if (valuesSnapshot.length > MAX_POLL_OPTIONS) {
				fail('quiz-invalid-input', `a quiz descriptor requires between 2 and ${MAX_POLL_OPTIONS} option names`)
			}
		}
	} catch (error) {
		if (isKernelErrorValue(error)) {
			throw error
		}

		fail('quiz-invalid-input', unreadable)
	}

	if (valuesSnapshot.length !== valuesLength) {
		fail('quiz-invalid-input', unreadable)
	}

	// HB-950 addendum 4: the copy mirrors buildQuizPoll's
	// domain — a forged descriptor with a single value (or
	// past the option cap) was stored whole.
	if (valuesSnapshot.length < 2) {
		fail('quiz-invalid-input', `a quiz descriptor requires between 2 and ${MAX_POLL_OPTIONS} option names`)
	}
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
	const creationName = hostReadQuiz(() => creation['name'], unreadable)
	const creationOptions = hostReadQuiz(() => creation['options'], unreadable)
	const selectableCount = hostReadQuiz(() => creation['selectableCount'], unreadable)
	if (typeof creationName !== 'string' || hasDefinitiveFailureFields(creationOptions) || !isArrayValue(creationOptions)) {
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
	const creationOptionsSnapshot: unknown[] = []
	try {
		for (const option of creationOptions as unknown[]) {
			creationOptionsSnapshot.push(option)
			if (creationOptionsSnapshot.length > MAX_POLL_OPTIONS) {
				fail('quiz-invalid-input', 'a quiz descriptor pollCreation options must match the descriptor values')
			}
		}
	} catch (error) {
		if (isKernelErrorValue(error)) {
			throw error
		}

		fail('quiz-invalid-input', unreadable)
	}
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
	private readonly pollsGetResults: PollManager['getResults']
	private readonly pollsGetPoll: PollManager['getPoll']

	constructor(private readonly polls: PollManager) {
		// HB-829: refuse a missing poll manager at construction
		// with a structured error instead of letting the first
		// getResults call throw a raw TypeError.
		// HB-829 addendum 1: an array or a record without the
		// live getResults/getPoll slots is no manager either
		// — it used to pass construction and fail raw (or
		// silently ungraded) at first use. The slots are
		// pinned once, bound to the manager.
		if (!isRecordValue(polls)) {
			fail('quiz-invalid-input', 'QuizPollTracker requires a poll manager')
		}

		const unreadable = 'QuizPollTracker poll manager could not be read (an accessor threw)'
		const getResults = hostReadQuiz(() => (polls as PollManager).getResults, unreadable)
		const getPoll = hostReadQuiz(() => (polls as PollManager).getPoll, unreadable)
		if (!isLiveFunction(getResults) || !isLiveFunction(getPoll)) {
			fail('quiz-invalid-input', 'QuizPollTracker requires a poll manager with getResults and getPoll functions')
		}

		this.pollsGetResults = (getResults as PollManager['getResults']).bind(polls)
		this.pollsGetPoll = (getPoll as PollManager['getPoll']).bind(polls)
	}

	/** Bind a descriptor to a poll id (the id returned when the poll was created). */
	register(pollId: string, descriptor: QuizPollDescriptor): void {
		if (!isQuizPollId(pollId) || !isRecordValue(descriptor)) {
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
		const base = this.pollsGetResults(pollId)
		if (base === undefined) {
			return undefined
		}

		const descriptor = this.descriptors.get(pollId)
		const result: QuizPollResults = { ...base }
		if (descriptor?.correctAnswerIndex !== undefined) {
			result.correctAnswer = descriptor.values[descriptor.correctAnswerIndex] as string
		}

		if (descriptor?.hideVoters !== true) {
			const poll = this.pollsGetPoll(pollId)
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

		const poll = this.pollsGetPoll(pollId)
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
