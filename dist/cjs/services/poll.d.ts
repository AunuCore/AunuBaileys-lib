import type { PeerPreKeyBundle } from '../signal/provider.js';
import { BoundedMap } from '../store/bounded-map.js';
import type { MessagesService } from './messages.js';
export interface StoredPoll {
    id: string;
    chatId: string;
    name: string;
    options: string[];
    optionHashes: string[];
    /** The poll encKey (= the creation messageSecret). Absent for polls learned from peers whose secret we do not hold. */
    secret?: Uint8Array;
    creatorJid?: string;
    votes: BoundedMap<string, string[]>;
    /** Voter JIDs in first-vote order (BoundedMap exposes no iteration, so aggregation walks this list). */
    voters: string[];
}
export interface PollResults {
    pollId: string;
    /** Vote count per option name, in creation order. */
    counts: Record<string, number>;
    totalVoters: number;
    /** Selections whose hash matches no known option. */
    unknown: number;
}
export declare const sha256HexOf: (text: string) => string;
export declare class PollManager {
    /** Encrypted votes that arrived for a known poll but failed to decrypt; observable, never silent. */
    failedVoteCount: number;
    private readonly messages;
    private readonly polls;
    constructor(messages: MessagesService);
    /** Create a poll through MessagesService.send and record it locally. Returns the stored poll. */
    createPoll(chatId: string, name: string, options: string[], opts?: {
        selectableCount?: number;
        messageSecret?: Uint8Array;
        creatorJid?: string;
        /** Group polls: members the sender-key distribution is encrypted for (see MessagesService.send). */
        groupMembers?: string[];
        groupPeerBundles?: Record<string, PeerPreKeyBundle>;
    }): Promise<StoredPoll>;
    /** Register a poll created elsewhere (e.g. received from a peer) so its votes can aggregate. */
    registerPoll(poll: Omit<StoredPoll, 'votes' | 'optionHashes' | 'voters'> & {
        optionHashes?: string[];
    }): StoredPoll;
    getPoll(pollId: string): StoredPoll | undefined;
    /**
     * Ingest one already-decoded vote. The voter's latest selection
     * replaces any previous one. Hashes that match no option are kept in
     * the voter's selection and surface in the results' unknown bucket.
     */
    ingestDecodedVote(input: {
        pollId: string;
        voter: string;
        selectedHashes: string[];
    }): void;
    getResults(pollId: string): PollResults | undefined;
    /**
     * Decrypt one encrypted vote for a recorded poll. Returns the selected
     * option hashes as hex strings. Every step follows the derivation
     * recorded at the top of this file; a GCM failure is a structured
     * error, never an empty selection.
     */
    decryptVote(enc: {
        encPayload: Uint8Array;
        encIv: Uint8Array;
    }, pollId: string, voterJid: string, pollCreatorJid?: string): string[];
    /** Encrypt a vote exactly as the decryption side expects — the mirror used by tests and by senders of votes. */
    encryptVote(selectedHashes: string[], pollId: string, voterJid: string, pollCreatorJid: string, encKey: Uint8Array): {
        encPayload: Uint8Array;
        encIv: Uint8Array;
    };
    private handleContent;
}
//# sourceMappingURL=poll.d.ts.map