"use strict";
// Newsletter/proto surface allocation registry (HB-1088).
//
// Five donor surfaces are recorded in spec/content-catalog.md
// as allocation debt: their wire facts are donor
// Derived/Offline claims (two donor-claimed Live, none
// live-verified in this tree), and invariant D forbids
// fabricating wire behaviour from them. This registry is
// the honest allocation surface for that debt: every
// surface is named, its evidence grade is stated, the
// recording still owed is written down, and the guard
// answers a structured not-allocated verdict instead of
// letting a caller guess a stanza shape. A surface
// leaves this registry only when its wire facts are
// recorded from bundle/live and implemented behind a
// real service method.
//
// Allocated in batch 3.0.28 (left this registry): the
// proto-fields-128-131-kyber surface — the per-field
// mapping was recorded from the donor proto itself
// (encode/decode field numbers), implemented as the
// splitPaymentUpdate/music/statusLinkPreview/
// botPlatformRegistrationSuccess content kinds plus the
// kyber mirror rules in the signal engine provider.
Object.defineProperty(exports, "__esModule", { value: true });
exports.assertNewsletterSurfaceAllocated = exports.newsletterSurfaceStatus = exports.UNALLOCATED_NEWSLETTER_SURFACES = void 0;
const errors_js_1 = require("../kernel/errors.js");
exports.UNALLOCATED_NEWSLETTER_SURFACES = Object.freeze({
    'status-revoke-wire': Object.freeze({
        status: 'deferred',
        evidence: 'donor-claimed-live',
        recordingOwed: 'the status revoke stanza shape (edit=8), the status ack shape, and the question interaction meta, recorded from bundle/live'
    }),
    'questions-and-polls': Object.freeze({
        status: 'deferred',
        evidence: 'derived',
        recordingOwed: 'question/response/reply meta shapes, the poll result snapshot meta, the photo-poll proto shape, and the raw-sha256 channel poll vote, recorded from bundle/live'
    }),
    'admin-queries': Object.freeze({
        status: 'deferred',
        evidence: 'donor-claimed-live',
        recordingOwed: 'query ids, variables and response shapes for the admin query set (AdminCapabilities, AdminInfo, Followers, PendingAdminInvites, Pin/UnpinMessages, PollVoters, ReactionSenders, labels, admin-invite mutations, QuestionResponseState, Recommended/Similar, Directory), recorded from bundle/live'
    }),
    'server-link-preview': Object.freeze({
        status: 'deferred',
        evidence: 'derived',
        recordingOwed: 'the xwa2_newsletter_link_preview query id and response shape, plus the About/fetchAbout shapes, recorded from bundle/live'
    }),
    'notices-opt-out-push': Object.freeze({
        status: 'deferred',
        evidence: 'derived',
        recordingOwed: 'query ids and response shapes for user notices (TOS), the opt-out list, and push settings, recorded from bundle/live'
    })
});
/** The allocation status of a named surface, or undefined when the name is not a registered surface. */
const newsletterSurfaceStatus = (name) => {
    if (typeof name !== 'string' || !Object.hasOwn(exports.UNALLOCATED_NEWSLETTER_SURFACES, name)) {
        return undefined;
    }
    return exports.UNALLOCATED_NEWSLETTER_SURFACES[name].status;
};
exports.newsletterSurfaceStatus = newsletterSurfaceStatus;
/**
 * Refuse a surface that is not allocated: the structured
 * verdict a host gets instead of a fabricated wire shape.
 * Every registered surface is deferred today, so this
 * always throws — the throw is the allocation, stated
 * honestly, until a surface is recorded and implemented.
 */
const assertNewsletterSurfaceAllocated = (name) => {
    const entry = typeof name === 'string' && Object.hasOwn(exports.UNALLOCATED_NEWSLETTER_SURFACES, name)
        ? exports.UNALLOCATED_NEWSLETTER_SURFACES[name]
        : undefined;
    // HB-1004 addendum 381 (fix1631): a bare String(name) ran
    // ToPrimitive on a non-string name — a revoked proxy or
    // a throwing Symbol.toPrimitive replaced this verdict
    // with a raw throw. Only a string name renders; anything
    // else takes the fixed placeholder.
    throw new errors_js_1.KernelError('service/not-allocated', entry === undefined
        ? `newsletter surface "${typeof name === 'string' ? name : 'unknown'}" is not an allocated surface`
        : `newsletter surface "${name}" is deferred: ${entry.recordingOwed}`, { surface: typeof name === 'string' ? name : 'unknown', status: entry?.status ?? 'unknown' });
};
exports.assertNewsletterSurfaceAllocated = assertNewsletterSurfaceAllocated;
//# sourceMappingURL=newsletter-surfaces.js.map