"use strict";
// Contact domain service.
//
// Status and on-device checks ride USync (namespace 'usync', one
// <query> element naming the protocol and one <list> of <user>
// elements carrying the per-user payload). Blocklist operations are
// plain iq in the 'blocklist' namespace. Contact book edits ride the
// app-state patcher and are therefore keys-gated.
Object.defineProperty(exports, "__esModule", { value: true });
exports.ContactsService = void 0;
const node_crypto_1 = require("node:crypto");
const jid_js_1 = require("../kernel/codec/jid.js");
const identity_js_1 = require("../identity/identity.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const proto_js_1 = require("../kernel/session/proto.js");
const tokens_js_1 = require("../kernel/codec/tokens.js");
const appstate_js_1 = require("./appstate.js");
const chats_js_1 = require("./chats.js");
const iq_js_1 = require("./iq.js");
const media_js_1 = require("./media.js");
const usync_protocols_js_1 = require("./usync-protocols.js");
// HB-1004 addenda 231/232/233: shape probes, function
// verdicts and catch-block classifications must survive a
// revoked Proxy — `Array.isArray` and `instanceof` run the
// proxy's getPrototypeOf trap, which throws a raw
// TypeError once the proxy is revoked, and typeof answers
// 'function' for a revoked callable whose bind/call then
// throws raw. A value that cannot answer its own shape
// is simply not that shape: false here lets every site's
// structured refusal speak instead of the raw throw.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
const isKernelError = (value) => {
    try {
        return value instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
const isLiveCallable = (value) => {
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
/**
 * HB-1018 addendum 13: a whitespace-only identifier names nobody,
 * yet the length-only guards below let ' ' depart as a query target,
 * a patch index and an emitted blocklist/contact entry. Identifiers
 * refuse whitespace anywhere (the chats/newsletter shape); display
 * text (a contact name) refuses only a trim-empty value, so internal
 * spaces stay legal.
 */
// HB-1018 addendum 24 / HB-982 addendum 17: control bytes and
// overlong ids name nobody either (shared predicate).
const isNonBlankId = iq_js_1.isCleanIdentifier;
/**
 * HB-1007 addendum 3: a USync answer naming a different user than
 * the one asked about is not that user's fact — status/business/
 * sidelist/feature data for 999 was returned as 6281's. A present
 * returned jid must equal the requested jid; an absent one keeps
 * the recorded fallback (the answer node is still the only user
 * the query named).
 */
/**
 * HB-1007 addendum 9: one user identity, several spellings (bare
 * number, device suffix, leading zeros) — the verbatim binding
 * above rejected every legitimate spelling but the canonical
 * one, permanently. The canonical spelling is the identity both
 * sides compare in: a bare digit string keys as its
 * phone-number address, a device suffix drops, leading zeros
 * drop. A value naming no user domain keeps its spelling, so the
 * binding still refuses it against any real answer.
 * HB-1007 addendum 12: the canonical spelling also folds
 * the hosted class — a USync answer naming the requested
 * peer in its hosted spelling compared unequal to the
 * plain request and was refused as a stranger, and the
 * blocklist dedupe split one blocked peer across its two
 * spellings (HB-795 addendum 79). Class+userpart is the
 * identity both sides compare in.
 */
const canonicalUserJid = (value) => {
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        return /^\d+$/.test(value) ? `${value.replace(/^0+(?=\d)/, '')}@s.whatsapp.net` : value;
    }
    const kind = (0, identity_js_1.classifyAddress)(value);
    if (kind !== 'user-pn' && kind !== 'user-lid') {
        return value;
    }
    const user = /^\d+$/.test(parsed.user) ? parsed.user.replace(/^0+(?=\d)/, '') : parsed.user;
    return `${user}@${(0, identity_js_1.foldedUserServer)(parsed.server)}`;
};
/**
 * HB-849 addendum 21: the single-user USync paths took the
 * canonical spelling verbatim — a group/newsletter address
 * departed as a USync <user> and its answer was accepted
 * as that user's fact, and a non-digit or 100-digit
 * userpart rode along unbound. The requested jid binds
 * like the blocklist target (addendum 17): a user-pn or
 * user-lid address whose canonical userpart is decimal
 * within the 32-digit cap; anything else names no USync
 * user and refuses before the query departs.
 */
const bindUsyncTarget = (jid, what) => {
    const canonical = canonicalUserJid(jid);
    const parsed = (0, jid_js_1.parseJid)(canonical);
    if (((0, identity_js_1.classifyAddress)(canonical) !== 'user-pn' && (0, identity_js_1.classifyAddress)(canonical) !== 'user-lid') ||
        parsed === undefined ||
        !/^(?:0|[1-9][0-9]{0,31})$/.test(parsed.user)) {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} requires a user jid`, {});
    }
    return canonical;
};
/**
 * HB-795 addendum 32: one phone number, several spellings
 * (leading zeros, formatting, a device suffix) — the
 * dedupe, the query, the answer matching and the fallback
 * each read the raw digits, so one user minted two
 * contradictory verdicts. The canonical digits drop the
 * domain/device tail, every non-digit, and the leading
 * zeros.
 */
const canonicalPhoneDigits = (value) => (value.split('@')[0]?.split(':')[0] ?? '').replace(/\D/g, '').replace(/^0+(?=\d)/, '');
/**
 * HB-849 addendum 25: the WIRE contact text of an
 * onWhatsApp answer takes the phone-format alphabet
 * before its digits earn any credit — mining digits
 * out of 'x628111y' credited the requested number
 * 628111 with a verdict the entry never stated (the
 * host-input side of canonicalPhoneDigits is the
 * recorded design, HB-591 addendum 5; only the wire
 * facet is bound here). The judgement mirrors
 * barePhonePnAddressOf: an optional leading '+', then
 * digits with space/dot/dash/parenthesis grouping; a
 * letter anywhere refuses the text.
 */
const wireContactDigits = (value) => {
    if (value === undefined || value.length > iq_js_1.MAX_IDENTIFIER_LENGTH || !/^\+?[0-9(][0-9 .()-]*$/.test(value)) {
        return '';
    }
    const digits = value.replace(/\D/g, '').replace(/^0+(?=\d)/, '');
    return /^(?:0|[1-9][0-9]{0,31})$/.test(digits) ? digits : '';
};
/**
 * HB-795 addendum 32: a picture target departs in
 * canonical spelling — a bare digit string keys as its
 * phone-number address, a device suffix and leading
 * zeros drop (per hyphen segment for group ids), and a
 * target outside the user/group/newsletter domains, or
 * with a non-digit userpart, names no picture owner.
 */
const canonicalPictureTarget = (value) => {
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        if (/^\d+$/.test(value)) {
            // HB-849 addendum 18: the bare branch skipped the
            // 32-digit cap the parsed branch below enforces,
            // so a 100-digit bare target departed as a ghost
            // picture owner. The stripped spelling takes the
            // same cap.
            const user = value.replace(/^0+(?=\d)/, '');
            if (/^(?:0|[1-9][0-9]{0,31})$/.test(user)) {
                return `${user}@s.whatsapp.net`;
            }
        }
        throw new errors_js_1.KernelError('service/invalid-request', 'profilePictureUrl requires a user, group or newsletter jid', {});
    }
    const kind = (0, identity_js_1.classifyAddress)(value);
    const segments = parsed.user.split('-').map((segment) => (/^\d+$/.test(segment) ? segment.replace(/^0+(?=\d)/, '') : segment));
    // HB-849 addendum 22: a group userpart is one or two
    // hyphen-joined decimal segments (the legacy
    // creator-timestamp form) — a three-segment target
    // departed as a ghost picture owner while every sibling
    // group-id gate refused it. The segment count binds
    // like the group choke point.
    if ((kind !== 'user-pn' && kind !== 'user-lid' && kind !== 'group' && kind !== 'newsletter') ||
        segments.some((segment) => !/^(?:0|[1-9][0-9]{0,31})$/.test(segment)) ||
        segments.length > (kind === 'group' ? 2 : 1)) {
        throw new errors_js_1.KernelError('service/invalid-request', 'profilePictureUrl requires a user, group or newsletter jid', {});
    }
    return `${segments.join('-')}@${parsed.server}`;
};
/**
 * HB-1007 addendum 9: pick the answer that names the requested
 * user (in canonical spelling) instead of trusting the first
 * <user> whatever it names — a stranger listed first shadowed
 * the requested user's own entry behind it. An answer carrying
 * no jid at all keeps the recorded fallback (the only user the
 * query named); a list naming only strangers is refused.
 */
const selectReturnedUser = (list, jid, operation) => {
    const requested = canonicalUserJid(jid);
    let fallback;
    let firstNamed;
    // HB-982 addendum 80: the child cap counted raw
    // <user> entries before the requested-user filter,
    // so 256 strangers shadowed the requested user's
    // own entry behind them and the binding refused a
    // usable answer. The scan runs under an examined
    // budget; the match returns at once.
    let usersExamined = 0;
    for (const { tag: userTag, node: user } of (0, iq_js_1.iterateChildren)(list)) {
        // HB-982 addendum 111: every child examined spends
        // the budget — junk-tag children used to be free.
        usersExamined += 1;
        if (usersExamined > MAX_USYNC_USERS * 32) {
            break;
        }
        if (userTag !== 'user') {
            continue;
        }
        const returnedJid = (0, iq_js_1.attrOf)(user, 'jid');
        if (returnedJid === undefined) {
            fallback ??= user;
            continue;
        }
        firstNamed ??= returnedJid;
        if (canonicalUserJid(returnedJid) === requested) {
            return user;
        }
    }
    if (fallback !== undefined && firstNamed === undefined) {
        return fallback;
    }
    if (firstNamed !== undefined) {
        throw new errors_js_1.KernelError('service/invalid-response', `usync ${operation} response named a different user than requested`, {
            requested: jid,
            received: firstNamed
        });
    }
    return fallback;
};
const reqNonBlankId = (value, message) => {
    if (!isNonBlankId(value)) {
        throw new errors_js_1.KernelError('service/invalid-request', message, {});
    }
    return value;
};
const MAX_CONTACT_NAME_LENGTH = 4096;
/**
 * HB-1018 addendum 99: the display-text alphabet the
 * group parser enforces (addendum 96) — contact names
 * and status text refuse C0/DEL/C1 controls (tab/
 * newline/carriage-return stay legal formatting) and
 * the bidi embedding/override and isolate controls.
 */
const DISPLAY_TEXT_FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const reqNonBlank = (value, message) => {
    // HB-1018 addendum 74: a lone surrogate is not a contact
    // name — it rode into the patch and the emit verbatim.
    // HB-982 addendum 73: no length cap stood beside it — a
    // 100k name rode into the patch and the emit whole.
    if (typeof value !== 'string' ||
        value.length > MAX_CONTACT_NAME_LENGTH ||
        value.trim().length === 0 ||
        (0, safe_render_js_1.hasLoneSurrogate)(value) ||
        DISPLAY_TEXT_FORBIDDEN.test(value)) {
        throw new errors_js_1.KernelError('service/invalid-request', message, {});
    }
    return value;
};
/**
 * HB-1019 addendum 1: the status `t` stamp is epoch seconds. Only a
 * plain non-negative decimal integer inside the Date range states
 * one — Number() also accepted hex ('0x10'), fractions ('1.5'),
 * exponents ('1e308') and padded text, and a huge digit string
 * clamped through sanitizeInt into an Invalid Date the host then
 * blew up on. Anything else omits setAt instead of fabricating it.
 */
const MAX_EPOCH_SECONDS = 8_640_000_000_000;
const statusSetAt = (t) => {
    if (t === undefined || !/^\d+$/.test(t)) {
        return undefined;
    }
    const seconds = Number(t);
    return Number.isSafeInteger(seconds) && seconds <= MAX_EPOCH_SECONDS ? new Date(seconds * 1000) : undefined;
};
const MAX_USYNC_USERS = 256;
/** HB-982 addendum 80: longest status text surfaced — overlong text reads as no status, like other display text. */
const MAX_STATUS_TEXT_LENGTH = 4096;
/** HB-982 addendum 80: most digits one onWhatsApp entry may carry (the canonical userpart bound). */
const MAX_PHONE_DIGITS = 32;
/** HB-982 addendum 73: total numbers one onWhatsApp call may check (the favorites total-cap shape). */
const MAX_ONWHATSAPP_TOTAL = MAX_USYNC_USERS * 16;
/** Cap on blocklist entries taken from one iq result (invariant A: every collection is bounded). */
const MAX_BLOCKLIST_ENTRIES = 4096;
/** HB-878 addendum 23: children the profile-picture scan examines before giving up (the sibling examined-budget shape). */
const MAX_PICTURE_EXAMINED = 8192;
/** HB-1069 addendum 3: the tc-token attach read bound — the same written bound the presence attach races the same read against. */
const TC_TOKEN_ATTACH_TIMEOUT_MS = 5_000;
class ContactsService {
    port;
    bus;
    name = 'contacts';
    iq;
    patcher;
    /**
     * HB-1004 addendum 384 (fix1634): the patcher applyPatch
     * slot, snapshotted and bound at construction — the slot
     * was judged once and then read live per patch, so a
     * flipping getter handed every app-state spec to a
     * function that was never judged.
     */
    applyPatchBound;
    /**
     * HB-631 addendum 6: the disposed latch — dispose()
     * was a no-op, so every query, patch and emit still
     * departed from a disposed service, and the patcher
     * this service owns was never disposed, so its queued
     * patches sent after teardown. Only an owned patcher
     * is disposed here; a host-injected patcher stays
     * the host's lifecycle (the chats shape).
     */
    disposedFlag = false;
    /**
     * HB-631 addendum 27 (fix1502): the lifecycle epoch,
     * the chats addendum 14 shape. The latch alone cannot
     * tell a call that began before a dispose -> start
     * cycle from one that began after it — the latch is
     * clear again in the new lifecycle, so a pre-dispose
     * mutator still in flight published its emit into
     * the new lifecycle, regressing the host store to
     * pre-dispose values (a stale block landing after
     * the new lifecycle's unblock). Mutators pin the
     * epoch at their head; dispose and a revive start
     * move it.
     */
    lifecycleEpoch = 0;
    ownsPatcher;
    assertLive() {
        if (this.disposedFlag) {
            throw new errors_js_1.KernelError('service/disposed', 'the contacts service was disposed', {});
        }
    }
    epochCurrent(epochAtSend) {
        return this.lifecycleEpoch === epochAtSend;
    }
    /** Refuse a patch that would depart from a dead lifecycle epoch. */
    assertEpoch(epochAtSend) {
        if (!this.epochCurrent(epochAtSend)) {
            throw new errors_js_1.KernelError('service/disposed', 'the contacts service was disposed', {});
        }
    }
    /**
     * HB-1004 addendum 200: the bus emit slot, snapshotted
     * and bound at construction (the addendum 187 shape) —
     * every emit site read `this.bus?.emit` live, so an
     * emit getter turning hostile after construction threw
     * raw after the query had already landed.
     */
    busEmit;
    /**
     * HB-1069: the tc-token attach slot, snapshotted like
     * the bus emit — the profile-picture query carries the
     * stored trusted-contact token for regular users
     * (never for our own picture: the recorded behaviour
     * is that the server never answers a self query
     * carrying one).
     */
    portBuildTcTokenNode;
    constructor(port, bus, patcher) {
        this.port = port;
        this.bus = bus;
        this.iq = new iq_js_1.IqClient(port);
        // HB-975 addendum 54: the bus, the patcher and
        // the required port slot were never validated —
        // a bus {} constructed cleanly and the first
        // emit died raw after the query had landed.
        // HB-1004 addendum 158: the slot reads are
        // pinned under a guard, so a throwing getter
        // takes the same structured refusal.
        let querySlot;
        try {
            querySlot = port.query;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'ContactsService port.query could not be read', {});
        }
        if (typeof querySlot !== 'function' || !isLiveCallable(querySlot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'ContactsService port.query must be a function', {});
        }
        // HB-1069: the optional tc-token slot takes the
        // same snapshot discipline — a present slot that
        // is not a live function is refused at
        // construction, an absent slot keeps the plain
        // picture query.
        let tcTokenSlot;
        try {
            tcTokenSlot = port.buildTcTokenNode;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'ContactsService port.buildTcTokenNode could not be read', {});
        }
        if (tcTokenSlot !== undefined && (typeof tcTokenSlot !== 'function' || !isLiveCallable(tcTokenSlot))) {
            throw new errors_js_1.KernelError('service/invalid-request', 'ContactsService port.buildTcTokenNode must be a function when supplied', {});
        }
        this.portBuildTcTokenNode =
            tcTokenSlot === undefined
                ? undefined
                : (jid) => (0, thenable_js_1.adoptThenable)(tcTokenSlot.call(port, jid));
        if (bus !== undefined) {
            if (typeof bus !== 'object' || bus === null || isArrayValue(bus)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'ContactsService bus must be an event bus with an emit() method', {});
            }
            let emitSlot;
            try {
                emitSlot = bus.emit;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'ContactsService bus.emit could not be read', {});
            }
            // HB-1004 addendum 232: the liveness probe runs
            // before the bind — binding a revoked callable
            // threw a raw TypeError out of construction.
            if (typeof emitSlot !== 'function' || !isLiveCallable(emitSlot)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'ContactsService bus must be an event bus with an emit() method', {});
            }
            this.busEmit = emitSlot.bind(bus);
        }
        let judgedApplyPatch;
        if (patcher !== undefined) {
            if (typeof patcher !== 'object' || patcher === null || isArrayValue(patcher)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'ContactsService patcher must be an app-state patcher with an applyPatch() method', {});
            }
            let applyPatchSlot;
            try {
                applyPatchSlot = patcher.applyPatch;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'ContactsService patcher.applyPatch could not be read', {});
            }
            if (typeof applyPatchSlot !== 'function' || !isLiveCallable(applyPatchSlot)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'ContactsService patcher must be an app-state patcher with an applyPatch() method', {});
            }
            try {
                judgedApplyPatch = applyPatchSlot.bind(patcher);
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'ContactsService patcher.applyPatch could not be bound', {});
            }
        }
        this.ownsPatcher = patcher === undefined;
        this.patcher = patcher ?? new appstate_js_1.AppStatePatcher(port);
        this.applyPatchBound = judgedApplyPatch ?? this.patcher.applyPatch.bind(this.patcher);
    }
    start() {
        // HB-631 addendum 27 (fix1502): only a revive moves
        // the epoch — a redundant start on a live service
        // must not kill in-flight calls with a disposed
        // verdict.
        if (!this.disposedFlag) {
            return;
        }
        this.disposedFlag = false;
        this.lifecycleEpoch += 1;
    }
    dispose() {
        this.disposedFlag = true;
        this.lifecycleEpoch += 1;
        if (this.ownsPatcher) {
            try {
                this.patcher.dispose();
            }
            catch {
                // Teardown never surfaces a patcher failure;
                // the latch above already refuses new work.
            }
        }
    }
    /**
     * HB-1004 addendum 209: the patcher is a host
     * injection — its applyPatch was evaluated as
     * adoptThenable's argument, so a synchronous throw
     * (or a slot flipped hostile after construction)
     * escaped raw before adoption ever saw a result
     * (the chats mirror wraps this since addendum 200).
     * The call itself is wrapped: a structured failure
     * passes through, anything else is the app-state
     * provider verdict.
     */
    async applyPatch(spec, epochAtSend) {
        this.assertLive();
        // HB-631 addendum 27 (fix1502): a patch departs
        // only under the epoch its call pinned.
        this.assertEpoch(epochAtSend);
        let result;
        try {
            result = this.applyPatchBound(spec);
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/app-state-provider-failed', 'the app-state patcher threw when a patch was applied', {});
        }
        await (0, thenable_js_1.adoptThenable)(result);
    }
    /**
     * HB-1004 addendum 209: forward one event through
     * the bound snapshot, isolated — a host emit that
     * throws synchronously (or returns a rejecting
     * thenable) loses this event only; it must never
     * fail a call whose query or patch already landed
     * (the group-service shape).
     */
    emitEvent(event, payload, epochAtSend) {
        // HB-631 addendum 6: no emit leaves a disposed
        // service, including a call still in flight when
        // dispose() lands. Addendum 27 (fix1502): nor
        // into a lifecycle that replaced the call's own —
        // a patch or query that landed before a
        // dispose -> start cycle keeps its result for
        // its caller but announces nothing there.
        if (this.disposedFlag || !this.epochCurrent(epochAtSend) || this.busEmit === undefined) {
            return;
        }
        try {
            (0, thenable_js_1.settleThenable)(this.busEmit(event, payload));
        }
        catch {
            // A throwing host bus loses this event only.
        }
    }
    /** Run one single-protocol USync query and return the <list> node. */
    async usync(protocol, queryElement, users) {
        this.assertLive();
        const result = await this.iq.queryIq({
            to: iq_js_1.SERVER_JID,
            xmlns: 'usync',
            type: 'get',
            child: {
                tag: 'usync',
                attrs: {
                    context: 'interactive',
                    mode: 'query',
                    sid: (0, node_crypto_1.randomBytes)(8).toString('hex'),
                    last: 'true',
                    index: '0'
                },
                content: [
                    { tag: 'query', attrs: {}, content: [queryElement] },
                    { tag: 'list', attrs: {}, content: users }
                ]
            }
        });
        const usyncNode = (0, iq_js_1.childOf)(result, 'usync');
        const listNode = (0, iq_js_1.childOf)(usyncNode, 'list');
        if (!listNode) {
            throw new errors_js_1.KernelError('service/invalid-response', `usync ${protocol} response carried no list node`, { protocol });
        }
        return listNode;
    }
    async fetchStatus(jid) {
        this.assertLive();
        // HB-943: a non-string or empty jid was dropped by the
        // encoder, so the query departed with a <user> naming
        // nobody and resolved as if that user had been asked
        // about. Refuse it at the boundary (the HB-911 shape).
        reqNonBlankId(jid, 'fetchStatus requires a non-empty string jid');
        // HB-1007 addendum 9: the query and the binding both
        // carry the canonical spelling — a bare or
        // device-suffixed request used to fail against its
        // own canonical answer, permanently.
        const requestedJid = bindUsyncTarget(jid, 'fetchStatus');
        const list = await this.usync('status', { tag: 'status', attrs: {} }, [{ tag: 'user', attrs: { jid: requestedJid } }]);
        const user = selectReturnedUser(list, requestedJid, 'status');
        // HB-609 addendum 58: the first <status> child used
        // to decide — an empty first status shadowed the
        // text-bearing one behind it. The first status
        // carrying usable text wins; with none usable the
        // first status still anchors the stamp verdict.
        // HB-982 addendum 80: the status text is capped
        // like other display text — an overlong text
        // reads as no status instead of surfacing whole.
        let statusNode;
        let rawStatus;
        if (user) {
            // HB-982 addendum 111: the status scan had no
            // examined budget — junk children ahead of the
            // status were walked without bound.
            let statusExamined = 0;
            for (const { tag: statusTag, node: candidate } of (0, iq_js_1.iterateChildren)(user)) {
                statusExamined += 1;
                if (statusExamined > MAX_USYNC_USERS * 32) {
                    break;
                }
                if (statusTag !== 'status') {
                    continue;
                }
                statusNode ??= candidate;
                const text = (0, iq_js_1.textOf)(candidate);
                // HB-1018 addendum 99: a whitespace-only or
                // control/bidi-bearing status states
                // nothing — it surfaced verbatim (a
                // U+202E status spoofs its rendering).
                if (text &&
                    text.trim().length > 0 &&
                    text.length <= MAX_STATUS_TEXT_LENGTH &&
                    !(0, safe_render_js_1.hasLoneSurrogate)(text) &&
                    !DISPLAY_TEXT_FORBIDDEN.test(text)) {
                    statusNode = candidate;
                    rawStatus = text;
                    break;
                }
            }
        }
        if (!user || !statusNode) {
            throw new errors_js_1.KernelError('service/invalid-response', 'usync status response carried no status for the requested user', { jid });
        }
        // HB-1018 addendum 13: a returned jid that is present but
        // blank names nobody. HB-1007 addendum 3: a present jid
        // naming someone else is their status, not the requested
        // user's. An absent jid still falls back to the requested one.
        const returnedJid = (0, iq_js_1.attrOf)(user, 'jid');
        const setAt = statusSetAt((0, iq_js_1.attrOf)(statusNode, 't'));
        return {
            jid: returnedJid !== undefined ? canonicalUserJid(returnedJid) : requestedJid,
            // HB-1018 addendum 74: a lone-surrogate status text
            // states nothing — it reads as no status.
            status: rawStatus ?? null,
            ...(setAt !== undefined ? { setAt } : {})
        };
    }
    async onWhatsApp(numbers) {
        this.assertLive();
        // HB-822: the argument shape is validated at the boundary —
        // a non-array used to throw a raw TypeError out of .filter.
        if (!isArrayValue(numbers)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'onWhatsApp requires an array of phone numbers', {});
        }
        // HB-982 addendum 73: no length gate or total cap
        // stood here — 5000 numbers departed as 20 batches
        // (the favorites mirror caps its total). Refuse an
        // overlong claim before any element is read.
        // HB-1004 addendum 254: the length claim itself was
        // read outside any guard — a throwing length getter
        // escaped raw while the walk below was guarded. The
        // claim is read once, guarded, like the walk.
        let numbersLength;
        try {
            numbersLength = numbers.length;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'onWhatsApp numbers could not be read (an accessor threw)', {});
        }
        if (!Number.isSafeInteger(numbersLength) || numbersLength < 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'onWhatsApp numbers could not be read (an accessor threw)', {});
        }
        if (numbersLength > MAX_ONWHATSAPP_TOTAL * 16) {
            throw new errors_js_1.KernelError('service/invalid-request', `onWhatsApp accepts at most ${MAX_ONWHATSAPP_TOTAL} numbers per call, got ${numbersLength}`, {
                count: numbersLength,
                max: MAX_ONWHATSAPP_TOTAL
            });
        }
        // HB-1004 (+ add. 30): snapshot the caller's array once,
        // before validation. The batches used to be sliced from the
        // live array (the old `cleaned` was an alias, not a copy)
        // after each await, so a mid-flight truncation silently
        // left numbers unchecked and an element getter could flip
        // between validation and the wire.
        // HB-1004 addendum 151: the spread read elements
        // outside any guard — a throwing element getter
        // escaped raw before validation. The snapshot walks
        // under an examined budget (a lying length claim
        // cannot outrun it either way, HB-982 addendum 73)
        // and a throwing read takes the structured refusal.
        const numberList = [];
        let numbersExamined = 0;
        try {
            for (const entry of numbers) {
                numbersExamined += 1;
                if (numbersExamined > MAX_ONWHATSAPP_TOTAL * 16) {
                    throw new errors_js_1.KernelError('service/invalid-request', `onWhatsApp accepts at most ${MAX_ONWHATSAPP_TOTAL} numbers per call, got more than ${MAX_ONWHATSAPP_TOTAL}`, {
                        count: numbersExamined,
                        max: MAX_ONWHATSAPP_TOTAL
                    });
                }
                numberList.push(entry);
            }
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'onWhatsApp numbers could not be read (an accessor threw)', {});
        }
        // Every element is validated at the boundary instead of
        // filtered silently (HB-591 addendum 5): a non-string
        // element, an empty string or a string with no digit used
        // to vanish from the results entirely — the caller got a
        // shorter list with no error, breaking the HB-591 contract
        // that every requested number appears exactly once (the
        // digit-less string used to fall through the unverified
        // fallback's digits guard as well). Refuse loudly with
        // 'service/invalid-request', the HB-851/852/857 shape.
        for (const [index, entry] of numberList.entries()) {
            if (typeof entry !== 'string' || entry.length === 0 || !/\d/.test(entry)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'onWhatsApp entries must be non-empty strings containing at least one digit', {
                    index,
                    entryType: typeof entry
                });
            }
            // HB-591 addendum 12: the raw-digit gate above
            // passes entries whose digits live only behind
            // the '@'/':' cut ('abc@123', ':19') — their
            // canonical digits are empty, so the query
            // departed as contact '+' and the fallback
            // skipped the number entirely: no verdict,
            // breaking the exactly-once contract. Refuse
            // the zero-canonical-digit entry the same way.
            if (canonicalPhoneDigits(entry).length === 0) {
                throw new errors_js_1.KernelError('service/invalid-request', 'onWhatsApp entries must carry at least one digit in the number itself', {
                    index
                });
            }
            // HB-982 addendum 80: no per-entry cap stood
            // here — a 100-digit entry departed and the
            // fallback printed a ghost JID over a hundred
            // chars long. The raw entry and its canonical
            // digits are both bounded.
            if (entry.length > iq_js_1.MAX_IDENTIFIER_LENGTH || canonicalPhoneDigits(entry).length > MAX_PHONE_DIGITS) {
                throw new errors_js_1.KernelError('service/invalid-request', `onWhatsApp entries must carry at most ${MAX_PHONE_DIGITS} digits`, {
                    index
                });
            }
        }
        // HB-795 add. 26: the same number listed twice was
        // queried twice on the wire. Numbers dedupe by
        // their normalised digits (the identity the query
        // and the fallback both resolve to) — first copy
        // wins.
        const seenNumbers = new Set();
        const cleaned = numberList.filter((number) => {
            // HB-795 addendum 32: the dedupe key is the
            // canonical digits — '00628111' and '628111'
            // are one number, not two queries.
            const digits = canonicalPhoneDigits(number);
            if (seenNumbers.has(digits)) {
                return false;
            }
            seenNumbers.add(digits);
            return true;
        });
        // HB-982 addendum 73: the cap counts unique validated
        // numbers — batching is bounded per query, not in
        // total, so an unbounded list minted unbounded
        // queries and results.
        if (cleaned.length > MAX_ONWHATSAPP_TOTAL) {
            throw new errors_js_1.KernelError('service/invalid-request', `onWhatsApp accepts at most ${MAX_ONWHATSAPP_TOTAL} numbers per call, got ${cleaned.length}`, {
                count: cleaned.length,
                max: MAX_ONWHATSAPP_TOTAL
            });
        }
        // One usync query carries at most MAX_USYNC_USERS users: query a
        // larger list as successive batches and merge the results, so no
        // requested number is silently left unchecked.
        const results = [];
        // HB-591 addendum 7: the answered set lives for the WHOLE
        // call, not per batch — recreating it per batch let a number
        // that appeared in two batches mint two results (a duplicate
        // exists:true, or an exists:true plus a contradictory
        // unverified fallback when the second batch went unanswered).
        const answered = new Set();
        for (let offset = 0; offset < cleaned.length; offset += MAX_USYNC_USERS) {
            const batch = cleaned.slice(offset, offset + MAX_USYNC_USERS);
            const users = batch.map((number) => {
                // HB-795 addendum 32: the query carries the
                // canonical digits, like the matching below.
                const phone = `+${canonicalPhoneDigits(number)}`;
                return { tag: 'user', attrs: {}, content: [{ tag: 'contact', attrs: {}, content: phone }] };
            });
            const list = await this.usync('contact', { tag: 'contact', attrs: {} }, users);
            // HB-1007 addendum 3: only numbers this batch asked about
            // may earn a verdict — an unrequested <user> entry minted
            // an exists:true for a stranger and left the requested
            // number to a contradictory unverified fallback.
            const requestedJids = new Set(batch.map((number) => `${canonicalPhoneDigits(number)}@s.whatsapp.net`));
            // HB-982 addendum 68: the scan runs under an examined
            // budget instead of a raw child cap — capping the
            // collected <user> children first let 1024 unrequested
            // or duplicate entries shadow the requested verdict
            // behind them. The requested/answered filters below
            // already bound what is kept.
            let examinedUsers = 0;
            for (const { tag: userTag, node: user } of (0, iq_js_1.iterateChildren)(list)) {
                // HB-982 addendum 111: junk-tag children
                // spend the budget too.
                examinedUsers++;
                if (examinedUsers > MAX_USYNC_USERS * 32) {
                    break;
                }
                if (userTag !== 'user') {
                    continue;
                }
                const contactNode = (0, iq_js_1.childOf)(user, 'contact');
                const jid = (0, iq_js_1.attrOf)(user, 'jid');
                // HB-591 add. 1: a <user> entry without a <contact> child
                // carries no verdict, so it must not mark the number as
                // answered — otherwise the unverified fallback below is
                // suppressed and the number vanishes from the results.
                // HB-1018 addendum 13: a blank server jid is no answer
                // at all — skipping it leaves the requested number to
                // the unverified fallback instead of minting a result
                // for the ghost ' '.
                if (!isNonBlankId(jid) || !contactNode) {
                    continue;
                }
                const contactTextEarly = (0, iq_js_1.textOf)(contactNode);
                const contactDigits = wireContactDigits(contactTextEarly);
                // HB-795 addendum 32: the answer is matched
                // and reported in canonical spelling — a
                // device-suffixed or leading-zero answer
                // jid used to miss the requested set and
                // mint a contradictory fallback beside it.
                const answerJid = canonicalUserJid(jid);
                if (!requestedJids.has(answerJid) && !(contactDigits.length > 0 && requestedJids.has(`${contactDigits}@s.whatsapp.net`))) {
                    continue;
                }
                // HB-591 addendum 6: a server answer that repeats the
                // same <user> JID (a duplicated stanza entry, a merged
                // multi-device answer) must not mint a second result
                // for the same number — the HB-591 contract is that
                // every requested number appears EXACTLY once. The
                // first verdict stands; later duplicates are skipped
                // before they can push again.
                if (answered.has(answerJid)) {
                    continue;
                }
                // HB-591 addendum 10: only the recorded pair
                // answers — a contact child whose type is
                // absent or unrecorded ('pending', 'IN') used
                // to mint a verified exists:false the server
                // never stated. Any other type earns no
                // verdict, so the number falls to the
                // unverified fallback below.
                const contactType = (0, iq_js_1.attrOf)(contactNode, 'type');
                if (contactType !== 'in' && contactType !== 'out') {
                    continue;
                }
                answered.add(answerJid);
                // HB-591 addendum 11: the contact digits were
                // credited as answered unconditionally — an
                // answer naming requested number A while its
                // contact text carried requested number B's
                // digits marked B answered, so B's own verdict
                // (and its fallback) vanished from the results.
                // The contact digits earn credit only when
                // they do not contradict a different requested
                // phone jid the answer itself names (a LID
                // answer still credits the phone digits it
                // pairs with).
                if (contactDigits.length > 0) {
                    const contactJid = `${contactDigits}@s.whatsapp.net`;
                    if (!(requestedJids.has(answerJid) && contactJid !== answerJid)) {
                        answered.add(contactJid);
                    }
                }
                results.push({ jid: answerJid, exists: contactType === 'in' });
            }
            // A requested number with no entry in the response was not
            // answered at all: report it explicitly as unverified
            // instead of dropping it, which would read as "checked".
            for (const number of batch) {
                // HB-591 add. 2 + add. 3: normalise the fallback input
                // exactly like the query path above — cut any '@'
                // domain and any ':' device suffix FIRST, then strip
                // every non-digit — a human-formatted number
                // ('62899 888 777') or a device-suffixed one
                // ('6281234567890:19') must resolve to the same JID
                // the server answered with, or the number gets a
                // second, contradictory entry (add. 3: stripping
                // non-digits alone fused the device suffix into the
                // digits, minting a ghost JID alongside the server's
                // exists:true verdict).
                const digits = canonicalPhoneDigits(number);
                const requestedJid = `${digits}@s.whatsapp.net`;
                if (digits.length > 0 && !answered.has(requestedJid)) {
                    results.push({ jid: requestedJid, exists: false, verified: false });
                    // HB-591 addendum 8: mark the fallback verdict as
                    // answered, mirroring the server-answer loop — a
                    // number listed twice in one batch (in any spelling
                    // that normalises to the same JID) used to mint one
                    // unverified entry per occurrence.
                    answered.add(requestedJid);
                }
            }
        }
        return results;
    }
    /** D-1741-B: USync `business` protocol — a contact's verified name + profile tag. */
    async fetchBusinessInfo(jid) {
        this.assertLive();
        // HB-943: same unguarded <user> jid as fetchStatus above.
        reqNonBlankId(jid, 'fetchBusinessInfo requires a non-empty string jid');
        const requestedJid = bindUsyncTarget(jid, 'fetchBusinessInfo');
        const list = await this.usync('business', (0, usync_protocols_js_1.buildBusinessQueryElement)(), [(0, usync_protocols_js_1.buildBusinessUserElement)({ jid: requestedJid })]);
        const user = selectReturnedUser(list, requestedJid, 'business');
        const info = (0, usync_protocols_js_1.parseBusinessUser)(user);
        // HB-1018 addendum 99: the business parser surfaces
        // verifiedName/profileTag on a bare length check —
        // a U+202E-bearing verified name spoofs the
        // rendered business identity. Display text that
        // is trim-empty, overlong, lone-surrogate or
        // control/bidi-bearing states nothing and is
        // omitted at this surface.
        const displayUsable = (value) => value !== undefined &&
            value.trim().length > 0 &&
            value.length <= MAX_STATUS_TEXT_LENGTH &&
            !(0, safe_render_js_1.hasLoneSurrogate)(value) &&
            !DISPLAY_TEXT_FORBIDDEN.test(value);
        if (!displayUsable(info.verifiedName)) {
            delete info.verifiedName;
        }
        if (!displayUsable(info.profileTag)) {
            delete info.profileTag;
        }
        return info;
    }
    /** D-1741-C: USync `sidelist` protocol — the side-list entry type for a contact known via LID addressing. */
    async fetchSidelistInfo(jid) {
        this.assertLive();
        // HB-943: same unguarded <user> jid as fetchStatus above.
        reqNonBlankId(jid, 'fetchSidelistInfo requires a non-empty string jid');
        const requestedJid = bindUsyncTarget(jid, 'fetchSidelistInfo');
        const list = await this.usync('sidelist', (0, usync_protocols_js_1.buildSidelistQueryElement)(), [{ tag: 'user', attrs: { jid: requestedJid } }]);
        const user = selectReturnedUser(list, requestedJid, 'sidelist');
        return (0, usync_protocols_js_1.parseSidelistUser)(user);
    }
    /**
     * D-1741-C: delete one contact's sidelist entry. Composes the
     * recorded sidelist query element with the recorded delete user
     * element (buildSidelistDeleteUserElement) over the same USync
     * transport as fetchSidelistInfo — until now that builder was
     * exported with no service method riding it, so a host had to
     * assemble the whole USync stanza itself to use it.
     */
    async deleteSidelistEntry(jid) {
        this.assertLive();
        reqNonBlankId(jid, 'deleteSidelistEntry requires a non-empty string jid');
        // HB-795 addendum 32: the delete carried the raw
        // jid while the read beside it canonicalised —
        // a bare number deleted nobody's entry.
        const requestedJid = bindUsyncTarget(jid, 'deleteSidelistEntry');
        await this.usync('sidelist', (0, usync_protocols_js_1.buildSidelistQueryElement)(), [(0, usync_protocols_js_1.buildSidelistDeleteUserElement)(requestedJid)]);
    }
    /** D-1741-D: USync `feature` protocol — a contact device's feature flags. */
    async fetchDeviceFeatures(jid) {
        this.assertLive();
        // HB-943: same unguarded <user> jid as fetchStatus above.
        reqNonBlankId(jid, 'fetchDeviceFeatures requires a non-empty string jid');
        const requestedJid = bindUsyncTarget(jid, 'fetchDeviceFeatures');
        const list = await this.usync('feature', (0, usync_protocols_js_1.buildFeatureQueryElement)(), [{ tag: 'user', attrs: { jid: requestedJid } }]);
        const user = selectReturnedUser(list, requestedJid, 'feature');
        return (0, usync_protocols_js_1.parseFeatureUser)(user);
    }
    /** HB-1069: our own picture never carries a tc-token. */
    isSelfPictureTarget(target) {
        // HB-1004 addendum 310: the whole judgement is
        // guarded — `me: null` passed the typeof-object
        // check (typeof null is 'object') and the field
        // reads below threw raw out of a method whose
        // contract is to degrade, never to refuse the
        // picture query over a token judgement.
        let me;
        try {
            me = this.port.creds()?.me;
        }
        catch {
            return false;
        }
        if (me === undefined || me === null || typeof me !== 'object') {
            return false;
        }
        const targetParsed = (0, jid_js_1.parseJid)(target);
        if (targetParsed === undefined) {
            return false;
        }
        // HB-849 addendum 32: identity compares canonical
        // userpart + address class, not user + server
        // verbatim — our own hosted form and a leading-zero
        // spelling name the same person, and the exact
        // comparison attached a token to our own picture.
        const targetKind = (0, identity_js_1.classifyAddress)(target);
        if (targetKind !== 'user-pn' && targetKind !== 'user-lid') {
            return false;
        }
        const canonicalUser = (user) => (/^\d+$/.test(user) ? user.replace(/^0+(?=\d)/, '') : user);
        const targetUser = canonicalUser(targetParsed.user);
        let ownForms;
        try {
            ownForms = [me.id, me.lid];
        }
        catch {
            return false;
        }
        for (const own of ownForms) {
            if (typeof own !== 'string') {
                continue;
            }
            const ownParsed = (0, jid_js_1.parseJid)(own);
            if (ownParsed !== undefined &&
                (0, identity_js_1.classifyAddress)(own) === targetKind &&
                canonicalUser(ownParsed.user) === targetUser) {
                return true;
            }
        }
        return false;
    }
    /**
     * HB-1069: read and judge the stored tc-token node for
     * one picture target. Any failure or off-shape answer
     * degrades to no token — the picture query itself is
     * never refused over a token read.
     */
    async tcTokenNodeFor(target) {
        if (this.portBuildTcTokenNode === undefined) {
            return undefined;
        }
        let node;
        let timer;
        try {
            // HB-1069 addendum 3: the attach read is raced
            // against the written bound the presence and
            // messages attaches already use — a token read
            // that never settles used to park the picture
            // query forever, against this method's own
            // contract that the query is never refused over
            // a token read. A timeout degrades to no token;
            // the race keeps handlers on the losing read,
            // so its late settlement is never an orphan.
            node = await Promise.race([
                this.portBuildTcTokenNode(target),
                new Promise((resolve) => {
                    timer = setTimeout(() => resolve(undefined), TC_TOKEN_ATTACH_TIMEOUT_MS);
                })
            ]);
        }
        catch {
            return undefined;
        }
        finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
        // HB-1004 addendum 310: the shape judgement runs
        // under one guard like the presence twin — a
        // throwing tag/attrs/content getter (or a revoked
        // view) rejected the picture query raw, although
        // this method's contract degrades every token
        // failure to the plain query.
        try {
            if (typeof node !== 'object' || node === null || isArrayValue(node)) {
                return undefined;
            }
            const candidate = node;
            if (candidate.tag !== tokens_js_1.TC_TOKEN_WIRE_TAG) {
                return undefined;
            }
            const attrs = candidate.attrs;
            if (attrs === null || typeof attrs !== 'object' || isArrayValue(attrs)) {
                return undefined;
            }
            const t = attrs['t'];
            // HB-1069 addendum 5: the timestamp takes the
            // load guard's domain — a far-future or expired
            // token the store would never read back must
            // not attach here either.
            if (typeof t !== 'string' || !/^[0-9]{1,12}$/.test(t) || !(0, chats_js_1.isTcTokenTimestampLive)(Number(t), Math.floor(Date.now() / 1000))) {
                return undefined;
            }
            const content = candidate.content;
            if (!(content instanceof Uint8Array)) {
                return undefined;
            }
            const length = (0, safe_render_js_1.intrinsicByteLength)(content);
            if (length <= 0 || length > 8192) {
                return undefined;
            }
            return { tag: tokens_js_1.TC_TOKEN_WIRE_TAG, attrs: { t }, content: (0, safe_render_js_1.copyIntrinsicBytes)(content) };
        }
        catch {
            return undefined;
        }
    }
    async profilePictureUrl(jid, type = 'preview') {
        this.assertLive();
        // HB-911: a non-string or empty jid used to ride into the
        // `target` extra attribute, which the encoder silently drops
        // — the query departed without a target and resolved
        // `undefined`, reading as "no picture" for a contact that was
        // never addressed. Refuse a missing jid at the boundary with a
        // structured error instead (same guard shape as the other
        // jid-taking methods in this service).
        reqNonBlankId(jid, 'profilePictureUrl requires a non-empty string jid');
        // HB-954 addendum 1: the type was a TypeScript type
        // only — an unrecorded string departed verbatim as
        // the picture type and resolved. Only the two
        // recorded types may depart.
        if (type !== 'preview' && type !== 'image') {
            throw new errors_js_1.KernelError('service/invalid-request', "profilePictureUrl type must be 'preview' or 'image'", {});
        }
        // HB-795 addendum 32: the target departed
        // verbatim — a leading-zero or device spelling
        // asked for a ghost's picture.
        const target = canonicalPictureTarget(jid);
        // HB-1069: the picture query carries the stored
        // trusted-contact token as the <picture> child's
        // content for regular users — never for groups,
        // newsletters, bots, or our own picture (the
        // recorded behaviour: the server never answers a
        // self query carrying one). A token read that
        // fails or answers off-shape degrades to the
        // plain query; it never refuses the picture.
        const pictureChild = { tag: 'picture', attrs: { type, query: 'url' } };
        if (this.portBuildTcTokenNode !== undefined && (0, chats_js_1.isTcTokenRegularUser)(target) && !this.isSelfPictureTarget(target)) {
            const tokenNode = await this.tcTokenNodeFor(target);
            if (tokenNode !== undefined) {
                pictureChild.content = [tokenNode];
            }
        }
        const result = await this.iq.queryIq({
            to: iq_js_1.SERVER_JID,
            xmlns: 'w:profile:picture',
            type: 'get',
            extraAttrs: { target },
            child: pictureChild
        });
        // HB-609 addendum 58: the first <picture> child
        // used to decide — a url-less first picture
        // shadowed the url-bearing one behind it.
        // HB-878 addendum 23: the url itself returned
        // verbatim — http, a foreign host, userinfo, a
        // non-default port, control bytes and a 100k
        // locator all reached the host to fetch. A
        // candidate now passes the media locator predicate
        // (https, allowlisted media host, locator length
        // cap, no userinfo/port/control); a candidate that
        // fails is skipped like a url-less picture, so a
        // usable one behind it still wins. The scan runs
        // under an examined budget like its siblings.
        let picturesExamined = 0;
        for (const { tag: pictureTag, node: picture } of (0, iq_js_1.iterateChildren)(result)) {
            picturesExamined += 1;
            if (picturesExamined > MAX_PICTURE_EXAMINED) {
                break;
            }
            if (pictureTag !== 'picture') {
                continue;
            }
            const url = (0, iq_js_1.attrOf)(picture, 'url');
            if (url !== undefined && (0, media_js_1.isValidMediaDownloadUrl)(url)) {
                return url;
            }
        }
        return undefined;
    }
    async fetchBlocklist() {
        this.assertLive();
        // HB-631 addendum 27 (fix1502): pin the lifecycle
        // epoch — the emit below publishes only while it
        // stands.
        const epochAtSend = this.lifecycleEpoch;
        const result = await this.iq.queryIq({ to: iq_js_1.SERVER_JID, xmlns: 'blocklist', type: 'get' });
        const listNode = (0, iq_js_1.childOf)(result, 'list');
        if (!listNode) {
            throw new errors_js_1.KernelError('service/invalid-response', 'blocklist response carried no list node', {});
        }
        // HB-982 addendum 68: the cap counts valid deduplicated
        // jids — capping the raw child scan first let 4096 blank
        // or duplicate items shadow the distinct tail behind
        // them. A separate examined budget bounds the scan.
        const blocklist = [];
        // HB-795 add. 26: one blocked jid listed twice
        // surfaced twice in the return value and the emit.
        // The blocklist is a set — first copy wins.
        const seenBlocked = new Set();
        let examinedBlocked = 0;
        for (const { tag: itemTag, node: entry } of (0, iq_js_1.iterateChildren)(listNode)) {
            // HB-982 addendum 111: junk-tag children spend
            // the budget too.
            examinedBlocked++;
            if (examinedBlocked > MAX_BLOCKLIST_ENTRIES * 8) {
                break;
            }
            if (itemTag !== 'item') {
                continue;
            }
            const jid = (0, iq_js_1.attrOf)(entry, 'jid');
            // HB-1018 addendum 13: a blank item jid names nobody and
            // must not ride into the returned/emitted blocklist.
            // HB-1007 addendum 9: a blocklist entry names a
            // blocked USER — a group/newsletter jid here
            // surfaced as a blocked contact (the notification
            // mirror binds this already). HB-795 addendum
            // 29: dedupe keys on the canonical spelling.
            if (!isNonBlankId(jid) || ((0, identity_js_1.classifyAddress)(jid) !== 'user-pn' && (0, identity_js_1.classifyAddress)(jid) !== 'user-lid')) {
                continue;
            }
            const canonicalJid = canonicalUserJid(jid);
            // HB-849 addendum 17: the canonical spelling was
            // never bound to the capped decimal userpart
            // the contact-book paths in this file enforce —
            // a non-digit or 100-digit userpart surfaced as
            // a blocked contact. Bind it the same way.
            const parsedBlocked = (0, jid_js_1.parseJid)(canonicalJid);
            if (parsedBlocked === undefined || !/^(?:0|[1-9][0-9]{0,31})$/.test(parsedBlocked.user)) {
                continue;
            }
            if (seenBlocked.has(canonicalJid)) {
                continue;
            }
            seenBlocked.add(canonicalJid);
            blocklist.push(canonicalJid);
            if (blocklist.length >= MAX_BLOCKLIST_ENTRIES) {
                break;
            }
        }
        // A fetch returns the whole list at once: that is the 'set'
        // event, distinct from the per-jid 'update' of updateBlockStatus.
        // HB-1004 addendum 201: the emit and the return used to
        // share one array instance, so a synchronous listener
        // mutating the payload rewrote the caller's result.
        // The emit carries its own copy.
        this.emitEvent('blocklist.set', { blocklist: [...blocklist] }, epochAtSend);
        return blocklist;
    }
    async updateBlockStatus(jid, action) {
        this.assertLive();
        // HB-631 addendum 27 (fix1502): pin the lifecycle
        // epoch — the emit below publishes only while it
        // stands.
        const epochAtSend = this.lifecycleEpoch;
        // HB-934: a non-string or empty jid was dropped by the
        // encoder, so the iq departed without a `jid` attr, the call
        // resolved as a silent success, and the blocklist.update
        // event carried the wrong-typed jid. Refuse it at the
        // boundary, before any query (same guard shape as
        // profilePictureUrl above).
        reqNonBlankId(jid, 'updateBlockStatus requires a non-empty string jid');
        // HB-934 add. 1: the action rode the same hole the jid did —
        // a non-string action was dropped by the encoder (the iq
        // departed actionless) and an unrecorded string departed
        // verbatim, while the blocklist.update event carried the
        // wrong-typed/unrecorded action as a success. Only the two
        // recorded actions may depart.
        if (action !== 'block' && action !== 'unblock') {
            throw new errors_js_1.KernelError('service/invalid-request', "updateBlockStatus action must be 'block' or 'unblock'", {});
        }
        // HB-1007 addendum 9: only a user address can be
        // blocked — a group jid departed as a blocklist item
        // and resolved as applied. The wire and the emit
        // carry the canonical spelling.
        // HB-849 addendum 17: the domain check alone let a
        // non-digit or 100-digit userpart depart and emit
        // as applied — bind the canonical spelling to the
        // capped decimal userpart the contact-book paths
        // in this file enforce.
        const canonicalJid = canonicalUserJid(jid);
        const parsedBlockTarget = (0, jid_js_1.parseJid)(canonicalJid);
        if (((0, identity_js_1.classifyAddress)(canonicalJid) !== 'user-pn' && (0, identity_js_1.classifyAddress)(canonicalJid) !== 'user-lid') ||
            parsedBlockTarget === undefined ||
            !/^(?:0|[1-9][0-9]{0,31})$/.test(parsedBlockTarget.user)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'updateBlockStatus requires a user jid', {});
        }
        await this.iq.queryIq({
            to: iq_js_1.SERVER_JID,
            xmlns: 'blocklist',
            type: 'set',
            child: { tag: 'item', attrs: { action, jid: canonicalJid } }
        });
        this.emitEvent('blocklist.update', { blocklist: [canonicalJid], action }, epochAtSend);
    }
    async addOrEditContact(jid, contact) {
        this.assertLive();
        // HB-631 addendum 27 (fix1502): pin the lifecycle
        // epoch — the patch and emit below depart only
        // while it stands.
        const epochAtSend = this.lifecycleEpoch;
        // HB-729 addendum 17: an unrecognised contact key
        // (a typo'd 'fristName') was dropped while the
        // recognised fields patched and the call resolved
        // as a full success — the host believed the first
        // name had been stored. Refuse keys outside
        // {fullName, firstName} up front, before any
        // patch is built (the chat-theme judgement).
        if (contact && typeof contact === 'object' && !isArrayValue(contact)) {
            let contactKeys;
            try {
                contactKeys = Object.keys(contact);
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'addOrEditContact contact could not be read (an accessor threw)', {});
            }
            for (const key of contactKeys) {
                if (key !== 'fullName' && key !== 'firstName') {
                    throw new errors_js_1.KernelError('service/invalid-request', `addOrEditContact contact received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, { key: (0, safe_render_js_1.sliceWellFormed)(key, 512) });
                }
            }
        }
        // HB-951: only fullName was validated — an empty-string jid
        // is a valid string for the proto writer, so the patch went
        // out indexed ["contact", ""] and resolved as a success
        // against no contact. Refuse it at the boundary (the
        // HB-935 removeContact shape below).
        reqNonBlankId(jid, 'addOrEditContact requires a non-empty string jid');
        // HB-1004 add. 16: snapshot the name fields exactly once —
        // fullName used to be re-read by the writer and the emit
        // after validation, so a getter flipping to '' sent and
        // announced an empty contact name.
        // HB-1004 addendum 143: a throwing name getter takes the
        // structured invalid-request refusal, never a raw escape.
        let fullNameRaw;
        let firstName;
        try {
            fullNameRaw = contact && typeof contact === 'object' && !isArrayValue(contact) ? contact.fullName : undefined;
            firstName = contact && typeof contact === 'object' && !isArrayValue(contact) ? contact.firstName : undefined;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'addOrEditContact contact could not be read (an accessor threw)', {});
        }
        const fullName = reqNonBlank(fullNameRaw, 'addOrEditContact requires a fullName');
        // HB-1018 addendum 94: a whitespace-only firstName
        // was patched and emitted as a stated name — the
        // fullName gate refuses trim-empty, the firstName
        // gate did not. A present firstName that trims to
        // nothing names nobody and refuses like fullName.
        if (firstName !== undefined &&
            (typeof firstName !== 'string' ||
                firstName.length > MAX_CONTACT_NAME_LENGTH ||
                firstName.trim().length === 0 ||
                (0, safe_render_js_1.hasLoneSurrogate)(firstName) ||
                DISPLAY_TEXT_FORBIDDEN.test(firstName))) {
            throw new errors_js_1.KernelError('service/invalid-request', 'addOrEditContact firstName must be a non-blank string within the length cap when present', {});
        }
        // HB-795 addendum 32: the patch index, the proto
        // field and the emit carry the canonical user
        // spelling — a bare, device-suffixed or
        // leading-zero jid indexed a ghost contact.
        const contactJid = canonicalUserJid(jid);
        const parsedContact = (0, jid_js_1.parseJid)(contactJid);
        if (((0, identity_js_1.classifyAddress)(contactJid) !== 'user-pn' && (0, identity_js_1.classifyAddress)(contactJid) !== 'user-lid') ||
            parsedContact === undefined ||
            !/^(?:0|[1-9][0-9]{0,31})$/.test(parsedContact.user)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'addOrEditContact requires a user jid', {});
        }
        const writer = new proto_js_1.ProtoWriter().stringField(1, fullName);
        if (firstName) {
            writer.stringField(2, firstName);
        }
        writer.stringField(5, contactJid);
        // HB-676 addendum 82: the patcher is a host
        // injection — a foreign thenable's returned
        // rejection orphaned under native assimilation.
        // Adopt it like the chats mirror does.
        await this.applyPatch({
            collection: 'critical_unblock_low',
            index: ['contact', contactJid],
            apiVersion: 2,
            operation: 'SET',
            actionField: appstate_js_1.SYNC_ACTION_FIELD.contact,
            actionInner: writer.finish()
        }, epochAtSend);
        this.emitEvent('contacts.upsert', {
            contacts: [{ jid: contactJid, name: fullName, ...(firstName ? { firstName } : {}) }]
        }, epochAtSend);
    }
    async removeContact(jid) {
        this.assertLive();
        // HB-631 addendum 27 (fix1502): pin the lifecycle
        // epoch — the patch below departs only while it
        // stands.
        const epochAtSend = this.lifecycleEpoch;
        // HB-935: a non-string jid rode verbatim into the patch
        // index (["contact", 42]) and the REMOVE resolved as a
        // silent success against an index naming no contact.
        // Refuse it at the boundary, before any patch is computed.
        reqNonBlankId(jid, 'removeContact requires a non-empty string jid');
        // HB-795 addendum 32: canonical user spelling,
        // like addOrEditContact above.
        const contactJid = canonicalUserJid(jid);
        const parsedContact = (0, jid_js_1.parseJid)(contactJid);
        if (((0, identity_js_1.classifyAddress)(contactJid) !== 'user-pn' && (0, identity_js_1.classifyAddress)(contactJid) !== 'user-lid') ||
            parsedContact === undefined ||
            !/^(?:0|[1-9][0-9]{0,31})$/.test(parsedContact.user)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'removeContact requires a user jid', {});
        }
        // HB-676 addendum 82: adopt the patcher result,
        // like addOrEditContact above.
        await this.applyPatch({
            collection: 'critical_unblock_low',
            index: ['contact', contactJid],
            apiVersion: 2,
            operation: 'REMOVE',
            actionField: appstate_js_1.SYNC_ACTION_FIELD.contact,
            actionInner: new Uint8Array(0)
        }, epochAtSend);
    }
}
exports.ContactsService = ContactsService;
//# sourceMappingURL=contacts.js.map