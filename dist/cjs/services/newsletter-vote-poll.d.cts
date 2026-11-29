export interface NewsletterPollVoteInput {
    /** Identity of the poll message being voted on: its server id and/or its message id. */
    serverId?: string;
    id?: string;
    /** Selected option names: a non-empty list of non-empty strings. */
    options: string[];
}
/** The validated vote the port receives (this tree's own contract, not a wire shape). */
export interface NewsletterPollVote {
    jid: string;
    serverId?: string;
    id?: string;
    options: string[];
}
/** Port result: the port may acknowledge with an object; anything else is malformed. */
export interface NewsletterVotePortResult {
    acknowledged?: boolean;
}
/** Send port: the caller wires whatever transport the vote eventually rides. */
export type NewsletterVotePort = (vote: NewsletterPollVote) => Promise<NewsletterVotePortResult | void>;
export interface NewsletterVoteReceipt {
    jid: string;
    serverId?: string;
    id?: string;
    options: string[];
    /** Epoch milliseconds when this module produced the local receipt. */
    sentAt: number;
}
/**
 * Newsletter poll voter with an injectable send port. One instance,
 * no module-level state. Without a port, votes refuse structurally —
 * the wire shape is not recorded in this tree.
 */
export declare class NewsletterVotePoll {
    private readonly sendVote?;
    private readonly now;
    constructor(sendVote?: NewsletterVotePort | undefined, options?: {
        now?: () => number;
    });
    /** Validate and cast one vote on a newsletter poll message. */
    vote(jid: string, input: NewsletterPollVoteInput): Promise<NewsletterVoteReceipt>;
}
//# sourceMappingURL=newsletter-vote-poll.d.ts.map