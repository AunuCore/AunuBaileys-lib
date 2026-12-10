"use strict";
// PollManager: poll creation, vote aggregation and encrypted-vote
// decryption, built on MessagesService.
//
// Protocol facts this module relies on (maintained message-schema facts):
// - A vote selects options by the SHA-256 of the option name; the
//   creation encoder stamps the same hash next to each option name.
// - The latest vote per voter replaces that voter's previous vote.
// - An encrypted vote (the poll-update shape's enc value) decrypts as:
//   sign = utf8(pollMsgId) | utf8(pollCreatorJid) | utf8(voterJid) |
//          utf8('Poll Vote') | 0x01
//   key0 = HMAC-SHA256(key = 32 zero bytes, data = pollEncKey)
//   decKey = HMAC-SHA256(key = key0, data = sign)
//   aad = utf8(pollMsgId + '\u0000' + voterJid)
//   plaintext = AES-256-GCM decrypt(encPayload, decKey, encIv, aad),
//   where the GCM tag is the last 16 bytes of encPayload; the plaintext
//   is a vote message whose repeated field 1 carries the selected option
//   hashes as raw bytes.
// - pollEncKey is the creation message's encKey field, which this layer
//   keeps identical to the messageSecret stamped by the shared builder.
Object.defineProperty(exports, "__esModule", { value: true });
exports.PollManager = exports.sha256HexOf = void 0;
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../kernel/errors.js");
const proto_js_1 = require("../kernel/session/proto.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const MAX_POLLS = 1_000;
const MAX_VOTERS_PER_POLL = 10_000;
const GCM_TAG_LENGTH = 16;
const sha256HexOf = (text) => (0, node_crypto_1.createHash)('sha256').update(text, 'utf8').digest('hex');
exports.sha256HexOf = sha256HexOf;
const hmacSha256 = (key, data) => new Uint8Array((0, node_crypto_1.createHmac)('sha256', key).update(data).digest());
const utf8 = (text) => new TextEncoder().encode(text);
class PollManager {
    /** Encrypted votes that arrived for a known poll but failed to decrypt; observable, never silent. */
    failedVoteCount = 0;
    messages;
    polls = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_POLLS });
    constructor(messages) {
        // HB-828: refuse a missing messages service at construction
        // with a structured error instead of throwing a raw
        // TypeError while wiring the content hook.
        if (!messages || typeof messages !== 'object') {
            throw new errors_js_1.KernelError('service/invalid-request', 'PollManager requires a messages service', {});
        }
        this.messages = messages;
        const previous = messages.onContent;
        messages.onContent = (info) => {
            previous?.(info);
            this.handleContent(info);
        };
    }
    /** Create a poll through MessagesService.send and record it locally. Returns the stored poll. */
    async createPoll(chatId, name, options, opts = {}) {
        if (typeof name !== 'string' || name.length === 0) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'createPoll requires a non-empty poll name');
        }
        if (!Array.isArray(options) || options.length === 0) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'createPoll requires a non-empty options array');
        }
        const secret = opts.messageSecret ?? new Uint8Array((0, node_crypto_1.randomBytes)(32));
        if (secret.length !== 32) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'a poll message secret must be 32 bytes', { length: secret.length });
        }
        const sent = await this.messages.send(chatId, {
            pollCreation: {
                name,
                options: [...options],
                encKey: secret,
                ...(opts.selectableCount !== undefined ? { selectableCount: opts.selectableCount } : {})
            }
        }, {
            messageSecret: secret,
            ...(opts.groupMembers !== undefined ? { groupMembers: opts.groupMembers } : {}),
            ...(opts.groupPeerBundles !== undefined ? { groupPeerBundles: opts.groupPeerBundles } : {})
        });
        const poll = {
            id: sent.id,
            chatId,
            name,
            options: [...options],
            optionHashes: options.map((option) => (0, exports.sha256HexOf)(option)),
            secret,
            votes: new bounded_map_js_1.BoundedMap({ maxEntries: MAX_VOTERS_PER_POLL }),
            voters: []
        };
        if (opts.creatorJid !== undefined) {
            poll.creatorJid = opts.creatorJid;
        }
        this.polls.set(poll.id, poll);
        return poll;
    }
    /** Register a poll created elsewhere (e.g. received from a peer) so its votes can aggregate. */
    registerPoll(poll) {
        // HB-950: nothing was validated here — a non-array options
        // (or a non-string element, or a missing poll) surfaced as a
        // raw TypeError out of .map / the hash, and a wrong-typed
        // optionHashes was stored verbatim and poisoned every later
        // getResults() with another raw TypeError. Validate the
        // whole shape at the boundary, the ingestDecodedVote shape.
        if (!poll || typeof poll !== 'object') {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll requires a poll object');
        }
        for (const field of ['id', 'chatId', 'name']) {
            if (typeof poll[field] !== 'string' || poll[field].length === 0) {
                throw new errors_js_1.KernelError('messages/invalid-poll', `registerPoll requires a non-empty string ${field}`);
            }
        }
        if (!Array.isArray(poll.options) || poll.options.length === 0) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll requires a non-empty options array');
        }
        for (const option of poll.options) {
            if (typeof option !== 'string' || option.length === 0) {
                throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll options must be non-empty strings');
            }
        }
        if (poll.optionHashes !== undefined) {
            if (!Array.isArray(poll.optionHashes) || poll.optionHashes.length !== poll.options.length) {
                throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll optionHashes must be an array with one hash per option');
            }
            for (const hash of poll.optionHashes) {
                if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/i.test(hash)) {
                    throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll optionHashes must be 64-character hex strings');
                }
            }
        }
        const stored = {
            ...poll,
            optionHashes: poll.optionHashes ?? poll.options.map((option) => (0, exports.sha256HexOf)(option)),
            votes: new bounded_map_js_1.BoundedMap({ maxEntries: MAX_VOTERS_PER_POLL }),
            voters: []
        };
        this.polls.set(stored.id, stored);
        return stored;
    }
    getPoll(pollId) {
        return this.polls.get(pollId);
    }
    /**
     * Ingest one already-decoded vote. The voter's latest selection
     * replaces any previous one. Hashes that match no option are kept in
     * the voter's selection and surface in the results' unknown bucket.
     */
    ingestDecodedVote(input) {
        if (!input || typeof input.pollId !== 'string' || typeof input.voter !== 'string' || !Array.isArray(input.selectedHashes)) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'ingestDecodedVote requires pollId, voter and a selectedHashes array');
        }
        for (const hash of input.selectedHashes) {
            if (typeof hash !== 'string') {
                throw new errors_js_1.KernelError('messages/invalid-vote', 'every selected hash must be a string');
            }
        }
        const poll = this.polls.get(input.pollId);
        if (poll === undefined) {
            throw new errors_js_1.KernelError('messages/poll-not-found', `no poll is recorded under id "${input.pollId}"`, { pollId: input.pollId });
        }
        if (poll.votes.get(input.voter) === undefined && !poll.voters.includes(input.voter)) {
            // The voter list is the aggregation walk's authority, so it
            // must stay within the same bound as the votes map: a new
            // voter past the cap evicts the oldest voter (and their
            // vote) instead of growing the list without limit.
            if (poll.voters.length >= MAX_VOTERS_PER_POLL) {
                const evicted = poll.voters.shift();
                if (evicted !== undefined) {
                    poll.votes.delete(evicted);
                }
            }
            poll.voters.push(input.voter);
        }
        poll.votes.set(input.voter, [...input.selectedHashes]);
    }
    /**
     * Ergonomic counterpart of ingestDecodedVote: the caller names the
     * selected OPTIONS and this layer maps each name to the SHA-256 hash
     * the wire votes by. Composes only recorded operations of this
     * module (the option-hash derivation and ingestDecodedVote). An
     * option name the poll does not carry is refused structurally —
     * hashing it anyway would file the vote silently into the results'
     * unknown bucket. Duplicate names collapse to one selection, so a
     * repeated name can never count twice in getResults.
     */
    ingestVoteByOptions(input) {
        if (!input || typeof input !== 'object') {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'ingestVoteByOptions requires pollId, voter and a selectedOptions array');
        }
        const poll = this.pollOf(input.pollId);
        const selectedHashes = this.hashesForOptions(poll, input.selectedOptions);
        this.ingestDecodedVote({ pollId: poll.id, voter: input.voter, selectedHashes });
    }
    getResults(pollId) {
        const poll = this.polls.get(pollId);
        if (poll === undefined) {
            return undefined;
        }
        // An option literally named '__proto__' assigned onto a plain
        // object is swallowed by the prototype setter (HB-654 /
        // SCAN-M2): the option vanished from the counts — and its
        // votes with it — without any error. It is therefore stored
        // as an own data property, which shadows the accessor; every
        // other option name is an ordinary key. (A null-prototype
        // object would also work but changes the result's shape for
        // every consumer; the guarded key keeps counts a plain
        // record.)
        const counts = {};
        const setCount = (option, value) => {
            if (option === '__proto__') {
                Object.defineProperty(counts, option, { value, writable: true, enumerable: true, configurable: true });
            }
            else {
                counts[option] = value;
            }
        };
        for (const option of poll.options) {
            setCount(option, 0);
        }
        let unknown = 0;
        let totalVoters = 0;
        for (const voter of poll.voters) {
            const selection = poll.votes.get(voter);
            if (selection === undefined) {
                // Evicted by the voter bound; no longer counted.
                continue;
            }
            totalVoters += 1;
            for (const hash of selection) {
                const index = poll.optionHashes.indexOf(hash.toLowerCase());
                if (index >= 0) {
                    const option = poll.options[index];
                    setCount(option, (counts[option] ?? 0) + 1);
                }
                else {
                    unknown += 1;
                }
            }
        }
        return { pollId, counts, totalVoters, unknown };
    }
    /**
     * Decrypt one encrypted vote for a recorded poll. Returns the selected
     * option hashes as hex strings. Every step follows the derivation
     * recorded at the top of this file; a GCM failure is a structured
     * error, never an empty selection.
     */
    decryptVote(enc, pollId, voterJid, pollCreatorJid) {
        const poll = this.polls.get(pollId);
        if (poll === undefined) {
            throw new errors_js_1.KernelError('messages/poll-not-found', `no poll is recorded under id "${pollId}"`, { pollId });
        }
        if (poll.secret === undefined) {
            throw new errors_js_1.KernelError('messages/poll-secret-missing', `poll "${pollId}" has no encKey on record, so its votes cannot be decrypted`, {
                pollId
            });
        }
        const creator = pollCreatorJid ?? poll.creatorJid;
        if (creator === undefined) {
            throw new errors_js_1.KernelError('messages/poll-creator-missing', 'decrypting a poll vote needs the poll creator JID', { pollId });
        }
        if (!(enc.encPayload instanceof Uint8Array) || enc.encPayload.length <= GCM_TAG_LENGTH || !(enc.encIv instanceof Uint8Array) || enc.encIv.length === 0) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'an encrypted vote needs a payload longer than its GCM tag and a non-empty IV');
        }
        const sign = joinChunks([utf8(pollId), utf8(creator), utf8(voterJid), utf8('Poll Vote'), new Uint8Array([1])]);
        const key0 = hmacSha256(new Uint8Array(32), poll.secret);
        const decKey = hmacSha256(key0, sign);
        const aad = utf8(`${pollId}\u0000${voterJid}`);
        let plaintext;
        try {
            const decipher = (0, node_crypto_1.createDecipheriv)('aes-256-gcm', Buffer.from(decKey), Buffer.from(enc.encIv));
            decipher.setAAD(Buffer.from(aad));
            decipher.setAuthTag(Buffer.from(enc.encPayload.subarray(enc.encPayload.length - GCM_TAG_LENGTH)));
            plaintext = Buffer.concat([
                decipher.update(Buffer.from(enc.encPayload.subarray(0, enc.encPayload.length - GCM_TAG_LENGTH))),
                decipher.final()
            ]);
        }
        catch (err) {
            throw new errors_js_1.KernelError('messages/poll-decrypt-failed', `poll vote decryption failed: ${err instanceof Error ? err.message : String(err)}`, {
                pollId
            });
        }
        const fields = (0, proto_js_1.readProtoFields)(new Uint8Array(plaintext));
        return fields
            .filter((field) => field.field === 1 && field.bytes !== undefined)
            .map((field) => Buffer.from(field.bytes).toString('hex'));
    }
    /** Encrypt a vote exactly as the decryption side expects — the mirror used by tests and by senders of votes. */
    encryptVote(selectedHashes, pollId, voterJid, pollCreatorJid, encKey) {
        const sign = joinChunks([utf8(pollId), utf8(pollCreatorJid), utf8(voterJid), utf8('Poll Vote'), new Uint8Array([1])]);
        const key0 = hmacSha256(new Uint8Array(32), encKey);
        const encKeyDerived = hmacSha256(key0, sign);
        const aad = utf8(`${pollId}\u0000${voterJid}`);
        const voteMessage = buildVoteMessage(selectedHashes);
        const encIv = new Uint8Array((0, node_crypto_1.randomBytes)(12));
        const cipher = (0, node_crypto_1.createCipheriv)('aes-256-gcm', Buffer.from(encKeyDerived), Buffer.from(encIv));
        cipher.setAAD(Buffer.from(aad));
        const body = Buffer.concat([cipher.update(Buffer.from(voteMessage)), cipher.final()]);
        const tag = cipher.getAuthTag();
        return { encPayload: new Uint8Array(Buffer.concat([body, tag])), encIv };
    }
    /**
     * Ergonomic counterpart of encryptVote: the caller names the poll,
     * the voter and the selected OPTIONS, and this layer supplies the
     * poll's recorded encKey and creator JID and maps each option name
     * to its SHA-256 hash — the three facts a host otherwise has to
     * pull out of the stored poll and assemble in the right positional
     * order by hand. The encryption itself is encryptVote unchanged.
     */
    encryptVoteForPoll(pollId, voterJid, selectedOptions) {
        const poll = this.pollOf(pollId);
        if (typeof voterJid !== 'string' || voterJid.length === 0) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'encryptVoteForPoll requires the voter JID as a non-empty string');
        }
        if (poll.secret === undefined) {
            throw new errors_js_1.KernelError('messages/poll-secret-missing', `poll "${poll.id}" has no encKey on record, so its votes cannot be encrypted`, {
                pollId: poll.id
            });
        }
        if (poll.creatorJid === undefined) {
            throw new errors_js_1.KernelError('messages/poll-creator-missing', 'encrypting a poll vote for a recorded poll needs its creator JID on record', {
                pollId: poll.id
            });
        }
        const selectedHashes = this.hashesForOptions(poll, selectedOptions);
        return this.encryptVote(selectedHashes, poll.id, voterJid, poll.creatorJid, poll.secret);
    }
    /** The recorded poll under an id, with the boundary guards shared by the name-based vote helpers. */
    pollOf(pollId) {
        if (typeof pollId !== 'string' || pollId.length === 0) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'a poll id must be a non-empty string');
        }
        const poll = this.polls.get(pollId);
        if (poll === undefined) {
            throw new errors_js_1.KernelError('messages/poll-not-found', `no poll is recorded under id "${pollId}"`, { pollId });
        }
        return poll;
    }
    /** Map selected option NAMES to their recorded hashes; unknown or malformed names are structured refusals, duplicates collapse. */
    hashesForOptions(poll, selectedOptions) {
        if (!Array.isArray(selectedOptions)) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'selectedOptions must be an array of option names');
        }
        const hashes = [];
        for (const option of selectedOptions) {
            if (typeof option !== 'string' || option.length === 0) {
                throw new errors_js_1.KernelError('messages/invalid-vote', 'every selected option must be a non-empty option name');
            }
            const index = poll.options.indexOf(option);
            if (index < 0) {
                throw new errors_js_1.KernelError('messages/invalid-vote', `poll "${poll.id}" has no option named "${option}"`, {
                    pollId: poll.id,
                    option: option
                });
            }
            const hash = poll.optionHashes[index];
            if (!hashes.includes(hash)) {
                hashes.push(hash);
            }
        }
        return hashes;
    }
    handleContent(info) {
        const content = info.parsed.content;
        if (!('pollVote' in content)) {
            return;
        }
        const vote = content.pollVote;
        const pollId = vote.pollKey.id;
        const poll = this.polls.get(pollId);
        if (poll === undefined || poll.secret === undefined) {
            return;
        }
        // A vote only counts for the chat the poll belongs to
        // (HB-606): the vote's own poll key names the chat it votes
        // in, and it must be the poll's chat. A vote whose key names
        // a different chat (e.g. a DM chat carrying a group poll's
        // id) is ignored exactly like a vote for an unknown poll —
        // without this check, anyone holding the poll's encKey could
        // vote into the poll from outside its chat.
        if (vote.pollKey.chat !== poll.chatId) {
            return;
        }
        try {
            const hashes = this.decryptVote({ encPayload: vote.encPayload, encIv: vote.encIv }, pollId, info.message.from, poll.creatorJid);
            this.ingestDecodedVote({ pollId, voter: info.message.from, selectedHashes: hashes });
        }
        catch {
            this.failedVoteCount += 1;
        }
    }
}
exports.PollManager = PollManager;
const buildVoteMessage = (selectedHashes) => {
    const chunks = [];
    for (const hash of selectedHashes) {
        const bytes = Buffer.from(hash, 'hex');
        if (bytes.length !== 32) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'selected option hashes must be 64 hex characters (32 bytes)', { hash });
        }
        // field 1, wire type 2
        chunks.push(new Uint8Array([0x0a, bytes.length]), new Uint8Array(bytes));
    }
    let total = 0;
    for (const chunk of chunks) {
        total += chunk.length;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out;
};
const joinChunks = (chunks) => {
    let total = 0;
    for (const chunk of chunks) {
        total += chunk.length;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out;
};
//# sourceMappingURL=poll.js.map