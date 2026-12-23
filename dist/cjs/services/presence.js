"use strict";
// Presence domain service.
//
// Two different wire shapes share this surface (protocol facts):
// 'available'/'unavailable' are global presence stanzas, while
// 'composing'/'recording'/'paused' are per-chat chatstate stanzas that
// require a target chat and carry the sender as `from`. 'recording' is
// a composing chatstate with media="audio".
Object.defineProperty(exports, "__esModule", { value: true });
exports.PresenceService = exports.PRESENCE_SEND_TIMEOUT_MS = void 0;
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const tokens_js_1 = require("../kernel/codec/tokens.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const chats_js_1 = require("./chats.js");
const iq_js_1 = require("./iq.js");
/**
 * HB-1018 addendum 13: a whitespace-only identifier names nobody,
 * yet the length-only/truthy guards below let ' ' depart as a
 * chatstate/subscribe target and surface as a phantom presence id.
 * Identifiers refuse whitespace anywhere (the chats/newsletter
 * shape), inbound and outbound alike.
 */
// HB-1018 addendum 24 / HB-982 addendum 17: control bytes and
// overlong ids name nobody either (shared predicate).
const isNonBlankId = iq_js_1.isCleanIdentifier;
/** HB-1069: bound on one tc-token attach read on the presence path — a token read that never settles must not park a presence send; expiry attaches nothing. */
const TC_TOKEN_ATTACH_TIMEOUT_MS = 5_000;
/** HB-1043 addendum 29: bound on one presence port send — a host sendNode that never settles parked sendPresenceUpdate/presenceSubscribe forever, past dispose. Expiry is a may-still-deliver timeout verdict; the abandoned call stays subscribed through the race. */
exports.PRESENCE_SEND_TIMEOUT_MS = 30_000;
/**
 * HB-1069: validate one tc-token attach node at the
 * presence boundary — the recorded <tctoken t="..."> shape
 * carrying the token bytes, judged like wire data (the
 * messages send-path twin). Anything else answers
 * undefined: no attach, never a malformed node on the wire.
 */
const validatePresenceTcTokenNode = (node) => {
    try {
        if (node === null || typeof node !== 'object' || Array.isArray(node)) {
            return undefined;
        }
        const candidate = node;
        if (candidate.tag !== tokens_js_1.TC_TOKEN_WIRE_TAG) {
            return undefined;
        }
        const attrs = candidate.attrs;
        if (attrs === null || typeof attrs !== 'object' || Array.isArray(attrs)) {
            return undefined;
        }
        const t = attrs['t'];
        if (typeof t !== 'string' || !/^[0-9]{1,12}$/.test(t)) {
            return undefined;
        }
        // HB-1069 addendum 5: the timestamp takes the load
        // guard's domain — a far-future or expired token
        // the store would never read back must not attach
        // here either.
        const timestamp = Number(t);
        if (!(0, chats_js_1.isTcTokenTimestampLive)(timestamp, Math.floor(Date.now() / 1000))) {
            return undefined;
        }
        const content = candidate.content;
        if (!(content instanceof Uint8Array)) {
            return undefined;
        }
        const length = (0, safe_render_js_1.intrinsicByteLength)(content);
        if (length <= 0 || length > chats_js_1.MAX_TC_TOKEN_BYTES) {
            return undefined;
        }
        return { tag: tokens_js_1.TC_TOKEN_WIRE_TAG, attrs: { t }, content: new Uint8Array(content) };
    }
    catch {
        return undefined;
    }
};
/**
 * HB-795 addendum 29: one peer, several spellings (device
 * suffix, leading zeros) — the verbatim id was emitted as a
 * ghost presence identity no canonical lookup could match. The
 * canonical spelling drops the device and the leading zeros.
 * HB-752 addendum 6: it also folds the hosted class — the
 * verbatim server emitted one peer announced hosted and
 * then plain under two ids and two presences keys, so a
 * host store held two slots for one peer. The emit key is
 * the folded class spelling; outbound targets keep their
 * stated form through canonicalPresenceTarget.
 */
const canonicalSpelling = (value) => {
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        return value;
    }
    const user = /^\d+$/.test(parsed.user) ? parsed.user.replace(/^0+(?=\d)/, '') : parsed.user;
    return `${user}@${(0, identity_js_1.foldedUserServer)(parsed.server)}`;
};
/** The sender of a stanza: peer data, so a missing, empty or blank `from` is dropped, never trusted. */
const peerIdOf = (from) => (isNonBlankId(from) ? canonicalSpelling(from) : undefined);
const snapshotPresenceAttrs = (node) => {
    let attrs;
    try {
        const raw = node.attrs;
        attrs = typeof raw === 'object' && raw !== null ? raw : undefined;
    }
    catch {
        return {};
    }
    if (attrs === undefined) {
        return {};
    }
    try {
        return { from: attrs.from, type: attrs.type, participant: attrs.participant, last: attrs.last };
    }
    catch {
        return {};
    }
};
/**
 * HB-752 addendum 3: the `last` attribute of an
 * unavailable presence is the peer's epoch-seconds
 * last-seen stamp, and the recorded value 'deny'
 * states the stamp is hidden. A strict in-range stamp
 * surfaces as lastSeen; 'deny' or any other garbage
 * omits the field (fabricating "seen now" for 'deny'
 * inverted the peer's privacy statement); an absent
 * attribute keeps the receipt-time reading.
 */
const MAX_LAST_SEEN_EPOCH_SECONDS = 4_102_444_800;
const lastSeenMsOf = (last) => {
    if (last === undefined) {
        return undefined;
    }
    let seconds;
    if (typeof last === 'string' && /^\d+$/.test(last)) {
        seconds = Number(last);
    }
    else if (typeof last === 'number') {
        seconds = last;
    }
    return seconds !== undefined && Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= MAX_LAST_SEEN_EPOCH_SECONDS
        ? seconds * 1000
        : null;
};
/**
 * HB-752 addendum 1: presence authority is a user address. A
 * group/newsletter/bare-domain sender states no peer presence,
 * and a chatstate participant only names the typer on a group
 * stanza — on a 1:1 stanza the sender is the typer, so a
 * participant there could only impersonate someone else.
 */
// HB-849 addendum 9: the suffix check alone let a
// non-digit userpart ('abc@s.whatsapp.net') surface as a
// presence identity. A user address carries a digit
// userpart; the canonical spelling strips its device and
// leading zeros at emit.
// HB-849 addendum 12: the digit check carried no length
// cap — a 200-digit userpart surfaced as a presence
// identity no canonical lookup could ever name (every
// sibling binding caps the segment at 32 digits). The
// cap counts significant digits: leading zeros strip
// first, exactly as the canonical spelling at emit and
// the outbound target binding below already judge it.
const isUserAddress = (jid) => {
    const parsed = (0, jid_js_1.parseJid)(jid);
    // HB-752 addendum 5: the user class is judged by
    // classifyAddress, not by the two plain server
    // spellings — a hosted peer ('@hosted' / '@hosted.lid')
    // is a user address the server-only check silently
    // dropped (inbound presence/chatstate, group
    // participants, outbound targets, and a hosted
    // session identity all refused). The digit cap below
    // is unchanged.
    const kind = (0, identity_js_1.classifyAddress)(jid);
    if (parsed === undefined || (kind !== 'user-pn' && kind !== 'user-lid')) {
        return false;
    }
    return /^\d+$/.test(parsed.user) && /^(?:0|[1-9][0-9]{0,31})$/.test(parsed.user.replace(/^0+(?=\d)/, ''));
};
/**
 * HB-849 addendum 26: the group-chatstate sender was
 * bound by suffix alone — 'abc@g.us', a three-segment
 * id or a 200-digit userpart fabricated a typing fact
 * for its participant. The group sender binds like
 * the outbound target (addendum 13): one or two
 * hyphen-joined decimal segments, each within the
 * 32-significant-digit cap, device-stripped and
 * canonicalised like the user branch. Anything else
 * names no group.
 */
const canonicalGroupAddressOf = (jid) => {
    const parsed = (0, jid_js_1.parseJid)(jid);
    if (parsed === undefined || parsed.server !== 'g.us') {
        return undefined;
    }
    const segments = parsed.user.split('-');
    if (segments.length > 2 || segments.some((segment) => !/^\d+$/.test(segment))) {
        return undefined;
    }
    const canonicalSegments = segments.map((segment) => segment.replace(/^0+(?=\d)/, ''));
    // HB-849 addendum 34: a group segment of "0" names
    // no group — the ghost 0@g.us fabricated a typing
    // fact for its participant.
    if (canonicalSegments.some((segment) => !/^(?:0|[1-9][0-9]{0,31})$/.test(segment) || segment === '0')) {
        return undefined;
    }
    return `${canonicalSegments.join('-')}@g.us`;
};
/**
 * HB-795 addendum 32: an outbound presence target departs
 * in canonical spelling — a bare digit string keys as its
 * phone-number address, a device suffix and leading zeros
 * drop (per hyphen segment for group ids), and a target
 * outside the allowed domains, or with a non-digit
 * userpart, names no chat.
 */
const canonicalPresenceTarget = (jid, allowGroup) => {
    const parsed = (0, jid_js_1.parseJid)(jid);
    if (parsed === undefined) {
        // HB-849 addendum 13: the bare branch stripped leading
        // zeros and departed without the 32-digit canonical
        // cap the parsed branch applies — a 100-digit bare
        // target left for a ghost address its parsed spelling
        // refuses. Judge the stripped form by the same cap.
        if (/^\d+$/.test(jid)) {
            const canonical = jid.replace(/^0+(?=\d)/, '');
            if (/^(?:0|[1-9][0-9]{0,31})$/.test(canonical)) {
                return `${canonical}@s.whatsapp.net`;
            }
        }
        throw new errors_js_1.KernelError('service/invalid-request', 'presence target must be a user or group jid', {});
    }
    const segments = parsed.user.split('-');
    const canonicalSegments = segments.map((segment) => (/^\d+$/.test(segment) ? segment.replace(/^0+(?=\d)/, '') : segment));
    // HB-752 addendum 5: same hosted-inclusive user class as isUserAddress.
    const isUser = (0, identity_js_1.classifyAddress)(jid) === 'user-pn' || (0, identity_js_1.classifyAddress)(jid) === 'user-lid';
    const isGroup = parsed.server === 'g.us';
    if ((!isUser && !(allowGroup && isGroup)) ||
        canonicalSegments.some((segment) => !/^(?:0|[1-9][0-9]{0,31})$/.test(segment)) ||
        (isUser && canonicalSegments.length !== 1) ||
        // HB-849 addendum 13: a group id carries at most two
        // hyphen segments (the normalizeGroupId domain) — a
        // three-segment id departed as a ghost group target.
        (isGroup && canonicalSegments.length > 2) ||
        // HB-849 addendum 34: a group segment of "0" names
        // no group — presence departed to the ghost 0@g.us.
        (isGroup && canonicalSegments.some((segment) => segment === '0'))) {
        throw new errors_js_1.KernelError('service/invalid-request', allowGroup ? 'presence target must be a user or group jid' : 'presenceSubscribe requires a user jid', {});
    }
    return `${canonicalSegments.join('-')}@${parsed.server}`;
};
/**
 * Map one chatstate child to a presence type from its pinned tag.
 * Only the first child with a recognised tag counts; anything else
 * (unknown tags, non-node entries) is ignored so a malformed stanza
 * stays silent.
 */
const chatstatePresenceOf = (tag, child) => {
    if (tag === 'paused') {
        return 'paused';
    }
    if (tag !== 'composing') {
        return undefined;
    }
    // HB-1004 addendum 210: the media read is guarded like the tag
    // pin — a composing child whose attrs cannot be read drops
    // itself, never the children behind it.
    let media;
    try {
        media = child.attrs?.media;
    }
    catch {
        return undefined;
    }
    return media === 'audio' ? 'recording' : 'composing';
};
/**
 * HB-1004 addendum 210: the first recognised chatstate in a stanza,
 * walking the children under the iterateChildren contract — each
 * child's tag is read exactly once and pinned, and a hostile child
 * (a throwing/flipping tag getter, a revoked entry) drops only
 * itself while the children behind it still count. The raw loop
 * this replaces re-read child.tag per branch, so one hostile first
 * child threw out of the walk and the valid child behind it never
 * emitted. The walk reproduces the contract locally because
 * iterateChildren's own content/entry Array.isArray probes throw
 * on a revoked proxy, which would end its generator mid-stanza;
 * here every probe is guarded per entry.
 */
/** HB-982 addendum 111: steps the chatstate walk examines before giving up (the sibling examined-budget shape). */
const MAX_CHATSTATE_EXAMINED = 8192;
const firstChatstatePresence = (node) => {
    let content;
    try {
        content = node.content;
    }
    catch {
        return undefined;
    }
    let contentIsArray;
    try {
        contentIsArray = Array.isArray(content);
    }
    catch {
        return undefined;
    }
    if (!contentIsArray) {
        return undefined;
    }
    let iterator;
    try {
        iterator = content[Symbol.iterator]();
    }
    catch {
        return undefined;
    }
    // HB-982 addendum 111: the walk had no examined
    // budget — a hostile iterator yielding junk entries
    // spun it without bound. Every step spends the
    // budget; a recognised chatstate behind a bounded
    // junk prefix still counts.
    // HB-1004 addendum 321: every early exit left the
    // iterator open, so a host generator's finally
    // cleanup never ran and its resources stayed held
    // until GC. A walk that leaves before the iterator
    // reports done closes it (the status-store shape);
    // the close is guarded and best-effort, and a
    // thenable answer is adopted so a rejecting async
    // close cannot surface as an orphan rejection.
    let steps = 0;
    let walkExhausted = false;
    try {
        for (;;) {
            steps += 1;
            if (steps > MAX_CHATSTATE_EXAMINED) {
                return undefined;
            }
            let step;
            try {
                step = iterator.next();
            }
            catch {
                return undefined;
            }
            if (typeof step !== 'object' || step === null) {
                return undefined;
            }
            let entry;
            try {
                if (step.done) {
                    walkExhausted = true;
                    return undefined;
                }
                entry = step.value;
            }
            catch {
                return undefined;
            }
            if (typeof entry !== 'object' || entry === null) {
                continue;
            }
            let entryIsArray;
            try {
                entryIsArray = Array.isArray(entry);
            }
            catch {
                continue;
            }
            if (entryIsArray) {
                continue;
            }
            const child = entry;
            let tag;
            try {
                tag = child.tag;
            }
            catch {
                continue;
            }
            if (typeof tag !== 'string') {
                continue;
            }
            const mapped = chatstatePresenceOf(tag, child);
            if (mapped !== undefined) {
                return mapped;
            }
        }
    }
    finally {
        if (!walkExhausted) {
            try {
                const close = iterator.return;
                if (typeof close === 'function') {
                    const closed = close.call(iterator);
                    if (closed !== null && (typeof closed === 'object' || typeof closed === 'function') && typeof closed.then === 'function') {
                        void Promise.resolve(closed).catch(() => undefined);
                    }
                }
            }
            catch {
                // Cleanup is best-effort; the walk's verdict stands.
            }
        }
    }
};
/** Longest announced presence name (the creds me.name bound). */
const MAX_PRESENCE_NAME_LENGTH = 1024;
// HB-914 addendum 11: control, C1, bidi and zero-width characters
// are not display-name content (the creds me.name class) — a
// custom port whose creds() bypasses the creds boundary could
// otherwise announce them verbatim.
const PRESENCE_NAME_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/**
 * HB-914 addendum 11: the announced name is the '@'-stripped form,
 * and it rides the stanza only when something remains — a name
 * that strips to empty (or to whitespace, or past the length cap,
 * or carrying forbidden bytes) is the unnamed session HB-1035
 * addendum 14 announces without the attribute, never name="".
 */
const announcedPresenceName = (name) => {
    if (typeof name !== 'string') {
        return undefined;
    }
    const stripped = name.replace(/@/g, '');
    if (stripped.trim().length === 0 || stripped.length > MAX_PRESENCE_NAME_LENGTH || PRESENCE_NAME_FORBIDDEN.test(stripped)) {
        return undefined;
    }
    return stripped;
};
/**
 * HB-899 addendum 11: a typeof verdict accepts a revoked callable
 * as a live unsubscribe handle — every call then throws, so the
 * subscription can never be released. A live function answers
 * getPrototypeOf; a revoked one throws. Liveness is part of the
 * handle verdict at start.
 */
const isLiveFunction = (value) => {
    if (typeof value !== 'function') {
        return false;
    }
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
/** HB-1004 addendum 211: Array.isArray itself throws on a revoked proxy; an unreadable value is not an array. */
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
/** HB-1004 addendum 211: a revoked-proxy error makes the catch-block instanceof throw raw; an unprobeable value is not a KernelError. */
const isKernelError = (value) => {
    try {
        return value instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
class PresenceService {
    port;
    bus;
    name = 'presence';
    presenceUnsubscribe;
    chatstateUnsubscribe;
    /**
     * HB-899 addendum 14: the subscription generation and
     * the started latch. dispose() cleared each handle
     * before calling it, so a throwing unsubscribe was lost
     * forever — the orphaned handler passed the
     * handle-presence guard again after restart and emitted
     * twice. Handles now survive a failed release for the
     * next dispose/start retry, and the generation keeps a
     * handler whose release never landed inert.
     */
    subscriptionGeneration = 0;
    started = false;
    /**
     * HB-631 addendum 6: the disposed latch, separate
     * from `started` — dispose() only silenced the
     * inbound handlers, so sendPresenceUpdate,
     * presenceSubscribe and the self-echo emit still
     * departed from a disposed service. Sending before
     * the first start() stays legal (the latch starts
     * clear); a dispose refuses outbound work until the
     * next start().
     */
    disposedFlag = false;
    /**
     * HB-631 addendum 15: the outbound lifecycle epoch.
     * The latch refuses sends STARTED after a dispose,
     * but a send already waiting on its tc-token attach
     * departed from the disposed service, and across a
     * dispose -> start cycle its self-echo regressed
     * the host's presence store. Outbound calls pin the
     * epoch at their head; dispose and a revive start
     * move it. (The inbound side already rides
     * subscriptionGeneration.)
     */
    lifecycleEpoch = 0;
    /** HB-1043 addendum 29: dispose waiters for in-flight port sends — each send registers one and removes it as its race settles; dispose() fires and clears the set so a parked send settles with the disposed verdict instead of outliving the service. */
    sendDisposeWaiters = new Set();
    assertLive() {
        if (this.disposedFlag) {
            throw new errors_js_1.KernelError('service/disposed', 'the presence service was disposed', {});
        }
    }
    epochCurrent(epochAtSend) {
        return this.lifecycleEpoch === epochAtSend;
    }
    /** Refuse a send that would depart from a dead lifecycle epoch. */
    assertEpoch(epochAtSend) {
        if (!this.epochCurrent(epochAtSend)) {
            throw new errors_js_1.KernelError('service/disposed', 'the presence service was disposed', {});
        }
    }
    /**
     * HB-1004 addendum 187: the bus emit slot, snapshotted and
     * bound at construction. emitPresence read `this.bus?.emit`
     * live on every call — a bus whose emit getter turned
     * hostile after construction threw raw AFTER the stanza
     * had already departed.
     */
    busEmit;
    /**
     * HB-1004 addendum 211: the port slots, snapshotted
     * and bound at construction (the busEmit shape) —
     * the constructor validated onNode/sendNode/creds
     * once and every call site then read them live off
     * the port, so a getter flipping after construction
     * threw raw mid-send.
     */
    portOnNode;
    portSendNode;
    portCreds;
    /**
     * HB-1069: the optional tc-token attach-node port,
     * snapshotted like the required slots. Absent on a port
     * without a token store — targeted presence stanzas then
     * depart without a token node, as before.
     */
    portBuildTcTokenNode;
    constructor(port, bus) {
        this.port = port;
        this.bus = bus;
        // HB-814: refuse a missing port at construction with a
        // structured error instead of letting start() throw a raw
        // TypeError (mirrors the HB-776/HB-785 service guards).
        if (typeof port !== 'object' || port === null || isArrayValue(port)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService requires a session port', {});
        }
        // HB-975 addendum 54: the required port slots
        // (onNode/sendNode/creds) and the bus were never
        // validated — a port {} constructed cleanly and
        // sendPresenceUpdate died raw after the stanza
        // had departed. HB-1004 addendum 158: the slot
        // reads are pinned under a guard.
        const boundSlots = new Map();
        for (const slot of ['onNode', 'sendNode', 'creds']) {
            let slotValue;
            try {
                slotValue = port[slot];
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', `PresenceService port.${slot} could not be read`, {});
            }
            if (!isLiveFunction(slotValue)) {
                throw new errors_js_1.KernelError('service/invalid-request', `PresenceService port.${slot} must be a function`, {});
            }
            try {
                boundSlots.set(slot, slotValue.bind(port));
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', `PresenceService port.${slot} could not be bound`, {});
            }
        }
        this.portOnNode = boundSlots.get('onNode');
        this.portSendNode = boundSlots.get('sendNode');
        this.portCreds = boundSlots.get('creds');
        // HB-1069: the optional tc-token port takes the same
        // snapshot discipline — absent stays absent, a
        // present-but-non-function slot is a host mistake
        // refused at construction, and the live slot is the
        // bound snapshot, never a later getter answer.
        let tcTokenSlot;
        try {
            tcTokenSlot = port['buildTcTokenNode'];
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService port.buildTcTokenNode could not be read', {});
        }
        if (tcTokenSlot !== undefined && !isLiveFunction(tcTokenSlot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService port.buildTcTokenNode must be a function when supplied', {});
        }
        this.portBuildTcTokenNode =
            tcTokenSlot === undefined
                ? undefined
                : (jid) => (0, thenable_js_1.adoptThenable)(tcTokenSlot.call(port, jid));
        if (bus !== undefined) {
            if (typeof bus !== 'object' || bus === null || isArrayValue(bus)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService bus must be an event bus with an emit() method', {});
            }
            let emitSlot;
            try {
                emitSlot = bus.emit;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService bus.emit could not be read', {});
            }
            if (!isLiveFunction(emitSlot)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService bus must be an event bus with an emit() method', {});
            }
            try {
                this.busEmit = emitSlot.bind(bus);
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService bus.emit could not be bound', {});
            }
        }
    }
    /**
     * HB-1004 addendum 211: subscribe through the bound
     * slot, wrapped — a host onNode throwing
     * synchronously escaped start() raw instead of the
     * structured refusal its handle verdicts take.
     */
    subscribePresence(tag, handler) {
        let unsubscribe;
        try {
            unsubscribe = this.portOnNode(tag, handler);
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService port onNode threw when subscribing', {});
        }
        if (!isLiveFunction(unsubscribe)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService port onNode must return an unsubscribe function', {});
        }
        return unsubscribe;
    }
    /**
     * HB-1004 addendum 211: send through the bound slot,
     * wrapped — a host sendNode throwing synchronously
     * escaped raw; a structured failure passes through,
     * anything else is the send verdict.
     * HB-676 addendum 132: sendNode is typed void, so an
     * async host implementation is type-legal — its
     * discarded result orphaned the rejection and the
     * caller resolved before the stanza departed (the
     * self-echo announced a presence that never left).
     * The send is awaited and an async failure takes
     * the same send verdict as a sync throw.
     */
    async sendPresenceNode(node, epochAtSend) {
        await this.attachTcToken(node);
        // HB-631 addendum 15: the attach await can span a
        // dispose (or a whole dispose -> start cycle) —
        // a stanza that has not departed yet must not
        // depart from the dead epoch.
        this.assertLive();
        this.assertEpoch(epochAtSend);
        // HB-1043 addendum 29: the port await is bounded and
        // dispose-settled — an async host sendNode that never
        // settles used to park this send (and its caller)
        // forever with no verdict, and dispose() did not
        // settle it either. The race carries the send, the
        // bound, and a per-send dispose waiter; the timer is
        // owned here and cleared as the race settles.
        let timer;
        let onDisposed;
        try {
            const ack = await Promise.race([
                (0, thenable_js_1.adoptThenable)(this.portSendNode(node)),
                new Promise((_resolve, reject) => {
                    timer = setTimeout(() => {
                        reject(new errors_js_1.KernelError('service/send-timeout', `the session port did not settle a presence send within ${exports.PRESENCE_SEND_TIMEOUT_MS} ms and may still deliver`, {
                            timeoutMs: exports.PRESENCE_SEND_TIMEOUT_MS,
                            mayStillDeliver: true
                        }));
                    }, exports.PRESENCE_SEND_TIMEOUT_MS);
                }),
                new Promise((_resolve, reject) => {
                    onDisposed = () => {
                        reject(new errors_js_1.KernelError('service/disposed', 'the presence service was disposed', {}));
                    };
                    this.sendDisposeWaiters.add(onDisposed);
                })
            ]);
            // HB-676 addendum 179 (fix1886): a false/null ack is
            // the port's definitive "not sent" verdict — the
            // send used to resolve and the self-echo announced a
            // presence that never left. It takes the throw path
            // below, before any echo; a void ack stays lawful.
            // HB-676 addendum 231 (fix2030): every other
            // primitive/array ack is the same refusal; a
            // non-array object ack stays lawful.
            if (ack !== undefined && (typeof ack !== 'object' || ack === null || isArrayValue(ack))) {
                throw new errors_js_1.KernelError('service/send-failed', 'the session port refused a presence stanza', {});
            }
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/send-failed', 'the session port threw when a presence stanza was sent', {});
        }
        finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
            if (onDisposed !== undefined) {
                this.sendDisposeWaiters.delete(onDisposed);
            }
        }
    }
    /**
     * HB-1069: attach the peer's stored trusted-contact
     * token to one targeted presence stanza (a subscribe or
     * a chatstate naming a regular user). The attach is
     * best-effort beside the presence verdict: the read is
     * bounded, every failure degrades to "no token node",
     * and the node the port answers is validated at this
     * boundary (the recorded <tctoken t="..."> shape, token
     * bytes within the stored-token cap) and copied before
     * it rides the stanza. An untargeted stanza (the global
     * available/unavailable announce) and a non-regular
     * target attach nothing.
     */
    async attachTcToken(node) {
        if (this.portBuildTcTokenNode === undefined) {
            return;
        }
        let target;
        try {
            target = node.attrs?.['to'];
        }
        catch {
            return;
        }
        if (typeof target !== 'string' || !(0, chats_js_1.isTcTokenRegularUser)(target)) {
            return;
        }
        let tokenNode;
        let timer;
        try {
            tokenNode = await Promise.race([
                this.portBuildTcTokenNode(target),
                new Promise((resolve) => {
                    timer = setTimeout(() => resolve(undefined), TC_TOKEN_ATTACH_TIMEOUT_MS);
                })
            ]);
        }
        catch {
            return;
        }
        finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
        const validated = validatePresenceTcTokenNode(tokenNode);
        if (validated === undefined) {
            return;
        }
        const content = node.content;
        if (Array.isArray(content)) {
            content.push(validated);
        }
        else if (content === undefined) {
            node.content = [validated];
        }
    }
    start() {
        if (this.started) {
            return;
        }
        // HB-899 addendum 14: handles retained by a failed
        // dispose are released before subscribing again —
        // stacking a fresh pair over an unreleased one is
        // what doubled every emit. A release that still
        // fails refuses the start (the notifications shape).
        if (this.presenceUnsubscribe !== undefined || this.chatstateUnsubscribe !== undefined) {
            this.releaseRetained();
            if (this.presenceUnsubscribe !== undefined || this.chatstateUnsubscribe !== undefined) {
                throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService previous subscription could not be released', {});
            }
        }
        const generation = this.subscriptionGeneration + 1;
        this.subscriptionGeneration = generation;
        // HB-889: subscribe into locals and commit only when BOTH
        // subscriptions exist — when the chatstate subscription
        // threw, the presence handle used to stay assigned, so the
        // idempotency guard above read the half-started service as
        // started and a retry returned normally without ever
        // subscribing chatstate. On failure the first subscription
        // is rolled back and a retry starts from zero.
        const presenceUnsubscribe = this.subscribePresence('presence', (node) => {
            // HB-899 addendum 11: a subscription whose handle
            // was refused at start (or already released by
            // dispose) stays registered at a port that handed
            // back a dead handle — it must stay inert, never
            // emit for a service that is not started.
            // HB-899 addendum 14: the generation is the guard —
            // a retained handle keeps the field set while the
            // service is stopped, so handle presence alone
            // no longer proves this handler is the live one.
            if (!this.started || generation !== this.subscriptionGeneration) {
                return;
            }
            try {
                this.handlePresence(node);
            }
            catch {
                // Peer data must never break the receive loop: a stanza
                // that cannot be read is dropped, not thrown.
            }
        });
        let chatstateUnsubscribe;
        try {
            chatstateUnsubscribe = this.subscribePresence('chatstate', (node) => {
                if (!this.started || generation !== this.subscriptionGeneration) {
                    return;
                }
                try {
                    this.handleChatstate(node);
                }
                catch {
                    // See above.
                }
            });
        }
        catch (error) {
            this.subscriptionGeneration += 1;
            try {
                (0, thenable_js_1.settleThenable)(presenceUnsubscribe());
            }
            catch {
                // HB-899 addendum 14: a rollback release that
                // throws retains the handle for the next
                // start/dispose retry instead of losing it.
                this.presenceUnsubscribe = presenceUnsubscribe;
            }
            throw error;
        }
        this.presenceUnsubscribe = presenceUnsubscribe;
        this.chatstateUnsubscribe = chatstateUnsubscribe;
        this.started = true;
        // HB-631 addendum 15: a revive moves the outbound
        // epoch — sends pinned before the dispose stay
        // dead in the new lifecycle.
        if (this.disposedFlag) {
            this.lifecycleEpoch += 1;
        }
        this.disposedFlag = false;
    }
    /**
     * HB-899 addendum 14: attempt both retained handles; a
     * handle clears only when its release lands (no sync
     * throw), so a failed release is retried by the next
     * dispose()/start() instead of being lost. Every handle
     * is attempted in this pass regardless.
     */
    releaseRetained() {
        const attempts = [
            [this.presenceUnsubscribe, () => { this.presenceUnsubscribe = undefined; }],
            [this.chatstateUnsubscribe, () => { this.chatstateUnsubscribe = undefined; }]
        ];
        for (const [unsubscribe, clear] of attempts) {
            // HB-899 addendum 21 (fix1639): a handle revoked
            // after start answered typeof 'function', threw on
            // every release attempt, and stayed retained —
            // bricking every restart. A handle that is not
            // live at release is treated as released (the
            // groups settleUnsubscribe discipline); the
            // generation guard keeps its handler inert.
            if (!isLiveFunction(unsubscribe)) {
                clear();
                continue;
            }
            try {
                // HB-676 addendum 77: the inline one-level settle
                // discarded whatever then() returned, orphaning a
                // multi-level thenable's deepest rejection. The
                // kernel settle recurses to the end.
                (0, thenable_js_1.settleThenable)(unsubscribe());
                clear();
            }
            catch {
                // The entry stays so a later dispose/start
                // retries it; the generation guard keeps its
                // handler inert meanwhile.
            }
        }
    }
    dispose() {
        // HB-1043 addendum 29: settle parked port sends with
        // the disposed verdict before releasing handles.
        for (const waiter of this.sendDisposeWaiters) {
            waiter();
        }
        this.sendDisposeWaiters.clear();
        // HB-899 addendum 14: stop first — the generation
        // move silences both handlers before any release
        // runs, so a release that cannot land never leaves
        // a disposed service emitting.
        this.disposedFlag = true;
        this.started = false;
        this.lifecycleEpoch += 1;
        this.subscriptionGeneration += 1;
        this.releaseRetained();
    }
    handlePresence(node) {
        const attrs = snapshotPresenceAttrs(node);
        const from = peerIdOf(attrs.from);
        if (from === undefined || !isUserAddress(from)) {
            return;
        }
        const rawType = attrs.type;
        // A stanza without a type attribute is the wire's default shape
        // and means the peer is available; the type attribute is only
        // written for the other states and the handshakes.
        // HB-752 addendum 2: only a truly absent type takes that
        // default — a present-but-empty or non-string type used to
        // collapse into the absent path and fabricate an
        // availability the stanza never stated. A malformed type
        // states nothing and is dropped.
        if (rawType === undefined) {
            this.emitPresence(from, 'available');
            return;
        }
        if (typeof rawType !== 'string' || rawType.length === 0) {
            return;
        }
        // Subscription handshakes (subscribe/subscribed/unsubscribe and
        // friends) carry no presence state of their own; only the
        // server's availability answer is surfaced.
        if (rawType !== 'available' && rawType !== 'unavailable') {
            return;
        }
        // HB-752 addendum 3: an unavailable stanza's
        // `last` stamp is the peer's last-seen fact —
        // surface it, omit it for 'deny'/garbage, and
        // keep the receipt time only when the stanza
        // states no stamp at all.
        this.emitPresence(from, rawType, rawType === 'unavailable' ? lastSeenMsOf(attrs.last) : undefined);
    }
    handleChatstate(node) {
        const attrs = snapshotPresenceAttrs(node);
        const from = peerIdOf(attrs.from);
        if (from === undefined) {
            return;
        }
        // A group chatstate is addressed from the group JID, but the
        // peer actually typing is named by the participant attribute.
        // HB-752: without a participant there is no typer to name, so
        // the stanza is dropped instead of attributing the typing
        // state to the group itself. The 1:1 fallback to `from` stays.
        const participant = attrs.participant;
        const hasParticipant = isNonBlankId(participant);
        // HB-849 addendum 26: the group sender binds to
        // the canonical group domain, not the '@g.us'
        // suffix — a ghost group states no typing fact.
        const groupFrom = canonicalGroupAddressOf(from);
        if (groupFrom !== undefined) {
            // HB-752 addendum 1: on a group stanza only a user
            // participant names the typer — a newsletter/group/
            // bare-domain participant is no typer at all.
            if (!hasParticipant || !isUserAddress(participant)) {
                return;
            }
        }
        else if (!isUserAddress(from)) {
            return;
        }
        // HB-752 addendum 1: a 1:1 stanza's sender is the typer;
        // its participant attribute is ignored, never trusted to
        // name a third party.
        // HB-795 addendum 29: the emitted actor is the
        // canonical spelling, like the presence sender.
        const actor = groupFrom !== undefined && hasParticipant ? canonicalSpelling(participant) : from;
        // HB-1004 addendum 210: the guarded walk pins each
        // child's tag once and drops only the hostile child.
        const mapped = firstChatstatePresence(node);
        if (mapped !== undefined) {
            // HB-752 addendum 4: the recorded shape keeps two
            // slots — `id` names the chat, the `presences`
            // key names the typer. A group chatstate used to
            // put the participant in both, so the group the
            // typing happened in never reached the host and
            // the same typer in two groups produced two
            // identical payloads.
            this.emitPresence(groupFrom ?? from, mapped, undefined, actor);
        }
    }
    /**
     * HB-1004 addendum 200: snapshot the session identity
     * under a guard — a creds/me/id/name getter throwing
     * escaped raw before the not-authenticated verdict
     * could form. An identity that cannot be read is an
     * identity not known.
     */
    snapshotIdentity(what) {
        let meId;
        let name;
        try {
            const me = this.portCreds()?.me;
            meId = me?.id;
            name = me?.name;
        }
        catch {
            throw new errors_js_1.KernelError('service/not-authenticated', `cannot send a ${what} before the session identity is known`, {});
        }
        // HB-849 addendum 23: the outbound identity binds like
        // the inbound sender — a group/newsletter/bare-domain
        // me.id from a custom port departed as the chatstate
        // `from` and keyed the self-echo under a ghost. A
        // device or leading-zero spelling still binds (the
        // emit canonicalises it); anything outside the user
        // domains is an identity not known.
        if (!isNonBlankId(meId) || !isUserAddress(meId)) {
            throw new errors_js_1.KernelError('service/not-authenticated', `cannot send a ${what} before the session identity is known`, {});
        }
        return { id: meId, name };
    }
    // HB-752 addendum 4: `id` is the chat slot and
    // `actorId` the typer slot of the presences map;
    // they coincide for presence stanzas, 1:1
    // chatstates and the self-echo.
    emitPresence(id, lastKnownPresence, lastSeenMs, actorId = id, epochAtSend) {
        // HB-1004 addendum 209: a host emit that throws
        // synchronously (or returns a rejecting
        // thenable) loses this event only — it used to
        // escape raw after the stanza had departed,
        // failing a send that already landed.
        // HB-631 addendum 6: no emit leaves a disposed
        // service.
        // HB-631 addendum 15: the outbound self-echo also
        // publishes only while its send's epoch stands —
        // an echo from before a dispose -> start cycle
        // regressed the host store over the new
        // lifecycle's own echo. Inbound emits pass no
        // epoch: their handlers are generation-bound.
        if (this.disposedFlag || (epochAtSend !== undefined && !this.epochCurrent(epochAtSend)) || this.busEmit === undefined) {
            return;
        }
        try {
            (0, thenable_js_1.settleThenable)(this.busEmit('presence.update', {
                id,
                // HB-752 addendum 3: a null stamp omits
                // lastSeen entirely; an absent one is
                // the receipt time.
                presences: { [actorId]: { lastKnownPresence, ...(lastSeenMs === null ? {} : { lastSeen: lastSeenMs ?? Date.now() }) } }
            }));
        }
        catch {
            // A throwing host bus loses this event only.
        }
    }
    async sendPresenceUpdate(type, jid) {
        this.assertLive();
        // HB-631 addendum 15: pin the outbound epoch.
        const epochAtSend = this.lifecycleEpoch;
        if (type === 'available' || type === 'unavailable') {
            // HB-729 addendum 41: available/unavailable are
            // global stanzas with no target — a jid handed to
            // this branch was silently ignored, so a host
            // asking for targeted presence got a global
            // announce and a success verdict. Refuse it.
            if (jid !== undefined) {
                throw new errors_js_1.KernelError('service/invalid-request', `presence type "${type}" is a global presence and takes no target jid`, { type });
            }
            // HB-686: without a known session identity there is no id
            // to attribute the self-echo to; sending anyway produced a
            // phantom presence.update with an empty id. The chatstate
            // branch below refuses the same state, so refuse here too.
            // HB-1004 add. 37: snapshot the identity fields exactly
            // once — the guard read me.id and the emit read it again,
            // so a getter flipping to '' between the reads emitted
            // the phantom empty-id presence.update HB-686 prevents
            // (and a non-string name would throw raw on replace).
            const { id: meId, name } = this.snapshotIdentity('presence update');
            // HB-914 addendum 11: strip first, then judge —
            // a name of '@' used to depart as name="" present
            // but empty.
            const announcedName = announcedPresenceName(name);
            await this.sendPresenceNode({
                tag: 'presence',
                attrs: { type, ...(announcedName !== undefined ? { name: announcedName } : {}) }
            }, epochAtSend);
            // HB-795 addendum 38: the self-echo rode the creds
            // id verbatim — a device-form own id keyed the
            // host's presence store under a ghost identity —
            // and its presences map was empty, so the own
            // state never recorded under the canonical key
            // the inbound shape uses. Echo through the same
            // emit the inbound path uses: canonical id, and
            // the sent type as the last known presence.
            this.emitPresence(canonicalSpelling(meId), type, undefined, canonicalSpelling(meId), epochAtSend);
            return;
        }
        // HB-761: only the recorded chatstate types may reach the
        // wire; any other value (a JS caller's 'typing', 'online' or
        // a number) used to be forwarded verbatim as the child tag.
        if (type !== 'composing' && type !== 'recording' && type !== 'paused') {
            throw new errors_js_1.KernelError('service/invalid-request', `presence type "${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(type), 512)}" is not a recorded presence or chatstate type`, {});
        }
        // HB-867: the guard must refuse every jid that is not a
        // non-empty string, not just the falsy ones — a truthy
        // non-string (42, {}) passed `!jid`, and the encoder then
        // dropped the `to` attribute, so an untargeted chatstate
        // departed while the call resolved as a success.
        if (!isNonBlankId(jid)) {
            throw new errors_js_1.KernelError('service/invalid-request', `presence type "${type}" is a chatstate and requires a target jid`, { type });
        }
        // HB-795 addendum 32: the target departed
        // verbatim — a leading-zero or device spelling
        // addressed a ghost chat, and a newsletter
        // address departed as a chatstate target.
        const target = canonicalPresenceTarget(jid, true);
        const { id: meId } = this.snapshotIdentity('chatstate');
        await this.sendPresenceNode({
            tag: 'chatstate',
            // HB-795 addendum 42: the target and the self-echo
            // depart canonical, but `from` rode verbatim — a
            // device-form own id addressed the chatstate from
            // a ghost spelling of the sender.
            attrs: { from: canonicalSpelling(meId), to: target },
            content: [
                {
                    tag: type === 'recording' ? 'composing' : type,
                    attrs: type === 'recording' ? { media: 'audio' } : {}
                }
            ]
        }, epochAtSend);
    }
    async presenceSubscribe(jid) {
        this.assertLive();
        // HB-631 addendum 15: pin the outbound epoch.
        const epochAtSend = this.lifecycleEpoch;
        // HB-867: this fire-and-forget send has no response that
        // could fail loudly, so an unguarded jid went out with its
        // `to` dropped by the encoder (non-string) or empty
        // verbatim — and the call still resolved as a success.
        // Refuse anything but a non-empty string at the boundary.
        if (!isNonBlankId(jid)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'presenceSubscribe requires a non-empty string jid', {});
        }
        // HB-795 addendum 32: a subscription names a
        // peer — the target binds to the user domain in
        // canonical spelling instead of departing
        // verbatim to a group or ghost address.
        const target = canonicalPresenceTarget(jid, false);
        await this.sendPresenceNode({
            tag: 'presence',
            attrs: { to: target, type: 'subscribe' }
        }, epochAtSend);
    }
}
exports.PresenceService = PresenceService;
//# sourceMappingURL=presence.js.map