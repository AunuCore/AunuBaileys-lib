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
/**
 * Observe a host thenable without orphaning either rejection
 * channel (HB-676 addendum 41): the thenable's own rejection and
 * a rejected promise RETURNED from its then() — the second used
 * to escape unhandled because the then() result was discarded,
 * and Promise.resolve(result) alone still ignores that return
 * value. The MessagesService.settleThenable pattern.
 */
const settleThenable = (result) => {
    const returned = result.then(undefined, () => { });
    if (returned !== null &&
        (typeof returned === 'object' || typeof returned === 'function') &&
        typeof returned.then === 'function') {
        void Promise.resolve(returned).then(undefined, () => { });
    }
};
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
            // Isolated chain (HB-1016 / HB-676 addendum 23): a previous
            // hook that throws synchronously or rejects asynchronously
            // must neither blind this manager nor orphan its promise.
            try {
                const result = previous?.(info);
                if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
                    const then = result.then;
                    if (typeof then === 'function') {
                        settleThenable(result);
                    }
                }
            }
            catch {
                // Previous-hook failures stay with that hook.
            }
            this.handleContent(info);
        };
    }
    /** Create a poll through MessagesService.send and record it locally. Returns the stored poll. */
    async createPoll(chatId, name, options, opts = {}) {
        // HB-950 addendum 1: a null opts (the default covers only
        // undefined), a wrong-typed creatorJid / messageSecret and
        // non-string option elements used to throw raw TypeErrors
        // or be stored verbatim — a numeric creatorJid was coerced
        // into the vote-signing string, so peer votes failed GCM
        // with no signal at send time. Validate the whole boundary.
        if (!opts || typeof opts !== 'object') {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'createPoll options must be an object when supplied');
        }
        if (typeof chatId !== 'string' || chatId.length === 0) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'createPoll requires a non-empty chat id');
        }
        if (typeof name !== 'string' || name.length === 0) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'createPoll requires a non-empty poll name');
        }
        if (!Array.isArray(options) || options.length === 0) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'createPoll requires a non-empty options array');
        }
        // HB-1004 addendum 34: snapshot the options exactly once.
        // The sent list, the stored list and the option hashes all
        // derive from this one copy — a getter-backed element used
        // to send one name and store/hash another, so votes for the
        // sent option fell into the unknown bucket.
        const optionsSnapshot = [...options];
        for (const option of optionsSnapshot) {
            if (typeof option !== 'string' || option.length === 0) {
                throw new errors_js_1.KernelError('messages/invalid-poll', 'createPoll options must be non-empty strings');
            }
        }
        const pollOptions = optionsSnapshot;
        // Snapshot each option field once, for the same reason.
        const selectableCount = opts.selectableCount;
        const suppliedSecret = opts.messageSecret;
        const creatorJid = opts.creatorJid;
        const groupMembers = opts.groupMembers;
        const groupPeerBundles = opts.groupPeerBundles;
        if (creatorJid !== undefined && (typeof creatorJid !== 'string' || creatorJid.length === 0)) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'createPoll creatorJid must be a non-empty string when supplied');
        }
        if (suppliedSecret !== undefined && (!(suppliedSecret instanceof Uint8Array) || suppliedSecret.length !== 32)) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'a poll message secret must be a 32-byte Uint8Array', {
                length: suppliedSecret instanceof Uint8Array ? suppliedSecret.length : -1
            });
        }
        // Copy the secret bytes: the stored encKey must be the key
        // that was stamped, not whatever the caller's buffer holds
        // after a later mutation.
        const secret = suppliedSecret !== undefined ? new Uint8Array(suppliedSecret) : new Uint8Array((0, node_crypto_1.randomBytes)(32));
        const sent = await this.messages.send(chatId, {
            pollCreation: {
                name,
                options: [...pollOptions],
                encKey: new Uint8Array(secret),
                ...(selectableCount !== undefined ? { selectableCount } : {})
            }
        }, {
            messageSecret: new Uint8Array(secret),
            ...(groupMembers !== undefined ? { groupMembers } : {}),
            ...(groupPeerBundles !== undefined ? { groupPeerBundles } : {})
        });
        const poll = {
            id: sent.id,
            chatId,
            name,
            options: [...pollOptions],
            optionHashes: pollOptions.map((option) => (0, exports.sha256HexOf)(option)),
            secret,
            votes: new bounded_map_js_1.BoundedMap({ maxEntries: MAX_VOTERS_PER_POLL }),
            voters: []
        };
        if (creatorJid !== undefined) {
            poll.creatorJid = creatorJid;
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
        // HB-950 addendum 1 + HB-1004 addendum 34: secret/creatorJid
        // join the validation, and every field is snapshot exactly
        // once into the stored record — a getter id used to store a
        // number under no lookup key, and the caller's options array
        // stayed aliased to the stored poll while its hashes froze.
        if (!poll || typeof poll !== 'object') {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll requires a poll object');
        }
        const record = poll;
        const id = record['id'];
        const chatId = record['chatId'];
        const name = record['name'];
        const optionsRaw = record['options'];
        const optionHashesRaw = record['optionHashes'];
        const secretRaw = record['secret'];
        const creatorJidRaw = record['creatorJid'];
        for (const [field, value] of [
            ['id', id],
            ['chatId', chatId],
            ['name', name]
        ]) {
            if (typeof value !== 'string' || value.length === 0) {
                throw new errors_js_1.KernelError('messages/invalid-poll', `registerPoll requires a non-empty string ${field}`);
            }
        }
        if (!Array.isArray(optionsRaw) || optionsRaw.length === 0) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll requires a non-empty options array');
        }
        const optionsSnapshot = [...optionsRaw];
        for (const option of optionsSnapshot) {
            if (typeof option !== 'string' || option.length === 0) {
                throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll options must be non-empty strings');
            }
        }
        const options = optionsSnapshot;
        let optionHashes;
        if (optionHashesRaw !== undefined) {
            if (!Array.isArray(optionHashesRaw) || optionHashesRaw.length !== options.length) {
                throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll optionHashes must be an array with one hash per option');
            }
            const hashesSnapshot = [...optionHashesRaw];
            for (const hash of hashesSnapshot) {
                if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/i.test(hash)) {
                    throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll optionHashes must be 64-character hex strings');
                }
            }
            optionHashes = hashesSnapshot;
        }
        else {
            optionHashes = options.map((option) => (0, exports.sha256HexOf)(option));
        }
        if (secretRaw !== undefined && (!(secretRaw instanceof Uint8Array) || secretRaw.length !== 32)) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll secret must be a 32-byte Uint8Array when supplied', {
                length: secretRaw instanceof Uint8Array ? secretRaw.length : -1
            });
        }
        if (creatorJidRaw !== undefined && (typeof creatorJidRaw !== 'string' || creatorJidRaw.length === 0)) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll creatorJid must be a non-empty string when supplied');
        }
        const stored = {
            id: id,
            chatId: chatId,
            name: name,
            options: [...options],
            optionHashes: [...optionHashes],
            ...(secretRaw !== undefined ? { secret: new Uint8Array(secretRaw) } : {}),
            ...(creatorJidRaw !== undefined ? { creatorJid: creatorJidRaw } : {}),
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
        // HB-950 addendum 1: a null enc derefed into a raw
        // TypeError, and wrong-typed voter/creator values were
        // coerced into the signing string. Guard the boundary.
        if (!enc || typeof enc !== 'object') {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'decryptVote requires an encrypted vote object');
        }
        if (typeof pollId !== 'string' || pollId.length === 0 || typeof voterJid !== 'string' || voterJid.length === 0) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'decryptVote requires a poll id and a voter JID as non-empty strings');
        }
        if (pollCreatorJid !== undefined && (typeof pollCreatorJid !== 'string' || pollCreatorJid.length === 0)) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'decryptVote pollCreatorJid must be a non-empty string when supplied');
        }
        const encPayload = enc.encPayload;
        const encIv = enc.encIv;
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
        if (!(encPayload instanceof Uint8Array) || encPayload.length <= GCM_TAG_LENGTH || !(encIv instanceof Uint8Array) || encIv.length === 0) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'an encrypted vote needs a payload longer than its GCM tag and a non-empty IV');
        }
        const sign = joinChunks([utf8(pollId), utf8(creator), utf8(voterJid), utf8('Poll Vote'), new Uint8Array([1])]);
        const key0 = hmacSha256(new Uint8Array(32), poll.secret);
        const decKey = hmacSha256(key0, sign);
        const aad = utf8(`${pollId}\u0000${voterJid}`);
        let plaintext;
        try {
            const decipher = (0, node_crypto_1.createDecipheriv)('aes-256-gcm', Buffer.from(decKey), Buffer.from(encIv));
            decipher.setAAD(Buffer.from(aad));
            decipher.setAuthTag(Buffer.from(encPayload.subarray(encPayload.length - GCM_TAG_LENGTH)));
            plaintext = Buffer.concat([
                decipher.update(Buffer.from(encPayload.subarray(0, encPayload.length - GCM_TAG_LENGTH))),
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
        // HB-950 addendum 1: a null/wrong-typed encKey went
        // straight into the HMAC and a non-array selectedHashes
        // into the vote builder — raw TypeErrors both. Guard the
        // boundary with the module's structured vote error.
        if (!Array.isArray(selectedHashes)) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'encryptVote requires a selectedHashes array');
        }
        const hashesSnapshot = [...selectedHashes];
        for (const hash of hashesSnapshot) {
            if (typeof hash !== 'string') {
                throw new errors_js_1.KernelError('messages/invalid-vote', 'every selected hash must be a string');
            }
        }
        for (const [what, value] of [
            ['pollId', pollId],
            ['voterJid', voterJid],
            ['pollCreatorJid', pollCreatorJid]
        ]) {
            if (typeof value !== 'string' || value.length === 0) {
                throw new errors_js_1.KernelError('messages/invalid-vote', `encryptVote requires ${what} as a non-empty string`);
            }
        }
        if (!(encKey instanceof Uint8Array) || encKey.length !== 32) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'encryptVote encKey must be a 32-byte Uint8Array', {
                length: encKey instanceof Uint8Array ? encKey.length : -1
            });
        }
        const sign = joinChunks([utf8(pollId), utf8(pollCreatorJid), utf8(voterJid), utf8('Poll Vote'), new Uint8Array([1])]);
        const key0 = hmacSha256(new Uint8Array(32), encKey);
        const encKeyDerived = hmacSha256(key0, sign);
        const aad = utf8(`${pollId}\u0000${voterJid}`);
        const voteMessage = buildVoteMessage(hashesSnapshot);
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