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
const errors_js_1 = require("../kernel/errors.js");
const proto_js_1 = require("../kernel/session/proto.js");
const appstate_js_1 = require("./appstate.js");
const iq_js_1 = require("./iq.js");
const usync_protocols_js_1 = require("./usync-protocols.js");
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
const assertReturnedUser = (user, jid, operation) => {
    const returnedJid = (0, iq_js_1.attrOf)(user, 'jid');
    if (returnedJid !== undefined && returnedJid !== jid) {
        throw new errors_js_1.KernelError('service/invalid-response', `usync ${operation} response named a different user than requested`, {
            requested: jid,
            received: returnedJid
        });
    }
};
const reqNonBlankId = (value, message) => {
    if (!isNonBlankId(value)) {
        throw new errors_js_1.KernelError('service/invalid-request', message, {});
    }
    return value;
};
const reqNonBlank = (value, message) => {
    if (typeof value !== 'string' || value.trim().length === 0) {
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
/** Cap on blocklist entries taken from one iq result (invariant A: every collection is bounded). */
const MAX_BLOCKLIST_ENTRIES = 4096;
class ContactsService {
    port;
    bus;
    name = 'contacts';
    iq;
    patcher;
    constructor(port, bus, patcher) {
        this.port = port;
        this.bus = bus;
        this.iq = new iq_js_1.IqClient(port);
        this.patcher = patcher ?? new appstate_js_1.AppStatePatcher(port);
    }
    start() { }
    dispose() { }
    /** Run one single-protocol USync query and return the <list> node. */
    async usync(protocol, queryElement, users) {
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
        // HB-943: a non-string or empty jid was dropped by the
        // encoder, so the query departed with a <user> naming
        // nobody and resolved as if that user had been asked
        // about. Refuse it at the boundary (the HB-911 shape).
        reqNonBlankId(jid, 'fetchStatus requires a non-empty string jid');
        const list = await this.usync('status', { tag: 'status', attrs: {} }, [{ tag: 'user', attrs: { jid } }]);
        const user = (0, iq_js_1.childrenNamed)(list, 'user', 1)[0];
        const statusNode = (0, iq_js_1.childOf)(user, 'status');
        if (!user || !statusNode) {
            throw new errors_js_1.KernelError('service/invalid-response', 'usync status response carried no status for the requested user', { jid });
        }
        // HB-1018 addendum 13: a returned jid that is present but
        // blank names nobody. HB-1007 addendum 3: a present jid
        // naming someone else is their status, not the requested
        // user's. An absent jid still falls back to the requested one.
        assertReturnedUser(user, jid, 'status');
        const returnedJid = (0, iq_js_1.attrOf)(user, 'jid');
        const rawStatus = (0, iq_js_1.textOf)(statusNode);
        const setAt = statusSetAt((0, iq_js_1.attrOf)(statusNode, 't'));
        return {
            jid: returnedJid ?? jid,
            status: rawStatus && rawStatus.length > 0 ? rawStatus : null,
            ...(setAt !== undefined ? { setAt } : {})
        };
    }
    async onWhatsApp(numbers) {
        // HB-822: the argument shape is validated at the boundary —
        // a non-array used to throw a raw TypeError out of .filter.
        if (!Array.isArray(numbers)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'onWhatsApp requires an array of phone numbers', {});
        }
        // HB-1004 (+ add. 30): snapshot the caller's array once,
        // before validation. The batches used to be sliced from the
        // live array (the old `cleaned` was an alias, not a copy)
        // after each await, so a mid-flight truncation silently
        // left numbers unchecked and an element getter could flip
        // between validation and the wire.
        const numberList = [...numbers];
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
        }
        const cleaned = numberList;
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
                const phone = `+${number.replace(/^\+/, '').split('@')[0]?.split(':')[0] ?? ''}`;
                return { tag: 'user', attrs: {}, content: [{ tag: 'contact', attrs: {}, content: phone }] };
            });
            const list = await this.usync('contact', { tag: 'contact', attrs: {} }, users);
            // HB-1007 addendum 3: only numbers this batch asked about
            // may earn a verdict — an unrequested <user> entry minted
            // an exists:true for a stranger and left the requested
            // number to a contradictory unverified fallback.
            const requestedJids = new Set(batch.map((number) => `${(number.split('@')[0]?.split(':')[0] ?? '').replace(/\D/g, '')}@s.whatsapp.net`));
            for (const user of (0, iq_js_1.childrenNamed)(list, 'user', MAX_USYNC_USERS * 4)) {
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
                const contactDigits = contactTextEarly ? contactTextEarly.replace(/\D/g, '') : '';
                if (!requestedJids.has(jid) && !(contactDigits.length > 0 && requestedJids.has(`${contactDigits}@s.whatsapp.net`))) {
                    continue;
                }
                // HB-591 addendum 6: a server answer that repeats the
                // same <user> JID (a duplicated stanza entry, a merged
                // multi-device answer) must not mint a second result
                // for the same number — the HB-591 contract is that
                // every requested number appears EXACTLY once. The
                // first verdict stands; later duplicates are skipped
                // before they can push again.
                if (answered.has(jid)) {
                    continue;
                }
                answered.add(jid);
                if (contactDigits.length > 0) {
                    answered.add(`${contactDigits}@s.whatsapp.net`);
                }
                results.push({ jid, exists: (0, iq_js_1.attrOf)(contactNode, 'type') === 'in' });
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
                const digits = (number.split('@')[0]?.split(':')[0] ?? '').replace(/\D/g, '');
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
        // HB-943: same unguarded <user> jid as fetchStatus above.
        reqNonBlankId(jid, 'fetchBusinessInfo requires a non-empty string jid');
        const list = await this.usync('business', (0, usync_protocols_js_1.buildBusinessQueryElement)(), [(0, usync_protocols_js_1.buildBusinessUserElement)({ jid })]);
        const user = (0, iq_js_1.childrenNamed)(list, 'user', 1)[0];
        assertReturnedUser(user, jid, 'business');
        return (0, usync_protocols_js_1.parseBusinessUser)(user);
    }
    /** D-1741-C: USync `sidelist` protocol — the side-list entry type for a contact known via LID addressing. */
    async fetchSidelistInfo(jid) {
        // HB-943: same unguarded <user> jid as fetchStatus above.
        reqNonBlankId(jid, 'fetchSidelistInfo requires a non-empty string jid');
        const list = await this.usync('sidelist', (0, usync_protocols_js_1.buildSidelistQueryElement)(), [{ tag: 'user', attrs: { jid } }]);
        const user = (0, iq_js_1.childrenNamed)(list, 'user', 1)[0];
        assertReturnedUser(user, jid, 'sidelist');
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
        reqNonBlankId(jid, 'deleteSidelistEntry requires a non-empty string jid');
        await this.usync('sidelist', (0, usync_protocols_js_1.buildSidelistQueryElement)(), [(0, usync_protocols_js_1.buildSidelistDeleteUserElement)(jid)]);
    }
    /** D-1741-D: USync `feature` protocol — a contact device's feature flags. */
    async fetchDeviceFeatures(jid) {
        // HB-943: same unguarded <user> jid as fetchStatus above.
        reqNonBlankId(jid, 'fetchDeviceFeatures requires a non-empty string jid');
        const list = await this.usync('feature', (0, usync_protocols_js_1.buildFeatureQueryElement)(), [{ tag: 'user', attrs: { jid } }]);
        const user = (0, iq_js_1.childrenNamed)(list, 'user', 1)[0];
        assertReturnedUser(user, jid, 'feature');
        return (0, usync_protocols_js_1.parseFeatureUser)(user);
    }
    async profilePictureUrl(jid, type = 'preview') {
        // HB-911: a non-string or empty jid used to ride into the
        // `target` extra attribute, which the encoder silently drops
        // — the query departed without a target and resolved
        // `undefined`, reading as "no picture" for a contact that was
        // never addressed. Refuse a missing jid at the boundary with a
        // structured error instead (same guard shape as the other
        // jid-taking methods in this service).
        reqNonBlankId(jid, 'profilePictureUrl requires a non-empty string jid');
        const result = await this.iq.queryIq({
            to: iq_js_1.SERVER_JID,
            xmlns: 'w:profile:picture',
            type: 'get',
            extraAttrs: { target: jid },
            child: { tag: 'picture', attrs: { type, query: 'url' } }
        });
        const picture = (0, iq_js_1.childOf)(result, 'picture');
        if (!picture) {
            return undefined;
        }
        return (0, iq_js_1.attrOf)(picture, 'url');
    }
    async fetchBlocklist() {
        const result = await this.iq.queryIq({ to: iq_js_1.SERVER_JID, xmlns: 'blocklist', type: 'get' });
        const listNode = (0, iq_js_1.childOf)(result, 'list');
        if (!listNode) {
            throw new errors_js_1.KernelError('service/invalid-response', 'blocklist response carried no list node', {});
        }
        const blocklist = (0, iq_js_1.childrenNamed)(listNode, 'item', MAX_BLOCKLIST_ENTRIES)
            .map((entry) => (0, iq_js_1.attrOf)(entry, 'jid'))
            // HB-1018 addendum 13: a blank item jid names nobody and
            // must not ride into the returned/emitted blocklist.
            .filter((jid) => isNonBlankId(jid));
        // A fetch returns the whole list at once: that is the 'set'
        // event, distinct from the per-jid 'update' of updateBlockStatus.
        this.bus?.emit('blocklist.set', { blocklist });
        return blocklist;
    }
    async updateBlockStatus(jid, action) {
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
        await this.iq.queryIq({
            to: iq_js_1.SERVER_JID,
            xmlns: 'blocklist',
            type: 'set',
            child: { tag: 'item', attrs: { action, jid } }
        });
        this.bus?.emit('blocklist.update', { blocklist: [jid], action });
    }
    async addOrEditContact(jid, contact) {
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
        const fullName = reqNonBlank(contact?.fullName, 'addOrEditContact requires a fullName');
        const firstName = contact?.firstName;
        if (firstName !== undefined && typeof firstName !== 'string') {
            throw new errors_js_1.KernelError('service/invalid-request', 'addOrEditContact firstName must be a string when present', {});
        }
        const writer = new proto_js_1.ProtoWriter().stringField(1, fullName);
        if (firstName) {
            writer.stringField(2, firstName);
        }
        writer.stringField(5, jid);
        await this.patcher.applyPatch({
            collection: 'critical_unblock_low',
            index: ['contact', jid],
            apiVersion: 2,
            operation: 'SET',
            actionField: appstate_js_1.SYNC_ACTION_FIELD.contact,
            actionInner: writer.finish()
        });
        this.bus?.emit('contacts.upsert', {
            contacts: [{ jid, name: fullName, ...(firstName ? { firstName } : {}) }]
        });
    }
    async removeContact(jid) {
        // HB-935: a non-string jid rode verbatim into the patch
        // index (["contact", 42]) and the REMOVE resolved as a
        // silent success against an index naming no contact.
        // Refuse it at the boundary, before any patch is computed.
        reqNonBlankId(jid, 'removeContact requires a non-empty string jid');
        await this.patcher.applyPatch({
            collection: 'critical_unblock_low',
            index: ['contact', jid],
            apiVersion: 2,
            operation: 'REMOVE',
            actionField: appstate_js_1.SYNC_ACTION_FIELD.contact,
            actionInner: new Uint8Array(0)
        });
    }
}
exports.ContactsService = ContactsService;
//# sourceMappingURL=contacts.js.map