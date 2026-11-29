import type { PollCreationInput } from './message-proto.js';
import { type PollManager, type PollResults } from './poll.js';
export interface QuizPollInput {
    name: string;
    /** Option names (the recorded example calls this list `values`). */
    values: string[];
    /** The correct option name; must be one of `values` when present. */
    correctAnswer?: string;
    /** When true, results never expose voter identities. */
    hideVoter?: boolean;
    /** When true, the descriptor records that voters may add options (local metadata only). */
    canAddOption?: boolean;
}
export interface QuizPollDescriptor {
    name: string;
    values: string[];
    /** The tree-verified poll content to send for this quiz poll. */
    pollCreation: PollCreationInput;
    /** Index into `values` of the correct answer, when this is a graded quiz. Local metadata only. */
    correctAnswerIndex?: number;
    /** Local metadata only — never encoded. */
    hideVoters: boolean;
    /** Local metadata only — never encoded. */
    canAddOption: boolean;
}
/** Build the local quiz descriptor for one poll input, validating every recorded rule at the boundary. */
export declare const buildQuizPoll: (input: QuizPollInput) => QuizPollDescriptor;
export interface QuizPollResults extends PollResults {
    /** Voter identities — present only when the poll does not hide its voters. */
    voters?: string[];
    /** The correct option name for graded quizzes. */
    correctAnswer?: string;
}
export type QuizGrade = 'correct' | 'incorrect' | 'no-vote' | 'ungraded';
/**
 * Tracks quiz descriptors alongside a PollManager. Register the
 * descriptor under the sent poll's id after creating the poll
 * through the manager; results and grading then apply the
 * descriptor's rules on top of the manager's aggregation.
 */
export declare class QuizPollTracker {
    private readonly polls;
    private readonly descriptors;
    constructor(polls: PollManager);
    /** Bind a descriptor to a poll id (the id returned when the poll was created). */
    register(pollId: string, descriptor: QuizPollDescriptor): void;
    descriptorFor(pollId: string): QuizPollDescriptor | undefined;
    /**
     * Results for one poll. For a hidden-voter poll the result carries
     * counts only — voter identities are withheld even though the
     * underlying manager knows them. For a visible poll the voter list
     * is included.
     */
    getResults(pollId: string): QuizPollResults | undefined;
    /**
     * Grade one voter's current selection against the descriptor's
     * correct answer. A voter whose latest selection is exactly the
     * correct option is 'correct'; any other selection is
     * 'incorrect'; no recorded vote is 'no-vote'; a poll without a
     * correct answer is 'ungraded'.
     */
    grade(pollId: string, voter: string): QuizGrade;
}
//# sourceMappingURL=quiz-poll.d.ts.map