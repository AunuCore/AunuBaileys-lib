"use strict";
// Inbound notification service.
//
// The server pushes state changes as <notification> stanzas: group
// membership and metadata changes, chat changes, and app-state dirty
// marks. Without a subscriber these stanzas fall through the session
// router unparsed. The ack is NOT this service's to send: the client
// core acks every notification stanza after the stanza handlers ran
// (HB-1035 addendum 1), whether or not a host constructs this
// service, so acking here as well would ack the same stanza twice.
// This service only parses and emits; a host wiring it over a port
// whose core does not ack notifications must ack them itself.
//
// Notifications are peer input: every attribute and child is guarded
// before use, malformed shapes skip only the part they corrupt, and
// nothing in the parse path may throw out of the handler.
Object.defineProperty(exports, "__esModule", { value: true });
exports.NotificationsService = exports.lowPreKeyCountFromNotification = void 0;
const errors_js_1 = require("../kernel/errors.js");
const groups_js_1 = require("./groups.js");
const iq_js_1 = require("./iq.js");
/** Bounded fan-out: one stanza never produces unbounded work. */
const MAX_CHILDREN = 1024;
const MAX_PARTICIPANTS = 1024;
/** HB-982 addendum 10: total participant/item ids one stanza may emit across all its children. */
const MAX_TOTAL_PARTICIPANTS = 65_536;
/** Remaining pre-key count below which the server asks for a top-up (recorded threshold). */
const MIN_PREKEY_COUNT = 5;
/** Longest disappearing-message duration the server offers (90 days). */
const MAX_EPHEMERAL_DURATION_SECONDS = 7_776_000;
/**
 * HB-657: a group notification is only meaningful from the group it
 * describes (its state changes are addressed from the group JID, with
 * the acting member in the stanza's participant attribute) or from
 * the server. Any other sender is not authoritative for group state,
 * so its stanza is acked but never turned into events.
 */
/**
 * HB-657 addendum 2: a bare-domain sender ('@g.us', '@newsletter',
 * '@lid') carries no userpart and names nobody, yet the suffix-only
 * authority checks below accepted it as the group/channel/peer it
 * suffix-matched. Every authority branch requires a non-empty
 * userpart (the server address itself is the one exception).
 */
const hasUserpart = (jid) => jid.indexOf('@') > 0;
/**
 * HB-1018 addendum 13: a whitespace-only identifier names nobody,
 * yet the truthy guards below acked/emitted/called back for ' ' —
 * an ack to ' ' id ' ', a ghost blocklist/device jid, a dirty mark
 * for collection ' '. A blank inbound field counts as absent:
 * identifiers refuse whitespace anywhere (the chats/newsletter
 * shape); display text (a group subject, a reaction) refuses only
 * a trim-empty value.
 */
// HB-1018 addendum 24 / HB-982 addendum 17: control bytes and
// overlong ids name nobody either (shared predicate) — a stanza
// from/to a control-byte address is neither emitted nor acked.
const isNonBlankId = iq_js_1.isCleanIdentifier;
const isNonBlankText = (value) => typeof value === 'string' && value.trim().length > 0;
const isGroupNotificationSender = (node, from) => {
    if ((0, iq_js_1.isServerJid)(from)) {
        return true;
    }
    if (!hasUserpart(from) || !from.endsWith('@g.us')) {
        return false;
    }
    const participant = (0, iq_js_1.attrOf)(node, 'participant');
    return (participant === undefined ||
        (hasUserpart(participant) && (participant.endsWith('@s.whatsapp.net') || participant.endsWith('@lid'))));
};
const PARTICIPANT_ACTIONS = ['add', 'remove', 'promote', 'demote', 'leave'];
/**
 * HB-875: the recorded device-change element tags of a devices
 * notification. The first child used to be trusted as the change
 * action whatever its tag, so a non-change child (an <error>, say)
 * that carried <device> elements fired the host callback with a
 * fabricated action.
 */
const DEVICE_CHANGE_TAGS = ['add', 'remove', 'update'];
/**
 * Strict non-negative integer parse for server-supplied values
 * that are surfaced to the host as facts (HB-856/HB-859): unlike
 * sanitizeInt, which collapses garbage to its fallback, a value
 * that is not a finite non-negative number (or a non-empty string
 * that parses to one) is rejected as undefined, so the caller can
 * skip the update entirely instead of surfacing a fabricated 0
 * the server never sent.
 */
const strictNonNegativeInt = (value) => {
    // HB-874 add. 1: only a plain decimal integer states a count or a
    // stamp. Number() alone would also accept hex ('0x10'),
    // fractions ('1.5'), exponents ('1e3'), whitespace (' ' -> 0)
    // and unsafe integers (rounded), and truncating or clamping
    // those would fabricate a value the server never sent — the
    // same decimal-strict shape the group/community parsers use.
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    }
    if (typeof value !== 'string' || !/^\d+$/.test(value)) {
        return undefined;
    }
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
};
const isParticipantAction = (tag) => PARTICIPANT_ACTIONS.includes(tag);
/**
 * HB-904: read a low pre-key count out of an `encrypt` notification
 * stanza, or undefined when the stanza carries no usable low count.
 * The session layer (Client) reuses this directly on its notification
 * route: NotificationsService is never constructed in-tree, so its
 * onPreKeyCountLow callback has no consumer — without this shared
 * read, a mid-connection low-count report would never trigger a
 * top-up. The stanza must come from the server, and the count must
 * parse strictly (a garbage count collapsed to 0 used to fire a
 * spurious top-up request, HB-874).
 */
const lowPreKeyCountFromNotification = (node, from) => {
    if (!(0, iq_js_1.isServerJid)(from)) {
        return undefined;
    }
    const value = (0, iq_js_1.attrOf)((0, iq_js_1.childOf)(node, 'count'), 'value');
    if (value === undefined) {
        return undefined;
    }
    const count = strictNonNegativeInt(value);
    return count !== undefined && count < MIN_PREKEY_COUNT ? count : undefined;
};
exports.lowPreKeyCountFromNotification = lowPreKeyCountFromNotification;
class NotificationsService {
    port;
    bus;
    name = 'notifications';
    offs = [];
    options;
    constructor(port, bus, options = {}) {
        this.port = port;
        this.bus = bus;
        // HB-786: a null port used to be stored verbatim and surface
        // as a raw TypeError on the first start() (port.onNode), so
        // refuse it at construction with a structured error instead
        // (mirrors HB-776 GroupsService).
        if (typeof port !== 'object' || port === null) {
            throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService requires a session port', {});
        }
        // HB-775: a null options object used to be stored verbatim
        // (the default only covers undefined) and its first callback
        // deref threw a raw TypeError that handle() swallowed while
        // still acking the stanza — the host's callbacks vanished
        // silently. Refuse it at construction instead.
        if (typeof options !== 'object' || options === null) {
            throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService options must be an object when provided', {});
        }
        // HB-775 add. 1 / HB-1004 add. 7: snapshot each callback
        // exactly once and validate it here. A non-function callback
        // used to be stored verbatim; its first deref threw a
        // TypeError that handle() swallowed, dropping every later
        // child of the stanza while still acking it — and a caller
        // mutating the options object after construction reached
        // the same hole with a callback that was valid at the gate.
        const snapshot = {};
        for (const field of ['onAppStateDirty', 'onDevicesUpdate', 'onPreKeyCountLow', 'onDisappearingMode']) {
            const callback = options[field];
            if (callback !== undefined && typeof callback !== 'function') {
                throw new errors_js_1.KernelError('service/invalid-request', `NotificationsService options.${field} must be a function when provided`, { field });
            }
            if (callback !== undefined) {
                Object.assign(snapshot, { [field]: callback });
            }
        }
        this.options = snapshot;
    }
    /**
     * HB-676 add. 27: host callbacks may be async (the option types
     * are `=> void`, which an async function satisfies), so a
     * rejecting callback used to escape as an unhandled rejection —
     * handle()'s try/catch only ever saw synchronous throws. Capture
     * the return value and swallow a thenable's rejection; a
     * synchronous throw is isolated the same way so one bad callback
     * cannot drop the stanza's remaining children.
     */
    invokeCallback(callback, ...args) {
        if (callback === undefined) {
            return;
        }
        try {
            const result = callback(...args);
            if (result && (typeof result === 'object' || typeof result === 'function') && typeof result.then === 'function') {
                void Promise.resolve(result).catch(() => { });
            }
        }
        catch {
            // A host callback failure never costs the stanza its core ack
            // or its remaining children.
        }
    }
    start() {
        if (this.offs.length > 0) {
            return;
        }
        const off = this.port.onNode('notification', (node) => {
            void this.handle(node).catch(() => {
                // handle() guards its whole body; this catch is the
                // last line against an orphaned rejection escaping
                // into the receive loop.
            });
        });
        this.offs.push(off);
    }
    dispose() {
        for (const off of this.offs.splice(0)) {
            off();
        }
    }
    async handle(node) {
        const from = (0, iq_js_1.attrOf)(node, 'from');
        const id = (0, iq_js_1.attrOf)(node, 'id');
        try {
            // HB-947: a stanza with a sender but no id used to be
            // parsed and emitted yet could never be acked (an ack
            // names the stanza by id), so every redelivery re-emitted
            // the same events forever. An ack without an id is not a
            // recorded wire shape — the core ack cannot name such a
            // stanza either — so it is skipped entirely instead, like
            // a stanza with no sender. The ack itself is the client
            // core's (HB-1035 addendum 1); see the file header.
            if (isNonBlankId(from) && isNonBlankId(id)) {
                this.parse(node, from);
            }
        }
        catch {
            // The parse helpers are defensive by construction; anything
            // that still slips through must not break the receive loop
            // or cost the stanza the core ack that follows the handlers.
        }
    }
    parse(node, from) {
        // HB-657 addendum 2: no authority branch may fire for a
        // bare-domain sender with an empty userpart.
        if (!(0, iq_js_1.isServerJid)(from) && !hasUserpart(from)) {
            return;
        }
        const type = (0, iq_js_1.attrOf)(node, 'type');
        // The group notification type on the wire is 'w:gp2'. 'w:g2' is
        // the group iq namespace, not a verified notification type; it
        // stays accepted as an alias because the parse is identical, the
        // stanza is acked either way, and dropping it would silently
        // discard any peer that does send it.
        if (type === 'w:gp2' || type === 'w:g2') {
            if (isGroupNotificationSender(node, from)) {
                this.parseGroupNotification(node, from);
            }
        }
        else if (type === 'w:chat') {
            // No wire evidence for this type was found in the recorded
            // protocol facts; the branch is retained defensively because
            // it fabricates nothing (it echoes only the stanza sender)
            // and removing it would drop a previously handled shape.
            this.bus?.emit('chats.update', { chats: [{ id: from }] });
        }
        else if (type === 'account_sync') {
            // HB-657 add. 1: sender authority per type, like the
            // group branch above. Account/server sync marks and Mex
            // pushes are server statements; a newsletter stanza is
            // authoritative only from the channel it describes; a
            // devices stanza names a peer (user/LID address); a
            // picture stanza describes its sender, never the server
            // itself. Any other sender is acked but never turned
            // into events or host callbacks.
            if ((0, iq_js_1.isServerJid)(from)) {
                this.parseAccountSync(node);
            }
        }
        else if (type === 'server_sync') {
            if ((0, iq_js_1.isServerJid)(from)) {
                this.parseServerSync(node);
            }
        }
        else if (type === 'picture') {
            if (!(0, iq_js_1.isServerJid)(from)) {
                this.parsePicture(node, from);
            }
        }
        else if (type === 'newsletter') {
            if (from.endsWith('@newsletter')) {
                this.parseNewsletterNotification(node, from);
            }
        }
        else if (type === 'mex') {
            if ((0, iq_js_1.isServerJid)(from)) {
                this.parseMexNotification(node);
            }
        }
        else if (type === 'devices') {
            if (from.endsWith('@s.whatsapp.net') || from.endsWith('@lid')) {
                this.parseDevicesNotification(node, from);
            }
        }
        else if (type === 'encrypt') {
            this.parseEncryptNotification(node, from);
        }
        // Unknown types carry no event; the core ack still applies.
    }
    parseGroupNotification(node, from) {
        // HB-926: the stanza's participant attribute names the ACTOR
        // (the admin who added/removed/changed something, or who
        // approved/rejected a join request). It used to be read only
        // by the sender guard and the ack echo, so once the stanza
        // was acked the actor was gone for good and hosts could not
        // attribute any group change. Every group event below now
        // carries it as `author` (plus the PN / username forms when
        // the stanza carries them), mirroring the newsletter
        // participants event's existing `author` field.
        // HB-1018 add. 14: a blank actor field names nobody — it
        // used to ride every group event as author ' '.
        const author = (0, iq_js_1.attrOf)(node, 'participant');
        const authorPn = (0, iq_js_1.attrOf)(node, 'participant_pn');
        const authorUsername = (0, iq_js_1.attrOf)(node, 'participant_username');
        const actorFields = {
            ...(isNonBlankId(author) ? { author } : {}),
            ...(isNonBlankId(authorPn) ? { authorPn } : {}),
            ...(isNonBlankId(authorUsername) ? { authorUsername } : {})
        };
        // HB-982 addendum 10: nested caps multiplied — 1024 children
        // x 1024 participants emitted over a million ids from one
        // stanza. Participant ids (and create-roster entries) share
        // one total budget for the stanza.
        let participantBudget = MAX_TOTAL_PARTICIPANTS;
        for (const child of (0, iq_js_1.childrenOf)(node, MAX_CHILDREN)) {
            if (isParticipantAction(child.tag)) {
                const participants = [];
                for (const entry of (0, iq_js_1.childrenNamed)(child, 'participant', Math.min(MAX_PARTICIPANTS, participantBudget))) {
                    const participantId = (0, iq_js_1.participantIdOf)(entry);
                    if (participantId) {
                        participants.push(participantId);
                    }
                }
                // HB-682 add. 1: an action naming no participant is not a
                // participant change — emitting an empty list would report
                // a change with nobody in it (same guard as HB-682).
                participantBudget -= participants.length;
                if (participants.length > 0) {
                    this.bus?.emit('group-participants.update', { id: from, participants, action: child.tag, ...actorFields });
                }
            }
            else if (child.tag === 'modify') {
                // A participant changed number: same payload shape as the
                // participant-action branch, with 'modify' as the action.
                const participants = [];
                for (const entry of (0, iq_js_1.childrenNamed)(child, 'participant', Math.min(MAX_PARTICIPANTS, participantBudget))) {
                    const participantId = (0, iq_js_1.participantIdOf)(entry);
                    if (participantId) {
                        participants.push(participantId);
                    }
                }
                // HB-682 add. 1: same empty-participants guard as the
                // participant-action branch above.
                participantBudget -= participants.length;
                if (participants.length > 0) {
                    this.bus?.emit('group-participants.update', { id: from, participants, action: 'modify', ...actorFields });
                }
            }
            else if (child.tag === 'create') {
                // The <group> child carries the new group's metadata in
                // the same shape the group metadata parser reads. A
                // malformed node skips only this child — the stanza is
                // still acked and later children still parse.
                const groupNode = (0, iq_js_1.childOf)(child, 'group');
                if (groupNode) {
                    try {
                        const metadata = (0, groups_js_1.parseGroupNode)(groupNode, participantBudget);
                        participantBudget -= metadata.participants.length;
                        // HB-1007 addendum 2: the embedded <group> id
                        // was upserted unchecked — a create stanza
                        // from group A could plant group B's metadata
                        // and chat row. Only the server may announce
                        // a group other than the sender itself.
                        if (!(0, iq_js_1.isServerJid)(from) && metadata.id !== from) {
                            continue;
                        }
                        this.bus?.emit('groups.upsert', { groups: [metadata] });
                        this.bus?.emit('chats.upsert', {
                            chats: [
                                {
                                    id: metadata.id,
                                    name: metadata.subject,
                                    ...(metadata.creation !== undefined ? { conversationTimestamp: metadata.creation } : {})
                                }
                            ]
                        });
                    }
                    catch {
                        // parseGroupNode rejects a malformed node with a
                        // structured error; the notification path never throws.
                    }
                }
            }
            else if (child.tag === 'subject') {
                const subject = (0, iq_js_1.attrOf)(child, 'subject');
                if (isNonBlankText(subject)) {
                    this.bus?.emit('groups.update', { groups: [{ id: from, subject, ...actorFields }] });
                }
            }
            else if (child.tag === 'description') {
                const rawDescription = (0, iq_js_1.textOf)((0, iq_js_1.childOf)(child, 'body')) ?? (0, iq_js_1.textOf)(child) ?? (0, iq_js_1.attrOf)(child, 'desc');
                // HB-1018 add. 14: a whitespace-only description states
                // nothing — blank counts as absent, like a bare child.
                const description = isNonBlankText(rawDescription) ? rawDescription : undefined;
                // HB-672 addendum 3: a bare <description/> carries
                // no description at all — emitting a groups.update
                // naming only the id reports a change that did not
                // happen (hosts refetch / record a no-op update).
                // The sibling branches guard their emits the same
                // way; skip the emit when there is nothing to say.
                if (description !== undefined) {
                    this.bus?.emit('groups.update', {
                        groups: [{ id: from, description, ...actorFields }]
                    });
                }
            }
            else if (child.tag === 'request' ||
                child.tag === 'membership_approval_request' ||
                child.tag === 'created_membership_requests' ||
                child.tag === 'revoked_membership_requests') {
                // HB-682: a join request nobody can be attributed to is
                // not a request — emitting without a participant would
                // fabricate a request from no one.
                const participant = (0, iq_js_1.participantIdOf)(child) ?? (0, iq_js_1.participantIdOf)((0, iq_js_1.childOf)(child, 'participant'));
                if (participant) {
                    this.bus?.emit('group.join-request', {
                        id: from,
                        participant,
                        action: child.tag,
                        ...actorFields
                    });
                }
            }
            else if (child.tag === 'invite') {
                // HB-661: the invite link changed (a fresh code) or was
                // revoked (no code attribute). The groups.update shape
                // gains the code so hosts holding a cached code learn
                // it is stale; a missing code reports inviteCode: null.
                const code = (0, iq_js_1.attrOf)(child, 'code');
                this.bus?.emit('groups.update', {
                    groups: [{ id: from, inviteCode: isNonBlankId(code) ? code : null, ...actorFields }]
                });
            }
            else if (child.tag === 'announcement' || child.tag === 'not_announcement') {
                this.bus?.emit('groups.update', { groups: [{ id: from, announce: child.tag === 'announcement', ...actorFields }] });
            }
            else if (child.tag === 'locked' || child.tag === 'unlocked') {
                this.bus?.emit('groups.update', { groups: [{ id: from, restrict: child.tag === 'locked', ...actorFields }] });
            }
            else if (child.tag === 'ephemeral') {
                // Without an expiration attribute the stanza states no
                // duration; reporting 0 would fabricate "ephemeral off".
                // HB-874: a garbage expiration collapsed to the same
                // fabricated 0 through sanitizeInt — parse strictly
                // and skip the update when the value is not a real
                // non-negative duration.
                const expiration = (0, iq_js_1.attrOf)(child, 'expiration');
                if (expiration !== undefined) {
                    const duration = strictNonNegativeInt(expiration);
                    // HB-912 add. 3: above the 90-day server maximum is
                    // not a stated duration — the cache merge refuses
                    // it, so emitting it made event and cache disagree.
                    if (duration !== undefined && duration <= MAX_EPHEMERAL_DURATION_SECONDS) {
                        this.bus?.emit('groups.update', { groups: [{ id: from, ephemeralDuration: duration, ...actorFields }] });
                    }
                }
            }
            else if (child.tag === 'not_ephemeral') {
                this.bus?.emit('groups.update', { groups: [{ id: from, ephemeralDuration: 0, ...actorFields }] });
            }
            else if (child.tag === 'member_add_mode') {
                // HB-914: only the two recorded texts state a mode —
                // any other present text used to fall through to
                // 'admin', fabricating a setting change the server
                // never sent and merging it into the cached metadata.
                // An unrecorded text is skipped, like the ephemeral
                // branch above.
                const mode = (0, iq_js_1.textOf)(child);
                if (mode === 'all_member_add' || mode === 'admin_add') {
                    this.bus?.emit('groups.update', {
                        groups: [{ id: from, memberAddMode: mode === 'all_member_add' ? 'all_member' : 'admin', ...actorFields }]
                    });
                }
            }
            else if (child.tag === 'membership_approval_mode') {
                // Without a group_join state the stanza states no mode;
                // defaulting to true would fabricate a setting change.
                // HB-914 add. 1: a PRESENT but unrecorded state is the
                // same fabrication in the other direction — it used to
                // collapse to false. Only 'on' / 'off' state a mode.
                const state = (0, iq_js_1.attrOf)((0, iq_js_1.childOf)(child, 'group_join'), 'state');
                if (state === 'on' || state === 'off') {
                    this.bus?.emit('groups.update', { groups: [{ id: from, joinApprovalMode: state === 'on', ...actorFields }] });
                }
            }
            else if (child.tag === 'member_tag') {
                // HB-682: same guard as the join-request branch — a tag
                // update without a resolvable member names no one.
                const participant = (0, iq_js_1.participantIdOf)((0, iq_js_1.childOf)(child, 'participant')) ?? (0, iq_js_1.participantIdOf)(child);
                if (participant) {
                    this.bus?.emit('group.member-tag.update', {
                        id: from,
                        participant
                    });
                }
            }
            // Any other child is ignored; the stanza is still acked.
        }
    }
    parseAccountSync(node) {
        // HB-982 addendum 10: blocklist items share one total budget
        // across the stanza's children, like group participants.
        let itemBudget = MAX_TOTAL_PARTICIPANTS;
        for (const child of (0, iq_js_1.childrenOf)(node, MAX_CHILDREN)) {
            if (child.tag === 'collection') {
                if ((0, iq_js_1.attrOf)(child, 'type') !== 'dirty') {
                    continue;
                }
                const name = (0, iq_js_1.attrOf)(child, 'name');
                if (isNonBlankId(name)) {
                    this.invokeCallback(this.options.onAppStateDirty, name);
                }
            }
            else if (child.tag === 'disappearing_mode') {
                // HB-713: the account default disappearing mode changed.
                // The registered creds.update shape carries only which
                // fields changed; the values ride the dedicated callback.
                // HB-859: the values are surfaced as facts, so they are
                // parsed strictly — a malformed duration or t skips the
                // update entirely instead of fabricating (0, 0). An
                // absent t keeps the recorded default of 0.
                const duration = strictNonNegativeInt((0, iq_js_1.attrOf)(child, 'duration'));
                const tAttr = (0, iq_js_1.attrOf)(child, 't');
                const t = tAttr === undefined ? 0 : strictNonNegativeInt(tAttr);
                // HB-912 add. 3: same cap as the group ephemeral
                // branch — a duration past the server maximum is
                // not a stated default, so nothing is announced.
                if (duration !== undefined && duration <= MAX_EPHEMERAL_DURATION_SECONDS && t !== undefined) {
                    this.bus?.emit('creds.update', { changed: ['defaultDisappearingMode'] });
                    this.invokeCallback(this.options.onDisappearingMode, duration, t);
                }
            }
            else if (child.tag === 'blocklist') {
                // HB-713: per-item blocklist deltas, mirroring the
                // outbound updateBlockStatus event shape.
                const items = (0, iq_js_1.childrenNamed)(child, 'item', Math.min(MAX_PARTICIPANTS, itemBudget));
                itemBudget -= items.length;
                for (const item of items) {
                    const jid = (0, iq_js_1.attrOf)(item, 'jid');
                    if (!isNonBlankId(jid)) {
                        continue;
                    }
                    const action = (0, iq_js_1.attrOf)(item, 'action');
                    this.bus?.emit('blocklist.update', { blocklist: [jid], ...(isNonBlankId(action) ? { action } : {}) });
                }
            }
        }
    }
    /** HB-667/HB-713: the server asks for one app-state collection to be refetched — the same dirty route account_sync uses. */
    parseServerSync(node) {
        for (const collection of (0, iq_js_1.childrenNamed)(node, 'collection', MAX_CHILDREN)) {
            const name = (0, iq_js_1.attrOf)(collection, 'name');
            if (isNonBlankId(name)) {
                this.invokeCallback(this.options.onAppStateDirty, name);
            }
        }
    }
    /** HB-666/HB-713: a contact photo or group icon was set or deleted. */
    parsePicture(node, from) {
        const setNode = (0, iq_js_1.childOf)(node, 'set');
        const deleteNode = (0, iq_js_1.childOf)(node, 'delete');
        if (!setNode && !deleteNode) {
            return;
        }
        this.bus?.emit('contacts.update', { contacts: [{ id: from, imgUrl: setNode ? 'changed' : 'removed' }] });
        if (from.endsWith('@g.us')) {
            // HB-672 add. 5: a picture delete (or a set carrying no
            // id) has no group field to report — emitting a bare
            // { id } groups.update reports a change with nothing in
            // it and still bumps the metadata cache sequence. The
            // contacts.update above already carries the removal.
            const pictureId = setNode ? (0, iq_js_1.attrOf)(setNode, 'id') : undefined;
            // HB-1018 add. 14: a blank picture id names no picture.
            if (isNonBlankId(pictureId)) {
                this.bus?.emit('groups.update', { groups: [{ id: from, pictureId }] });
            }
        }
    }
    /** HB-672/HB-713: channel activity pushed by the server, mapped onto the registered newsletter events. */
    parseNewsletterNotification(node, from) {
        for (const child of (0, iq_js_1.childrenOf)(node, MAX_CHILDREN)) {
            if (child.tag === 'reaction') {
                const reactionNode = (0, iq_js_1.childOf)(child, 'reaction');
                const rawCode = (0, iq_js_1.attrOf)(reactionNode, 'code') ?? (0, iq_js_1.textOf)(reactionNode);
                const code = isNonBlankText(rawCode) ? rawCode : undefined;
                const rawMessageId = (0, iq_js_1.attrOf)(child, 'message_id');
                const messageId = isNonBlankId(rawMessageId) ? rawMessageId : undefined;
                // HB-672 add. 4: a bare <reaction/> names no message and
                // no reaction — emitting { jid } alone reports a reaction
                // that did not happen (same guard as the description
                // branch in parseGroupNotification and the HB-672 add. 2
                // settings guard below).
                if (!messageId && !code) {
                    continue;
                }
                this.bus?.emit('newsletter.reaction', {
                    jid: from,
                    ...(messageId ? { messageId } : {}),
                    ...(code ? { reaction: code } : {})
                });
            }
            else if (child.tag === 'view') {
                // HB-874: a garbage view count collapsed to a
                // fabricated 0 through sanitizeInt — parse strictly
                // and report the view without a count when the text
                // is not a real non-negative number.
                const countText = (0, iq_js_1.textOf)(child);
                const count = countText !== undefined ? strictNonNegativeInt(countText) : undefined;
                this.bus?.emit('newsletter.view', {
                    jid: from,
                    ...(count !== undefined ? { count } : {})
                });
            }
            else if (child.tag === 'participant') {
                // HB-672 add. 1: carry WHO changed (the child's jid),
                // their new role, and the stanza's author — emitting
                // only { jid, action } lost the participant's identity
                // permanently once the stanza was acked.
                // HB-1018 add. 14: blank fields count as absent —
                // ' ' used to emit as the participant/author/role.
                const rawAction = (0, iq_js_1.attrOf)(child, 'action');
                const action = isNonBlankId(rawAction) ? rawAction : undefined;
                const rawUser = (0, iq_js_1.attrOf)(child, 'jid');
                const user = isNonBlankId(rawUser) ? rawUser : undefined;
                const rawRole = (0, iq_js_1.attrOf)(child, 'role');
                const role = isNonBlankId(rawRole) ? rawRole : undefined;
                const rawAuthor = (0, iq_js_1.attrOf)(node, 'participant');
                const author = isNonBlankId(rawAuthor) ? rawAuthor : undefined;
                // HB-672 add. 4: a bare <participant/> names no action,
                // no user, no role, and no author — emitting { jid }
                // alone reports a participant change that did not
                // happen (same guard as the reaction branch above).
                if (!action && !user && !role && !author) {
                    continue;
                }
                this.bus?.emit('newsletter-participants.update', {
                    jid: from,
                    ...(action ? { action } : {}),
                    ...(user ? { user } : {}),
                    ...(role ? { new_role: role } : {}),
                    ...(author ? { author } : {})
                });
            }
            else if (child.tag === 'update') {
                const settingsNode = (0, iq_js_1.childOf)(child, 'settings');
                if (settingsNode) {
                    const settings = {};
                    // HB-1018 add. 14: blank settings text states
                    // nothing — it used to be stored as the name /
                    // description fact ' '.
                    const name = (0, iq_js_1.textOf)((0, iq_js_1.childOf)(settingsNode, 'name'));
                    if (isNonBlankText(name)) {
                        settings['name'] = name;
                    }
                    const description = (0, iq_js_1.textOf)((0, iq_js_1.childOf)(settingsNode, 'description'));
                    if (isNonBlankText(description)) {
                        settings['description'] = description;
                    }
                    // HB-672 add. 2: an <update> whose <settings/> parsed
                    // no fields is not a settings change — emitting an
                    // empty settings object would report a change that
                    // never happened.
                    if (Object.keys(settings).length > 0) {
                        this.bus?.emit('newsletter-settings.update', { jid: from, settings });
                    }
                }
            }
            // A <message> child carries proto-encoded channel content:
            // decoding it belongs to the message pipeline, which this
            // service does not own, so it is acked without an event
            // rather than surfaced undecoded.
        }
    }
    /** HB-713: a Mex push; only the message-capping operation has a registered event in this layer. */
    parseMexNotification(node) {
        const update = (0, iq_js_1.childOf)(node, 'update');
        if (!update || (0, iq_js_1.attrOf)(update, 'op_name') !== 'MessageCappingInfoNotification') {
            return;
        }
        const raw = (0, iq_js_1.textOf)(update);
        if (!raw) {
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(raw);
        }
        catch {
            return;
        }
        if (typeof parsed !== 'object' || parsed === null) {
            return;
        }
        const data = parsed['data'];
        if (typeof data !== 'object' || data === null) {
            return;
        }
        const payload = data['xwa2_notify_new_chat_messages_capping_info_update'];
        if (typeof payload !== 'object' || payload === null) {
            return;
        }
        const quota = payload['total_quota'];
        // HB-856: a quota present as a number or string that does
        // not parse to a finite non-negative value must not
        // collapse into a fabricated cap of 0 — the update is
        // skipped entirely. An absent (or non-numeric-typed) quota
        // keeps the recorded empty-update emit.
        if (typeof quota === 'number' || typeof quota === 'string') {
            const cap = strictNonNegativeInt(quota);
            if (cap === undefined) {
                return;
            }
            this.bus?.emit('message-capping.update', { cap });
            return;
        }
        this.bus?.emit('message-capping.update', {});
    }
    /** HB-713: a peer's device list changed; the host owns the device cache, so the delta goes to its callback. */
    parseDevicesNotification(node, from) {
        const change = (0, iq_js_1.childrenOf)(node, 1)[0];
        if (!change) {
            return;
        }
        // HB-875: the first child's tag used to be trusted as the
        // change action whatever it was, so an <error> child that
        // happened to carry <device> elements fired the callback
        // with action 'error' and the real device list. Only a
        // recorded device-change element may name the action.
        if (!DEVICE_CHANGE_TAGS.includes(change.tag)) {
            return;
        }
        const devices = [];
        for (const device of (0, iq_js_1.childrenNamed)(change, 'device', MAX_PARTICIPANTS)) {
            const jid = (0, iq_js_1.attrOf)(device, 'jid');
            if (isNonBlankId(jid)) {
                devices.push(jid);
            }
        }
        if (devices.length > 0) {
            this.invokeCallback(this.options.onDevicesUpdate, { user: from, action: change.tag, devices });
        }
    }
    /** HB-713: the server reports the remaining pre-key count; a low count is the host's top-up trigger. */
    parseEncryptNotification(node, from) {
        const count = (0, exports.lowPreKeyCountFromNotification)(node, from);
        if (count !== undefined) {
            this.invokeCallback(this.options.onPreKeyCountLow, count);
        }
    }
}
exports.NotificationsService = NotificationsService;
//# sourceMappingURL=notifications.js.map