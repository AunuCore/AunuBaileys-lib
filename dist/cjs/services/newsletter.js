"use strict";
// Newsletter (channel) domain service.
//
// Most channel operations ride the Mex transport with recorded query
// ids and data paths (wire facts); reactions and message fetches are
// plain stanzas in the 'newsletter' namespace. Metadata answers arrive
// in one of two shapes — the create shape (name/description nested
// under thread_metadata) or a flat shape — and both are normalised
// here; a payload matching neither is a structured error.
Object.defineProperty(exports, "__esModule", { value: true });
exports.NewsletterService = exports.parseNewsletterSubscribedList = exports.NEWSLETTER_BATCH_DEFAULT_DELAY_MS = exports.MAX_NEWSLETTER_BATCH = exports.parseNewsletterPendingInvites = exports.parseNewsletterInsights = exports.parseNewsletterMetadata = exports.buildForwardChannelContent = exports.normalizeForwardedNewsletterInfo = exports.extractNewsletterInviteCode = void 0;
const identity_js_1 = require("../identity/identity.js");
const errors_js_1 = require("../kernel/errors.js");
const iq_js_1 = require("./iq.js");
const message_proto_js_1 = require("./message-proto.js");
/** Recorded Mex query ids for the channel operations (wire facts). */
const QUERY_IDS = {
    create: '8823471724422422',
    updateMetadata: '24250201037901610',
    metadata: '6563316087068696',
    subscribers: '9783111038412085',
    follow: '24404358912487870',
    unfollow: '9767147403369991',
    mute: '29766401636284406',
    unmute: '9864994326891137',
    delete: '30062808666639665',
    /** D-1698-C: the subscribed-list query id, recorded from the donor. */
    subscribed: '6388546374527196'
};
/**
 * Rotation of recorded Mex query ids for the metadata fetch
 * (O-1690-A): the primary id first, then the two further recorded
 * ids in order. A metadata fetch tries each id in turn and returns
 * the first answer that parses; an id whose shape is not a plain
 * digit string is never sent. Only the metadata fetch rotates —
 * the other operations have exactly one recorded id each.
 */
const METADATA_QUERY_ID_ROTATION = ['6563316087068696', '6620195908089573', '27456920720571478'];
const QUERY_ID_SHAPE = /^[0-9]+$/;
/** Recorded Mex data paths for the channel operations (wire facts). */
const DATA_PATHS = {
    create: 'xwa2_newsletter_create',
    update: 'xwa2_newsletter_update',
    metadata: 'xwa2_newsletter',
    subscribers: 'xwa2_newsletter_subscribers',
    follow: 'xwa2_newsletter_join_v2',
    unfollow: 'xwa2_newsletter_leave_v2',
    mute: 'xwa2_newsletter_mute_v2',
    unmute: 'xwa2_newsletter_unmute_v2',
    delete: 'xwa2_newsletter_delete_v2',
    /** Invite-keyed metadata answers live under their own data path (recorded fact, D-1504-A). */
    metadataByInvite: 'xwa2_newsletter_metadata',
    /** Pending-admin-invite answers live under the admin data path (recorded fact, D-0671-D1). */
    pendingInvites: 'xwa2_newsletter_admin',
    /** Insights answers follow the recorded newsletter data-path naming family (D-0671-D1; see the catalog entry for its status). */
    insights: 'xwa2_newsletter_insights',
    /** D-1698-C: the subscribed-list data path, recorded from the donor. */
    subscribed: 'xwa2_newsletter_subscribed'
};
/** Cap on message refs taken from one fetch result (invariant A: every collection is bounded). */
const MAX_FETCHED_MESSAGE_REFS = 1024;
const INVITE_CODE_PATTERN = /^[A-Za-z0-9_-]+$/;
/**
 * The invite code of a channel link or bare code (D-1504-A): the
 * segment after the last '/', shape-guarded. Anything else is a
 * structured refusal, never a best-effort substring.
 */
const extractNewsletterInviteCode = (invite) => {
    if (typeof invite !== 'string') {
        throw new errors_js_1.KernelError('service/invalid-request', 'a newsletter invite must be a string', {});
    }
    const trimmed = invite.trim();
    const code = trimmed.slice(trimmed.lastIndexOf('/') + 1);
    if (code.length === 0 || !INVITE_CODE_PATTERN.test(code)) {
        throw new errors_js_1.KernelError('service/invalid-request', 'a newsletter invite carried no usable invite code', {});
    }
    return code;
};
exports.extractNewsletterInviteCode = extractNewsletterInviteCode;
/**
 * Strict parse of one forwarded-attribution count (HB-933): an
 * ABSENT value yields undefined so the caller applies the recorded
 * default, but a PRESENT value must be an exact non-negative safe
 * integer (a numeric string carrying one is accepted, mirroring
 * strictNonNegativeInt below) — garbage that is present ('abc',
 * NaN, Infinity, -5, 1.9) is refused, never collapsed onto the
 * default the caller never asked for.
 */
const strictForwardedCount = (value, field) => {
    if (value === undefined) {
        return undefined;
    }
    const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed < 0 || parsed > Number.MAX_SAFE_INTEGER) {
        throw new errors_js_1.KernelError('service/invalid-request', `forwarded newsletter ${field} must be a non-negative integer when present`, { field });
    }
    return parsed;
};
/**
 * Validate and default a channel-forward attribution (D-1501-A):
 * the JID must classify as a channel address, the name must be a
 * non-empty string, and the numeric fields are parsed strictly at
 * the boundary (HB-933): a present-but-invalid count is refused,
 * an absent one takes its recorded default (serverMessageId 1,
 * forwardingScore 1).
 */
const normalizeForwardedNewsletterInfo = (info) => {
    if (typeof info !== 'object' || info === null || Array.isArray(info)) {
        throw new errors_js_1.KernelError('service/invalid-request', 'forwarded newsletter info must be an object', {});
    }
    // HB-1004 add. 20: snapshot every field exactly once. The
    // classify/type guards used to read one value and the
    // assignment read the next, so a getter flipping between the
    // reads smuggled a non-channel JID or a non-string field past
    // the boundary into the normalised result.
    const newsletterJid = info.newsletterJid;
    const newsletterName = info.newsletterName;
    const serverMessageId = info.serverMessageId;
    const forwardingScore = info.forwardingScore;
    const contentType = info.contentType;
    const accessibilityText = info.accessibilityText;
    if (typeof newsletterJid !== 'string' || (0, identity_js_1.classifyAddress)(newsletterJid) !== 'newsletter') {
        throw new errors_js_1.KernelError('service/invalid-request', 'forwarded newsletter info needs a channel JID', {});
    }
    if (typeof newsletterName !== 'string' || newsletterName.length === 0) {
        throw new errors_js_1.KernelError('service/invalid-request', 'forwarded newsletter info needs a non-empty channel name', {});
    }
    const normalized = {
        newsletterJid,
        newsletterName,
        serverMessageId: strictForwardedCount(serverMessageId, 'serverMessageId') ?? 1,
        forwardingScore: strictForwardedCount(forwardingScore, 'forwardingScore') ?? 1
    };
    if (contentType !== undefined) {
        if (typeof contentType !== 'string') {
            throw new errors_js_1.KernelError('service/invalid-request', 'forwarded newsletter contentType must be a string', {});
        }
        normalized.contentType = contentType;
    }
    if (accessibilityText !== undefined) {
        if (typeof accessibilityText !== 'string') {
            throw new errors_js_1.KernelError('service/invalid-request', 'forwarded newsletter accessibilityText must be a string', {});
        }
        normalized.accessibilityText = accessibilityText;
    }
    return normalized;
};
exports.normalizeForwardedNewsletterInfo = normalizeForwardedNewsletterInfo;
/**
 * Merge a channel-forward attribution into a content value's context
 * (D-1501-A): the returned content is a NEW object whose contextual
 * inner shape carries the normalised attribution under
 * `forwardedNewsletter`. Content shapes without a contextual inner
 * object cannot carry a context and are refused structurally.
 * The byte encoding of the attribution is PARTIAL (its context field
 * number is recorded nowhere — see spec/content-catalog.md D-1501-A);
 * this merge is the object-level surface.
 */
const buildForwardChannelContent = (content, info) => {
    const normalized = (0, exports.normalizeForwardedNewsletterInfo)(info);
    const kind = (0, message_proto_js_1.contentKindOf)(content);
    const inner = content[kind];
    if (typeof inner !== 'object' || inner === null || Array.isArray(inner)) {
        throw new errors_js_1.KernelError('service/invalid-request', `content kind "${kind}" carries no contextual object to forward with`, {
            kind
        });
    }
    return { [kind]: { ...inner, forwardedNewsletter: normalized } };
};
exports.buildForwardChannelContent = buildForwardChannelContent;
const isRecord = (value) => {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
};
/**
 * Strict non-negative integer parse for server-supplied values
 * that are surfaced to the host as facts (HB-888, mirroring the
 * HB-856/HB-859 helper in notifications.ts): unlike sanitizeInt,
 * which collapses garbage to its fallback, a value that is not a
 * finite non-negative number (or a non-empty string that parses
 * to one) is rejected as undefined, so the caller can refuse the
 * payload instead of surfacing a fabricated 0 the server never
 * sent.
 */
const strictNonNegativeInt = (value) => {
    // HB-888 add. 2: only a plain decimal integer states a count or a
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
const stringField = (record, key) => {
    const value = record[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
};
const nestedText = (record, key) => {
    const nested = record[key];
    if (isRecord(nested)) {
        return stringField(nested, 'text');
    }
    return typeof nested === 'string' ? nested : undefined;
};
const parseNewsletterMetadata = (raw) => {
    if (!isRecord(raw)) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata payload was not an object', {});
    }
    const thread = isRecord(raw.thread_metadata) ? raw.thread_metadata : undefined;
    const viewer = isRecord(raw.viewer_metadata) ? raw.viewer_metadata : undefined;
    const id = stringField(raw, 'id') ?? (thread ? stringField(raw, 'id') : undefined);
    if (!id) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata payload carried no id', {});
    }
    // Each field resolves independently: a thread field that is present
    // wins, and one that is absent falls back to the flat field, so a
    // partial thread_metadata never discards flat data wholesale.
    const picture = (thread && isRecord(thread.picture) ? thread.picture : undefined) ?? (isRecord(raw.picture) ? raw.picture : undefined);
    const subscribersRaw = (thread ? thread.subscribers_count : undefined) ?? raw.subscribers;
    const creationRaw = (thread ? thread.creation_time : undefined) ?? raw.creation_time;
    const metadata = {
        id,
        name: (thread ? nestedText(thread, 'name') : undefined) ?? stringField(raw, 'name') ?? ''
    };
    const description = (thread ? nestedText(thread, 'description') : undefined) ?? stringField(raw, 'description');
    if (description !== undefined) {
        metadata.description = description;
    }
    const invite = (thread ? stringField(thread, 'invite') : undefined) ?? stringField(raw, 'invite');
    if (invite !== undefined) {
        metadata.invite = invite;
    }
    if (creationRaw !== undefined) {
        // HB-888 add. 1: sanitizeInt collapsed a present-but-garbage
        // creation time ("abc", -5, null) to its 0 fallback,
        // fabricating "created at epoch". A value that is not a
        // finite non-negative integer refuses the payload instead,
        // like getSubscribers (HB-888) does for its count.
        const creation = strictNonNegativeInt(creationRaw);
        if (creation === undefined) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata payload carried an unusable creation time', {});
        }
        metadata.creationTime = creation;
    }
    if (subscribersRaw !== undefined) {
        // HB-888 add. 1: same collapse as creationTime — a garbage
        // subscribers count used to surface as a fabricated 0.
        const subscribers = strictNonNegativeInt(subscribersRaw);
        if (subscribers === undefined) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata payload carried an unusable subscribers count', {});
        }
        metadata.subscribers = subscribers;
    }
    if (picture) {
        const directPath = stringField(picture, 'direct_path') ?? stringField(picture, 'directPath');
        if (directPath !== undefined) {
            metadata.pictureDirectPath = directPath;
        }
        const pictureId = stringField(picture, 'id');
        if (pictureId !== undefined) {
            metadata.pictureId = pictureId;
        }
    }
    const verification = (thread ? stringField(thread, 'verification') : undefined) ?? stringField(raw, 'verification');
    if (verification !== undefined) {
        metadata.verification = verification;
    }
    const muteState = viewer ? stringField(viewer, 'mute') : stringField(raw, 'mute_state');
    if (muteState !== undefined) {
        metadata.muteState = muteState;
    }
    const viewerRole = viewer ? stringField(viewer, 'role') : undefined;
    if (viewerRole !== undefined) {
        metadata.viewerRole = viewerRole;
    }
    return metadata;
};
exports.parseNewsletterMetadata = parseNewsletterMetadata;
/** Cap on insight entries taken from one answer (invariant A: every collection is bounded). */
const MAX_INSIGHT_ENTRIES = 256;
/** Cap on pending invites taken from one answer (invariant A). */
const MAX_PENDING_INVITES = 1024;
/**
 * Normalise an insights answer (D-0671-D1): the payload is either an
 * array of `{ metric | metric_id | id, value }` entries or an object
 * carrying that array under `insights`. Anything else — and any
 * entry without a usable metric id or numeric value — is a
 * structured refusal, never a fabricated empty result.
 */
const parseNewsletterInsights = (raw) => {
    const list = isRecord(raw) && Array.isArray(raw.insights) ? raw.insights : raw;
    if (!Array.isArray(list)) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter insights payload was not a list', {});
    }
    return list.slice(0, MAX_INSIGHT_ENTRIES).map((entry) => {
        if (!isRecord(entry)) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter insights entry was not an object', {});
        }
        const metricRaw = entry.metric ?? entry.metric_id ?? entry.id;
        const metric = typeof metricRaw === 'number' && Number.isFinite(metricRaw) ? String(metricRaw) : stringField(entry, 'metric') ?? stringField(entry, 'metric_id') ?? stringField(entry, 'id');
        const valueRaw = entry.value;
        if (metric === undefined || metric.length === 0 || (typeof valueRaw !== 'number' && typeof valueRaw !== 'string')) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter insights entry carried no metric id or numeric value', {});
        }
        // HB-896: sanitizeInt collapsed a present-but-garbage value
        // ("abc", -5, null) to its 0 fallback, fabricating a "0"
        // reading for a metric that was never measured. A value that
        // is not a finite non-negative integer refuses the entry
        // instead, like getSubscribers (HB-888) does for its count.
        const value = strictNonNegativeInt(valueRaw);
        if (value === undefined) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter insights entry carried an unusable numeric value', {});
        }
        return { metric, value };
    });
};
exports.parseNewsletterInsights = parseNewsletterInsights;
/**
 * Normalise a pending-invites answer (D-0671-D1): the payload is
 * either an array of invite entries or an object carrying that
 * array under `invites`. An entry that is not an object is a
 * structured refusal; string fields are taken only when present.
 */
const parseNewsletterPendingInvites = (raw) => {
    const list = isRecord(raw) && Array.isArray(raw.invites) ? raw.invites : raw;
    if (!Array.isArray(list)) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter pending invites payload was not a list', {});
    }
    return list.slice(0, MAX_PENDING_INVITES).map((entry) => {
        if (!isRecord(entry)) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter pending invite entry was not an object', {});
        }
        const invite = {};
        const jid = stringField(entry, 'jid') ?? stringField(entry, 'newsletter_id') ?? stringField(entry, 'id');
        if (jid !== undefined) {
            invite.jid = jid;
        }
        const userId = stringField(entry, 'user_id') ?? stringField(entry, 'userId');
        if (userId !== undefined) {
            invite.userId = userId;
        }
        const state = stringField(entry, 'state');
        if (state !== undefined) {
            invite.state = state;
        }
        return invite;
    });
};
exports.parseNewsletterPendingInvites = parseNewsletterPendingInvites;
/** The recorded batch actions (D-1698-C); any other caller-supplied value is refused at the boundary. */
const NEWSLETTER_BATCH_ACTIONS = ['follow', 'unfollow', 'mute', 'unmute', 'delete'];
/** Cap on channels in one batch action (recorded donor bound, D-1698-C). */
exports.MAX_NEWSLETTER_BATCH = 100;
/** Default delay between batch actions in ms (recorded donor default, D-1698-C). */
exports.NEWSLETTER_BATCH_DEFAULT_DELAY_MS = 550;
/** Cap on entries taken from one subscribed-list answer (invariant A). */
const MAX_SUBSCRIBED_ENTRIES = 1024;
/** 32-bit timer ceiling: a larger setTimeout delay overflows to ~1 ms (HB-963 add. 1). */
const MAX_TIMER_MS = 2_147_483_647;
/**
 * Normalise a subscribed-list answer (D-1698-C): the payload is
 * either an array of channel metadata entries or an object carrying
 * that array under `newsletters` / `subscribed`. Each entry is
 * normalised by the same metadata parser as every other channel
 * answer, so a malformed entry is a structured refusal.
 */
const parseNewsletterSubscribedList = (raw) => {
    const list = isRecord(raw) && Array.isArray(raw.newsletters) ? raw.newsletters : isRecord(raw) && Array.isArray(raw.subscribed) ? raw.subscribed : raw;
    if (!Array.isArray(list)) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter subscribed payload was not a list', {});
    }
    return list.slice(0, MAX_SUBSCRIBED_ENTRIES).map((entry) => (0, exports.parseNewsletterMetadata)(entry));
};
exports.parseNewsletterSubscribedList = parseNewsletterSubscribedList;
class NewsletterService {
    port;
    bus;
    name = 'newsletter';
    iq;
    constructor(port, bus) {
        this.port = port;
        this.bus = bus;
        this.iq = new iq_js_1.IqClient(port);
    }
    start() { }
    dispose() { }
    async getNewsletterMetadata(jid) {
        // HB-961: an undefined/empty jid was dropped by
        // JSON.stringify inside queryMex, so the query departed
        // without a target and resolved with another channel's
        // answer. Refuse it at the boundary (the fetchInsights
        // shape below).
        if (typeof jid !== 'string' || jid.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'getNewsletterMetadata requires a channel JID', {});
        }
        const variables = {
            fetch_creation_time: true,
            fetch_full_image: true,
            fetch_viewer_metadata: true,
            input: { key: jid, type: 'JID' }
        };
        // Rotation fallback (O-1690-A): a query id the server no
        // longer honours fails the whole fetch under a single-id
        // shape, so each recorded id is tried in order and the first
        // answer that parses wins. When every id fails, the LAST
        // failure is the one reported — it is the freshest evidence.
        let lastError;
        for (const queryId of METADATA_QUERY_ID_ROTATION) {
            if (!QUERY_ID_SHAPE.test(queryId)) {
                continue;
            }
            try {
                const raw = await this.iq.queryMex(variables, queryId, DATA_PATHS.metadata);
                const metadata = (0, exports.parseNewsletterMetadata)(raw);
                // HB-1007 add. 1: the parsed identity was never
                // checked against the request, so another channel's
                // metadata was returned and the query-id rotation
                // stopped at that first parse. A mismatch is a
                // failed parse for this id — rotation continues.
                // A bare id and its @newsletter form name the same
                // channel.
                const channelId = (id) => (id.includes('@') ? id : `${id}@newsletter`);
                if (channelId(metadata.id) !== channelId(jid)) {
                    throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata response named a different channel than requested', { requested: jid, received: metadata.id });
                }
                return metadata;
            }
            catch (err) {
                lastError = err;
            }
        }
        throw lastError instanceof Error
            ? lastError
            : new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata fetch failed under every recorded query id', {});
    }
    /**
     * Fetch channel insight metrics (D-0671-D1, wire shape per the
     * latest recorded form): metric ids travel as STRINGS — a
     * numeric id is stringified at this boundary, never sent as a
     * number. No dedicated query id is recorded for this operation,
     * so the recorded metadata query id is used (the same documented
     * deviation as the invite resolve, D-1504-A).
     */
    async fetchInsights(jid, metrics) {
        if (typeof jid !== 'string' || jid.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'fetchInsights requires a channel JID', {});
        }
        if (!Array.isArray(metrics) || metrics.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'fetchInsights requires at least one metric id', {});
        }
        const metricIds = metrics.map((metric) => {
            if (typeof metric === 'number') {
                if (!Number.isFinite(metric)) {
                    throw new errors_js_1.KernelError('service/invalid-request', 'fetchInsights metric ids must be finite numbers or non-empty strings', {});
                }
                return String(Math.trunc(metric));
            }
            if (typeof metric === 'string' && metric.length > 0) {
                return metric;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'fetchInsights metric ids must be finite numbers or non-empty strings', {});
        });
        const raw = await this.iq.queryMex({ newsletter_id: jid, metric_ids: metricIds }, QUERY_IDS.metadata, DATA_PATHS.insights);
        return (0, exports.parseNewsletterInsights)(raw);
    }
    /**
     * Fetch pending channel admin invites (D-0671-D1): the request
     * carries the user id plus the `country` and `limit` parameters;
     * the limit is sanitised at the boundary. Query-id status is the
     * same documented deviation as fetchInsights above.
     */
    async fetchPendingInvites(userId, country, limit) {
        if (typeof userId !== 'string' || userId.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'fetchPendingInvites requires a user id', {});
        }
        if (typeof country !== 'string' || country.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'fetchPendingInvites requires a country parameter', {});
        }
        const raw = await this.iq.queryMex({ user_id: userId, country, limit: (0, iq_js_1.sanitizeLimit)(limit, 25, 100) }, QUERY_IDS.metadata, DATA_PATHS.pendingInvites);
        return (0, exports.parseNewsletterPendingInvites)(raw);
    }
    async createNewsletter(name, description) {
        // HB-961: an undefined name was dropped by JSON.stringify,
        // so the create departed with an input naming nothing; a
        // present-but-wrong-typed description rode the same hole.
        // An absent description stays the explicit null the wire
        // shape already records.
        if (typeof name !== 'string' || name.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'createNewsletter requires a non-empty string name', {});
        }
        if (description !== undefined && typeof description !== 'string') {
            throw new errors_js_1.KernelError('service/invalid-request', 'createNewsletter description must be a string when present', {});
        }
        const raw = await this.iq.queryMex({ input: { name, description: description ?? null } }, QUERY_IDS.create, DATA_PATHS.create);
        const metadata = (0, exports.parseNewsletterMetadata)(raw);
        this.bus?.emit('newsletter.status', { jid: metadata.id, status: 'created' });
        return metadata;
    }
    async deleteNewsletter(jid) {
        // HB-961: same unguarded newsletter_id as followNewsletter below.
        if (typeof jid !== 'string' || jid.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'deleteNewsletter requires a channel JID', {});
        }
        await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.delete, DATA_PATHS.delete);
        this.bus?.emit('newsletter.status', { jid, status: 'deleted' });
    }
    /** D-1698-C: fetch every channel the account is subscribed to, via the recorded subscribed-list Mex query. */
    async fetchSubscribedNewsletters() {
        const raw = await this.iq.queryMex({}, QUERY_IDS.subscribed, DATA_PATHS.subscribed);
        return (0, exports.parseNewsletterSubscribedList)(raw);
    }
    /**
     * D-1698-C: run one recorded single-channel action over a batch
     * of channels (at most MAX_NEWSLETTER_BATCH), sequentially with
     * the recorded inter-action delay. A per-channel failure is
     * reported in that channel's outcome and never aborts the batch.
     */
    async newsletterBatchAction(action, jids, options) {
        // The action is caller-supplied and TypeScript cannot police a
        // plain-JS caller: an unrecorded value must be refused here,
        // because the dispatch below has no branch for it and would
        // otherwise report success for work that was never sent
        // (HB-729 addendum 5).
        if (!NEWSLETTER_BATCH_ACTIONS.includes(action)) {
            throw new errors_js_1.KernelError('service/invalid-request', `newsletterBatchAction received an unsupported action: "${String(action)}"`, {});
        }
        // HB-1004 add. 30: snapshot the caller's array once, at the
        // head — validation used to walk the live array and the
        // batch loop read it again after each await, so an element
        // getter (or a mid-flight mutation) could retarget a follow
        // at a non-channel address the classify guard never saw.
        const jidList = Array.isArray(jids) ? [...jids] : jids;
        if (!Array.isArray(jidList) || jidList.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'newsletterBatchAction requires at least one channel JID', {});
        }
        if (jidList.length > exports.MAX_NEWSLETTER_BATCH) {
            throw new errors_js_1.KernelError('service/invalid-request', `newsletterBatchAction accepts at most ${exports.MAX_NEWSLETTER_BATCH} channels, got ${jidList.length}`, {
                count: jidList.length,
                max: exports.MAX_NEWSLETTER_BATCH
            });
        }
        for (const jid of jidList) {
            if (typeof jid !== 'string' || (0, identity_js_1.classifyAddress)(jid) !== 'newsletter') {
                throw new errors_js_1.KernelError('service/invalid-request', 'newsletterBatchAction entries must be channel JIDs', {});
            }
        }
        // HB-676 addendum 11: the injected sleep is validated like
        // every other boundary input in this method — a non-function
        // sleep used to pass this head and throw a raw TypeError out
        // of the batch loop, discarding every outcome collected.
        // HB-1004 add. 20: snapshot the options fields exactly
        // once — sleep was validated over two reads and assigned
        // from a third, delayMs read four times, so a flipping
        // getter handed the batch a non-function sleep or a
        // negative/Infinity delay the guards never saw.
        const sleepOption = options?.sleep;
        const delayOption = options?.delayMs;
        if (sleepOption !== undefined && typeof sleepOption !== 'function') {
            throw new errors_js_1.KernelError('service/invalid-request', 'newsletterBatchAction sleep must be a function when supplied', {});
        }
        // HB-963 add. 1: clamp to the 32-bit timer ceiling — a
        // larger delay overflowed setTimeout to ~1 ms, silently
        // dropping the inter-action pacing the host asked for.
        const delayMs = delayOption === undefined
            ? exports.NEWSLETTER_BATCH_DEFAULT_DELAY_MS
            : Number.isFinite(delayOption) && delayOption >= 0
                ? Math.min(Math.trunc(delayOption), MAX_TIMER_MS)
                : exports.NEWSLETTER_BATCH_DEFAULT_DELAY_MS;
        const sleep = sleepOption ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
        const runOne = async (jid) => {
            switch (action) {
                case 'follow':
                    return this.followNewsletter(jid);
                case 'unfollow':
                    return this.unfollowNewsletter(jid);
                case 'mute':
                    return this.muteNewsletter(jid);
                case 'unmute':
                    return this.unmuteNewsletter(jid);
                case 'delete':
                    return this.deleteNewsletter(jid);
                default:
                    // Unreachable while the boundary check above stands;
                    // kept so a future dispatch path can never fall
                    // through to a fabricated success (HB-729 add. 5).
                    throw new errors_js_1.KernelError('service/invalid-request', `newsletterBatchAction received an unsupported action: "${String(action)}"`, {});
            }
        };
        const outcomes = [];
        for (const [index, jid] of jidList.entries()) {
            if (index > 0 && delayMs > 0) {
                // HB-676 addendum 11: the inter-action delay sits
                // between channels, outside runOne's per-item guard —
                // a sleep port that throws or rejects must not abort
                // the batch or discard the outcomes already
                // collected. The channel whose delay failed carries
                // the failure as its own outcome and the batch
                // continues, per this method's contract.
                try {
                    await sleep(delayMs);
                }
                catch (error) {
                    outcomes.push({ jid, ok: false, errorCode: error instanceof errors_js_1.KernelError ? error.code : 'service/batch-sleep-failed' });
                    continue;
                }
            }
            try {
                await runOne(jid);
                outcomes.push({ jid, ok: true });
            }
            catch (error) {
                outcomes.push({ jid, ok: false, errorCode: error instanceof errors_js_1.KernelError ? error.code : 'service/batch-action-failed' });
            }
        }
        return outcomes;
    }
    async updateNewsletter(jid, updates) {
        // HB-961: an undefined/empty jid was dropped by
        // JSON.stringify, so the update departed without a
        // newsletter_id; an undefined update value (a name or
        // description the caller never supplied) was dropped the
        // same way, leaving an empty updates object that still
        // resolved and emitted as a change. Every public wrapper
        // funnels through here, so the guard lives at this choke
        // point.
        if (typeof jid !== 'string' || jid.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'updateNewsletter requires a channel JID', {});
        }
        for (const [field, value] of Object.entries(updates)) {
            if (value === undefined) {
                throw new errors_js_1.KernelError('service/invalid-request', `updateNewsletter requires a defined ${field} value`, {});
            }
        }
        await this.iq.queryMex({ newsletter_id: jid, updates: { ...updates, settings: null } }, QUERY_IDS.updateMetadata, DATA_PATHS.update);
        // Picture updates carry base64 image bytes on the wire; the
        // event reports that the picture changed, never the bytes.
        const settings = { ...updates };
        if ('picture' in settings) {
            settings['picture'] = typeof settings['picture'] === 'string' && settings['picture'].length === 0 ? 'removed' : 'updated';
        }
        this.bus?.emit('newsletter-settings.update', { jid, settings });
    }
    async updateNewsletterName(jid, name) {
        return this.updateNewsletter(jid, { name });
    }
    async updateNewsletterDescription(jid, description) {
        return this.updateNewsletter(jid, { description });
    }
    /** Picture updates carry the image bytes base64-encoded (wire fact). */
    async updateNewsletterPicture(jid, imageBytes) {
        if (!(imageBytes instanceof Uint8Array) || imageBytes.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'updateNewsletterPicture requires non-empty image bytes', {});
        }
        return this.updateNewsletter(jid, { picture: Buffer.from(imageBytes).toString('base64') });
    }
    async removeNewsletterPicture(jid) {
        return this.updateNewsletter(jid, { picture: '' });
    }
    async followNewsletter(jid) {
        // HB-961: an undefined/empty jid was dropped by
        // JSON.stringify inside queryMex, so the query departed
        // without a target, resolved, and emitted a success event
        // for a channel that was never named.
        if (typeof jid !== 'string' || jid.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'followNewsletter requires a channel JID', {});
        }
        await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.follow, DATA_PATHS.follow);
        this.bus?.emit('newsletter-participants.update', { jid, action: 'follow' });
    }
    async unfollowNewsletter(jid) {
        // HB-961: same unguarded newsletter_id as followNewsletter above.
        if (typeof jid !== 'string' || jid.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'unfollowNewsletter requires a channel JID', {});
        }
        await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.unfollow, DATA_PATHS.unfollow);
        this.bus?.emit('newsletter-participants.update', { jid, action: 'unfollow' });
    }
    async muteNewsletter(jid) {
        // HB-961: same unguarded newsletter_id as followNewsletter above.
        if (typeof jid !== 'string' || jid.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'muteNewsletter requires a channel JID', {});
        }
        await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.mute, DATA_PATHS.mute);
        // HB-669: every other channel state mutation in this class
        // emits after the Mex call succeeds; mute must too, so stores
        // tracking muteState do not keep the stale value.
        this.bus?.emit('newsletter-settings.update', { jid, settings: { muteState: 'ON' } });
    }
    async unmuteNewsletter(jid) {
        // HB-961: same unguarded newsletter_id as followNewsletter above.
        if (typeof jid !== 'string' || jid.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'unmuteNewsletter requires a channel JID', {});
        }
        await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.unmute, DATA_PATHS.unmute);
        this.bus?.emit('newsletter-settings.update', { jid, settings: { muteState: 'OFF' } });
    }
    async reactToMessage(jid, messageId, reaction) {
        // Shape validation at the boundary (HB-765): an empty or
        // non-string messageId would be sent as a missing/empty
        // server_id attr (the encoder drops non-string attrs
        // silently) and reported as success, and a non-string
        // reaction rides the same hole — reject both structurally
        // before anything is sent or emitted.
        // HB-765 addendum 1: the jid rode the same hole — it went
        // into the stanza's `to` attr unvalidated, so a non-string
        // jid produced an untargeted reaction stanza that still
        // resolved and emitted as a success. It is validated with
        // the same guard, first.
        if (typeof jid !== 'string' || jid.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'reactToMessage requires a non-empty string jid', {
                received: jid === null ? 'null' : typeof jid
            });
        }
        if (typeof messageId !== 'string' || messageId.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'reactToMessage requires a non-empty string messageId', {
                received: messageId === null ? 'null' : typeof messageId
            });
        }
        if (reaction !== undefined && typeof reaction !== 'string') {
            throw new errors_js_1.KernelError('service/invalid-request', 'reactToMessage reaction must be a string when present', {
                received: reaction === null ? 'null' : typeof reaction
            });
        }
        // HB-765 addendum 3: an empty-string reaction is a string,
        // so it passed the check above — and the truthiness forks
        // below then treated it exactly as a removal (edit '7', no
        // reaction code, no reaction in the event), silently
        // deleting the caller's existing reaction. Removal is the
        // undefined case only; refuse '' at the boundary (the
        // sibling status-reaction builder's reqString does the
        // same).
        if (reaction === '') {
            throw new errors_js_1.KernelError('service/invalid-request', 'reactToMessage reaction must be a non-empty string when present', {});
        }
        const result = await this.port.query({
            tag: 'message',
            attrs: {
                to: jid,
                type: 'reaction',
                server_id: messageId,
                ...(reaction ? {} : { edit: '7' })
            },
            content: [{ tag: 'reaction', attrs: reaction ? { code: reaction } : {} }]
        });
        // The reaction is a <message> stanza, not an iq, so the iq
        // shape check does not apply — but the server's error reply
        // must not be mistaken for success. assertIqOk is the same
        // error validation without demanding an iq tag.
        (0, iq_js_1.assertIqOk)(result, 'newsletter:reaction');
        this.bus?.emit('newsletter.reaction', {
            jid,
            messageId,
            ...(reaction ? { reaction } : {})
        });
    }
    async fetchMessages(jid, count) {
        // HB-887: the jid went out verbatim as the query's `to` —
        // the encoder drops a non-string attribute and forwards an
        // empty string untouched, so a malformed address departed
        // as an iq with no target (or an empty one) instead of
        // failing at this boundary like the sibling channel
        // operations.
        if (typeof jid !== 'string' || (0, identity_js_1.classifyAddress)(jid) !== 'newsletter') {
            throw new errors_js_1.KernelError('service/invalid-request', 'fetchMessages requires a channel JID', {});
        }
        const result = await this.iq.queryIq({
            to: jid,
            xmlns: 'newsletter',
            type: 'get',
            child: { tag: 'message_updates', attrs: { count: String((0, iq_js_1.sanitizeLimit)(count, 50, 500)) } }
        });
        const updates = (0, iq_js_1.childOf)(result, 'message_updates');
        if (!updates) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter fetch response carried no message_updates node', {});
        }
        const refs = (0, iq_js_1.childrenNamed)(updates, 'message').slice(0, MAX_FETCHED_MESSAGE_REFS).map((entry) => {
            const ref = {};
            const serverId = (0, iq_js_1.attrOf)(entry, 'server_id');
            if (serverId !== undefined) {
                ref.serverId = serverId;
            }
            const id = (0, iq_js_1.attrOf)(entry, 'id');
            if (id !== undefined) {
                ref.id = id;
            }
            const type = (0, iq_js_1.attrOf)(entry, 'type');
            if (type !== undefined) {
                ref.type = type;
            }
            return ref;
        });
        this.bus?.emit('newsletter.view', { jid, count: refs.length });
        return refs;
    }
    /**
     * Resolve a channel invite (a `whatsapp.com/channel/...` link or a
     * bare code) to the channel's JID (D-1504-A): an invite-keyed Mex
     * metadata query — the recorded data path with key type INVITE,
     * under the tree's recorded newsletter-metadata query id (no
     * invite-specific query id is recorded; see the catalog entry).
     */
    async newsletterJidFromInvite(invite) {
        const code = (0, exports.extractNewsletterInviteCode)(invite);
        const raw = await this.iq.queryMex({ input: { key: code, type: 'INVITE' } }, QUERY_IDS.metadata, DATA_PATHS.metadataByInvite);
        return (0, exports.parseNewsletterMetadata)(raw).id;
    }
    /**
     * Forward content into a channel with its channel attribution
     * attached (D-1501-A): the attribution is merged into the
     * content's context here, and the send itself is delegated to the
     * caller-supplied port — without a port the forward is refused
     * structurally instead of being silently dropped.
     */
    async sendForwardChannel(jid, content, info, sender) {
        if (typeof jid !== 'string' || (0, identity_js_1.classifyAddress)(jid) !== 'newsletter') {
            throw new errors_js_1.KernelError('service/invalid-request', 'sendForwardChannel requires a channel JID', {});
        }
        const merged = (0, exports.buildForwardChannelContent)(content, info);
        // HB-902: the guard only refused an undefined sender, so a
        // null sender reached `sender.send` and surfaced as a raw
        // TypeError. Refuse a null sender the same way, before any
        // merge or port call.
        if (sender == null || typeof sender.send !== 'function') {
            throw new errors_js_1.KernelError('service/send-forward-no-transport', 'sendForwardChannel requires a send port', {});
        }
        try {
            return await sender.send(jid, merged);
        }
        catch (err) {
            throw new errors_js_1.KernelError('service/send-forward-failed', 'the channel forward send port failed', {
                code: err instanceof errors_js_1.KernelError ? err.code : 'unknown'
            });
        }
    }
    async getSubscribers(jid) {
        // HB-961: same unguarded newsletter_id as followNewsletter above.
        if (typeof jid !== 'string' || jid.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'getSubscribers requires a channel JID', {});
        }
        const raw = await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.subscribers, DATA_PATHS.subscribers);
        if (!isRecord(raw) || raw.subscribers === undefined) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter subscribers payload carried no count', {});
        }
        // HB-888: sanitizeInt collapsed a present-but-garbage count
        // ("abc", -5, null) to its 0 fallback, surfacing a
        // fabricated "this channel has 0 subscribers" fact. A
        // count that is not a finite non-negative number refuses
        // the payload instead.
        const subscribers = strictNonNegativeInt(raw.subscribers);
        if (subscribers === undefined) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter subscribers payload carried an unusable count', {});
        }
        return { subscribers };
    }
}
exports.NewsletterService = NewsletterService;
//# sourceMappingURL=newsletter.js.map