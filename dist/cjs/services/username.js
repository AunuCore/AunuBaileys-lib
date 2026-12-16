"use strict";
// Username surface (D-1488-C) — USync username query + local
// format validation.
//
// Recorded facts this module builds on (spec fragment
// spec/catalog-fragments/p2-voip.md, written before this code): the
// USync pattern already implemented in src/services/contacts.ts —
// an iq 'get' to the server in the 'usync' namespace whose <usync>
// child carries context="interactive" mode="query" sid last="true"
// index="0", a <query> holding one element named for the protocol,
// and a <list> of <user jid> elements; the reply carries
// <usync><list> of <user> entries; one query holds at most 256
// users.
//
// PARTIAL honesty: the protocol element for this surface follows
// the recorded naming pattern (<status/>, <contact/> -> <username/>);
// it is a pattern derivation, not a verified wire capture, and the
// fragment says so. NOT recorded at all: the stanza that SETS or
// claims a username, and the server's exact username format rules.
// setUsername therefore throws a structured
// 'username/deferred-wire-shape', and validateUsernameFormat is a
// LOCAL structural guard that claims no server rule.
//
// All state lives in class instances (no module singleton). Every
// malformed input is rejected at the boundary with a structured
// KernelError whose code starts with 'username/' (or the shared
// iq/service codes of the tree pattern it rides on).
Object.defineProperty(exports, "__esModule", { value: true });
exports.UsernameService = exports.parseUsernameList = exports.buildUsernameQueryNode = exports.isUsernameFormatValid = exports.validateUsernameFormat = exports.USERNAME_MAX_LENGTH = exports.MAX_USERNAME_QUERY_USERS = void 0;
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../kernel/errors.js");
const thenable_js_1 = require("../kernel/thenable.js");
const iq_js_1 = require("./iq.js");
/** Recorded per-query user cap of the tree USync pattern. */
exports.MAX_USERNAME_QUERY_USERS = 256;
/** Local structural length cap for a username (not a recorded server rule). */
exports.USERNAME_MAX_LENGTH = 64;
const USERNAME_LOCAL_CHARS = /^[A-Za-z0-9._-]+$/;
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`username/${code}`, message, context);
};
/**
 * Validate a username against the LOCAL structural guard: a string
 * that, once trimmed, is non-empty, at most USERNAME_MAX_LENGTH
 * characters, and made only of letters, digits, '.', '_' and '-'
 * (which excludes whitespace, '@' and control characters). This is
 * a caller-side sanity guard — the server's exact rules (minimum
 * length, case handling, availability) are not recorded in this
 * tree and stay DEFERRED.
 */
const validateUsernameFormat = (username) => {
    if (typeof username !== 'string') {
        fail('invalid-format', 'a username must be a string', { reason: 'not-a-string' });
    }
    const trimmed = username.trim();
    if (trimmed.length === 0) {
        fail('invalid-format', 'a username must not be empty', { reason: 'empty' });
    }
    if (trimmed.length > exports.USERNAME_MAX_LENGTH) {
        fail('invalid-format', `a username is at most ${exports.USERNAME_MAX_LENGTH} characters under the local guard`, {
            reason: 'too-long',
            length: trimmed.length
        });
    }
    if (!USERNAME_LOCAL_CHARS.test(trimmed)) {
        fail('invalid-format', 'a username may only contain letters, digits, ".", "_" and "-" under the local guard', {
            reason: 'bad-characters'
        });
    }
    return { username: trimmed, ruleset: 'local' };
};
exports.validateUsernameFormat = validateUsernameFormat;
/** True when a value passes the local structural guard; never throws. */
const isUsernameFormatValid = (username) => {
    try {
        (0, exports.validateUsernameFormat)(username);
        return true;
    }
    catch {
        return false;
    }
};
exports.isUsernameFormatValid = isUsernameFormatValid;
const reqJid = (value, what) => {
    if (typeof value !== 'string' || value.length === 0) {
        fail('invalid-input', `${what} must be a non-empty string`, { what });
    }
    return value;
};
const reqJids = (value) => {
    if (!Array.isArray(value) || value.length === 0) {
        fail('invalid-input', 'a username query needs a non-empty array of user jids');
    }
    return value.map((entry, index) => reqJid(entry, `username query jid at index ${index}`));
};
/**
 * Build one USync username query iq node for at most
 * MAX_USERNAME_QUERY_USERS jids, following the recorded contacts
 * pattern byte-for-byte in structure. The session facade fills the
 * iq 'id' attribute on send, exactly as with the sibling services.
 */
const buildUsernameQueryNode = (jids, options = {}) => {
    // HB-997: a null/non-object options used to deref raw below
    // (the default only covers undefined) and escape as a
    // TypeError without a code, against this module's header
    // promise. Snapshot the sid exactly once while guarding.
    if (typeof options !== 'object' || options === null) {
        fail('invalid-input', 'username query options must be an object when provided');
    }
    const sidOption = options.sid;
    const users = reqJids(jids);
    if (users.length > exports.MAX_USERNAME_QUERY_USERS) {
        fail('too-many-users', `one usync username query carries at most ${exports.MAX_USERNAME_QUERY_USERS} users, got ${users.length}`, {
            count: users.length
        });
    }
    const sid = sidOption !== undefined ? reqJid(sidOption, 'username query sid') : (0, node_crypto_1.randomBytes)(8).toString('hex');
    return {
        tag: 'iq',
        attrs: { to: iq_js_1.SERVER_JID, type: 'get', xmlns: 'usync' },
        content: [
            {
                tag: 'usync',
                attrs: { context: 'interactive', mode: 'query', sid, last: 'true', index: '0' },
                content: [
                    { tag: 'query', attrs: {}, content: [{ tag: 'username', attrs: {} }] },
                    { tag: 'list', attrs: {}, content: users.map((jid) => ({ tag: 'user', attrs: { jid } })) }
                ]
            }
        ]
    };
};
exports.buildUsernameQueryNode = buildUsernameQueryNode;
/**
 * Parse the <list> of a USync username reply into per-user results,
 * following the recorded reply pattern: each <user> names its jid
 * and carries the protocol element as a child whose text is the
 * value. A user entry without a jid names nobody and is skipped; a
 * user without a <username> child yields username: null — nothing
 * is fabricated for it.
 */
const parseUsernameList = (listNode) => {
    if (!listNode || typeof listNode !== 'object' || listNode.tag !== 'list') {
        fail('invalid-response', 'a usync username response must carry a list node');
    }
    const results = [];
    // HB-591 add. 9: dedup first-wins. A duplicated <user> entry
    // used to survive parsing, and the two consumers then answered
    // contradictorily from the same reply — queryUsernames' Map
    // kept the LAST entry, queryUsername's find kept the FIRST.
    const seen = new Set();
    for (const user of (0, iq_js_1.childrenNamed)(listNode, 'user')) {
        const jid = (0, iq_js_1.attrOf)(user, 'jid');
        if (!jid || seen.has(jid)) {
            continue;
        }
        seen.add(jid);
        const usernameNode = (0, iq_js_1.childOf)(user, 'username');
        const text = usernameNode ? (0, iq_js_1.textOf)(usernameNode) : undefined;
        results.push({ jid, username: text !== undefined && text.length > 0 ? text : null });
    }
    return results;
};
exports.parseUsernameList = parseUsernameList;
class UsernameService {
    port;
    name = 'username';
    sidGenerator;
    // HB-631 addendum 11: the send-only services carried no
    // dispose latch — a disposed service kept querying. The
    // latch refuses every public surface after dispose;
    // start() clears it (the chats shape).
    disposedFlag = false;
    constructor(port, options = {}) {
        this.port = port;
        if (!port || typeof port !== 'object' || typeof port.query !== 'function') {
            fail('invalid-port', 'UsernameService requires a session port with a query function');
        }
        // HB-997: a null/non-object options, or a non-function
        // sidGenerator, used to be stored verbatim and surface as a
        // raw TypeError without a code on first use. Snapshot and
        // validate at the boundary, per the module header.
        if (typeof options !== 'object' || options === null) {
            fail('invalid-input', 'UsernameService options must be an object when provided');
        }
        const sidGenerator = options.sidGenerator;
        if (sidGenerator !== undefined && typeof sidGenerator !== 'function') {
            fail('invalid-input', 'UsernameService sidGenerator must be a function when provided');
        }
        this.sidGenerator = sidGenerator;
    }
    start() {
        this.disposedFlag = false;
    }
    dispose() {
        this.disposedFlag = true;
    }
    assertLive() {
        if (this.disposedFlag) {
            throw new errors_js_1.KernelError('service/disposed', 'the username service has been disposed', {});
        }
    }
    /**
     * Look up the usernames of one or more users over USync. Lists
     * larger than the recorded 256-user query cap are sent as
     * successive batches and merged, so no requested user is
     * silently left unchecked.
     */
    async queryUsernames(jids) {
        this.assertLive();
        const users = reqJids(jids);
        const results = await this.queryUsernamesRaw(users);
        // Per-jid accounting (HB-591 addendum 4): every requested
        // user the reply did not answer is accounted for with an
        // explicit username: null entry, in request order — a user
        // the server omitted must not vanish silently, and a foreign
        // entry in the reply must never be attributed to them.
        const answered = new Map(results.map((entry) => [entry.jid, entry]));
        return users.map((jid) => answered.get(jid) ?? { jid, username: null });
    }
    /** The reply's entries exactly as parsed, with no per-jid accounting applied. */
    async queryUsernamesRaw(users) {
        const results = [];
        for (let offset = 0; offset < users.length; offset += exports.MAX_USERNAME_QUERY_USERS) {
            const batch = users.slice(offset, offset + exports.MAX_USERNAME_QUERY_USERS);
            // HB-997: a sidGenerator that throws when called is a
            // host failure like any other boundary input — wrap it
            // structured instead of letting it escape raw.
            let sid;
            if (this.sidGenerator) {
                try {
                    sid = this.sidGenerator();
                }
                catch (error) {
                    fail('sid-generator-failed', 'the username sid generator threw when called', {
                        reason: error instanceof Error ? error.message : String(error)
                    });
                }
            }
            const node = (0, exports.buildUsernameQueryNode)(batch, {
                ...(sid !== undefined ? { sid } : {})
            });
            // Send the prebuilt node through the port so the golden
            // node shape is exactly what leaves; validate the reply
            // with the same guards the IqClient pattern applies.
            const result = await (0, thenable_js_1.adoptThenable)(this.port.query(node));
            (0, iq_js_1.requireIqResult)(result, 'usync:username');
            const usyncNode = (0, iq_js_1.childOf)(result, 'usync');
            const listNode = (0, iq_js_1.childOf)(usyncNode, 'list');
            if (!listNode) {
                throw new errors_js_1.KernelError('service/invalid-response', 'usync username response carried no list node', {});
            }
            results.push(...(0, exports.parseUsernameList)(listNode));
        }
        return results;
    }
    /** Look up one user's username; undefined when the reply carried no entry for it. */
    async queryUsername(jid) {
        this.assertLive();
        const target = reqJid(jid, 'username query jid');
        // The RAW reply entries, not the accounted list (HB-591
        // addendum 4): the old `?? results[0]` fallback returned a
        // foreign user's entry for an unanswered target, and the
        // accounted list's synthesized null entry would masquerade
        // as an answer — an unanswered target is undefined here,
        // exactly as documented.
        const results = await this.queryUsernamesRaw([target]);
        return results.find((entry) => entry.jid === target);
    }
    /**
     * DEFERRED: the stanza that sets or claims a username is not
     * recorded in this tree, so nothing is fabricated here. The
     * candidate value is still run through the local format guard
     * first, so callers get format feedback today.
     */
    async setUsername(username) {
        this.assertLive();
        (0, exports.validateUsernameFormat)(username);
        throw new errors_js_1.KernelError('username/deferred-wire-shape', 'the wire shape for setting a username is not recorded in this tree, so no stanza is fabricated for it', { surface: 'username-set' });
    }
}
exports.UsernameService = UsernameService;
//# sourceMappingURL=username.js.map