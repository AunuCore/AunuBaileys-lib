"use strict";
// Newsletter status sender (D-1481-C) — LOCAL surface.
//
// Recorded facts this module implements (spec fragment
// spec/catalog-fragments/p2-scheduled.md, written before this code):
// the surface exists as a status node builder, a status reaction node
// builder, a status revoke node builder, an ack parser, and a sender
// factory. ONE stanza shape used here is recorded in this tree: the
// newsletter reaction pattern of NewsletterService.reactToMessage —
// a <message> stanza addressed to the newsletter jid with
// type="reaction" and server_id, carrying a <reaction code="...">
// child, with edit="7" marking a removal. The reaction builder below
// follows that pattern exactly.
//
// NOT recorded, and therefore NOT invented as wire claims: the exact
// server stanza shape for revoking a newsletter status. (The POSTING
// shape was recorded later by D-1704-C addendum 1 — a top-level
// <status> stanza with a <plaintext> child; see
// buildChannelStatusPublishNode below. The older sendStatus node
// stays the LOCAL layout it always was.)
// The status and revoke nodes are this module's own LOCAL node layout
// (a <message> addressed to the newsletter jid whose child carries the
// tree-encoded content bytes / a bare <revoke> child), clearly marked
// as such; their wire conformance stays DEFERRED until the shape is
// recorded. The ack parser is defensive over the tree's general node
// shape (attributes + an <error> child, read through the shared
// stanza-error guard), not a claim about an ack layout.
//
// Every malformed input is rejected at the boundary with a structured
// KernelError whose code starts with 'newsletter-status/'.
Object.defineProperty(exports, "__esModule", { value: true });
exports.makeChannelStatus = exports.makeNewsletterStatusSender = exports.parseNewsletterStatusAck = exports.ChannelStatusService = exports.ChannelStatusReceiver = exports.buildChannelStatusAckNode = exports.parseChannelStatusList = exports.buildChannelStatusListNode = exports.parseChannelStatusNode = exports.buildChannelStatusPublishNode = exports.applyChannelStatusAttribution = exports.buildChannelStatusAttribution = exports.NEWSLETTER_STATUS_ATTRIBUTION_TYPE = exports.buildNewsletterStatusRevokeNode = exports.buildNewsletterStatusReactionNode = exports.buildNewsletterStatusNode = void 0;
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const iq_js_1 = require("./iq.js");
const message_proto_js_1 = require("./message-proto.js");
const messages_js_1 = require("./messages.js");
const newsletter_js_1 = require("./newsletter.js");
// ---- guards -----------------------------------------------------------------
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`newsletter-status/${code}`, message, context);
};
// HB-1004 addendum 225: Array.isArray itself throws on a revoked
// proxy; the shape probes are guarded so a revoked host value
// takes the site's structured refusal instead of a raw TypeError.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
const isRecord = (value) => {
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    catch {
        return false;
    }
};
// fix2139 (HB-676 addendum 258) + fix2141 (HB-676
// addendum 260): a record ack carrying a definitive
// refusal field — acknowledged:false or a present,
// non-empty error — is the same "not sent" verdict
// false/null already were; only a void ack or a record
// without those fields is lawful. A throwing accessor is
// unreadable, hence refused, never a raw escape.
// fix2468-fix2474 (batch 3.1.8): the ack judgement is
// the shared definitive-field judgement below, so a
// non-empty errors field refuses an ack exactly like a
// non-empty error — every ack caller in this file
// (receiver emit/ack-send, service post) judges alike.
const isRefusedAck = (ack) => {
    if (ack === undefined) {
        return false;
    }
    if (!isRecord(ack)) {
        return true;
    }
    return hasDefinitiveRefusal(ack);
};
// HB-1004 addendum 226: instanceof runs getPrototypeOf on the
// caught value, which throws afresh on a revoked proxy inside
// the catch that exists to produce the structured verdict.
// fix2409 (HB-982 addendum 262): an input record
// carrying a definitive refusal field — acknowledged:false
// or a present, non-empty error/errors — states its own
// failure; only a record without those fields (or with
// empty ones) is lawful. A throwing accessor is
// unreadable, hence refused, never a raw escape.
// fix2468-fix2474 (batch 3.1.8): the canonical form — a
// callable carrier (a port slot, a fetch, a handle) is
// judged like any other material, and the empty
// spellings (0, '', false, null, undefined, []) stay
// lawful on both fields.
const hasDefinitiveRefusal = (value) => {
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
        return false;
    }
    try {
        const record = value;
        if (record['acknowledged'] === false) {
            return true;
        }
        const errors = record['errors'];
        if (isArrayValue(errors) ? errors.length > 0 : errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '') {
            return true;
        }
        const error = record['error'];
        return error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(isArrayValue(error) && error.length === 0);
    }
    catch {
        return true;
    }
};
// fix2621-fix2623 (HB-1007 addendum 13, HB-676
// addenda 294/295): the answer carrier itself takes
// the definitive judgement before adoption sheds its
// fields — a lawful value inside a Promise/thenable
// carrying a definitive refusal field is the port
// stating its own failure, so the slot verdict below
// must not read the value as success. A plain
// (non-thenable) definitive value keeps the downstream
// judgement it already had; only the carrier needs
// judging here. A throwing `then` getter beside
// definitive fields is unreadable, hence definitive.
const isDefinitiveThenableAnswer = (value) => {
    if (!hasDefinitiveRefusal(value)) {
        return false;
    }
    try {
        return typeof value.then === 'function';
    }
    catch {
        return true;
    }
};
// A refused carrier's settlement is swallowed so a
// late rejection cannot orphan behind the verdict.
const swallowAnswerSettlement = (value) => {
    void (0, thenable_js_1.adoptThenable)(value).then(() => undefined, () => undefined);
};
const isKernelErrorValue = (error) => {
    try {
        return error instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 227: a typeof verdict accepts a revoked
// callable as a live port method; the failure then surfaces
// as a raw TypeError at first use instead of the structured
// invalid-port refusal a non-function earns at construction.
// A function that cannot answer its own prototype is not a
// live callable.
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
/** Read one port method exactly once under guard; an unreadable port answers undefined (HB-1004 addenda 225/227). */
const readPortMethod = (port, name) => {
    try {
        return port !== null && typeof port === 'object' && !isArrayValue(port) ? port[name] : undefined;
    }
    catch {
        return undefined;
    }
};
/** Wire epoch bound for stanza timestamps (2100-01-01), the receive pipeline's MAX_WIRE_TIMESTAMP_SECONDS. */
const MAX_STATUS_TIMESTAMP_SECONDS = 4_102_444_800;
// HB-676 addendum 93: render a foreign handoff failure
// defensively — a throwing message getter must not replace
// the structured verdict it is being rendered into.
const safeErrorMessage = (error) => {
    try {
        const text = error instanceof Error ? error.message : String(error);
        // HB-1018 addendum 117: cap through the kernel renderer so a
        // slice between surrogate halves drops whole, never U+FFFD.
        return typeof text === 'string' ? (0, safe_render_js_1.sliceWellFormed)(text, 512) : 'unknown error';
    }
    catch {
        return 'unknown error';
    }
};
// HB-1004 addendum 143: read one host/wire-supplied field,
// converting a throwing getter into the structured refusal for
// that boundary.
const hostRead = (read, code) => {
    try {
        return read();
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        return fail(code, 'newsletter status input could not be read (an accessor threw)');
    }
};
const reqRecord = (value, what) => {
    if (!isRecord(value)) {
        fail('invalid-input', `${what} must be an object`, { what });
    }
    return value;
};
const reqString = (value, what) => {
    // HB-1018 addendum 16: every caller here names an identifier
    // or a code (jid, serverId, reaction, id, type), so
    // whitespace anywhere — blank included — names nothing.
    // Addendum 74: a lone surrogate or C0/DEL control names
    // nothing either (a reaction is emoji text, so the
    // zero-width joiner class stays legal).
    if (typeof value !== 'string' || value.length === 0 || /[\s\u0000-\u001f\u007f]/.test(value) || (0, safe_render_js_1.hasLoneSurrogate)(value)) {
        fail('invalid-input', `${what} must be a non-empty string`, { what });
    }
    return value;
};
const reqNewsletterJid = (value) => {
    const jid = reqString(value, 'newsletter jid');
    // HB-858 addendum 6: the domain suffix alone is not the
    // binding — 'abc@newsletter' and the ghost spelling
    // '00123@newsletter' classified as newsletter and
    // published statuses to channels that do not exist,
    // resolving as success on a fire-and-forget stanza path
    // with no ack to correct the verdict. The user part
    // takes the canonical digit shape the channel fields
    // elsewhere enforce, within the identifier length cap.
    const user = jid.slice(0, jid.lastIndexOf('@'));
    // HB-849 addendum 14: the canonical shape also caps the
    // userpart at 32 digits, like every other channel binding.
    if ((0, identity_js_1.classifyAddress)(jid) !== 'newsletter' || jid.length > 256 || !/^(?:0|[1-9][0-9]{0,31})$/.test(user)) {
        fail('invalid-jid', `a newsletter status target must be a newsletter address with a canonical digit user part, got "${jid}"`, { jid });
    }
    return jid;
};
/**
 * The canonical channel address a wire sender names, or undefined:
 * a newsletter address whose userpart is canonical decimal (no
 * leading zeros, at most 32 digits), device-stripped — the
 * notification sender binding (HB-849 addendum 14).
 */
const canonicalChannelAddressOf = (value) => {
    if ((0, identity_js_1.classifyAddress)(value) !== 'newsletter') {
        return undefined;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    return parsed !== undefined && /^(?:0|[1-9][0-9]{0,31})$/.test(parsed.user) ? `${parsed.user}@newsletter` : undefined;
};
/**
 * Build the local status node: a <message> addressed to the
 * newsletter jid with one <status> child carrying the tree-encoded
 * content proto bytes. LOCAL layout (see the header): no unrecorded
 * stanza attribute is claimed as a server fact.
 */
const buildNewsletterStatusNode = (input) => {
    const record = reqRecord(input, 'newsletter status input');
    // fix2409 (HB-982 addendum 262): a lawful input beside
    // a definitive refusal field builds no node — the
    // invalid-input verdict an error-only input earns.
    if (hasDefinitiveRefusal(record)) {
        fail('invalid-input', 'newsletter status input carried a definitive refusal', { what: 'newsletter status input' });
    }
    const jid = reqNewsletterJid(hostRead(() => record['jid'], 'invalid-input'));
    // HB-1004 addendum 114: pin content once — the presence check
    // read it and the encoder re-read it, so a changing getter
    // was checked as one value and encoded as another.
    const content = hostRead(() => record['content'], 'invalid-input');
    if (content === undefined) {
        fail('invalid-input', 'a newsletter status needs content');
    }
    const protoBytes = (0, message_proto_js_1.buildMessageProto)(content);
    return {
        tag: 'message',
        attrs: { to: jid },
        content: [{ tag: 'status', attrs: {}, content: protoBytes }]
    };
};
exports.buildNewsletterStatusNode = buildNewsletterStatusNode;
/**
 * Build a status reaction node in the exact newsletter reaction
 * pattern this tree records (see the header): type="reaction",
 * server_id, a <reaction code> child — or edit="7" with an empty
 * <reaction> child when the reaction is being removed.
 */
const NEWSLETTER_STATUS_REACTION_KEYS = new Set(['jid', 'serverId', 'reaction']);
/** Identifier cap for a status server id, the shared clean-identifier bound. */
const MAX_NEWSLETTER_STATUS_SERVER_ID_LENGTH = 256;
/** Display-text cap for a reaction code, the newsletter reaction bound. */
const MAX_NEWSLETTER_STATUS_REACTION_LENGTH = 4096;
const buildNewsletterStatusReactionNode = (input) => {
    const record = reqRecord(input, 'newsletter status reaction input');
    // HB-729 addendum 54 (fix1751): a typo'd key ('reactionn')
    // was dropped silently and the builder produced a
    // REMOVAL node — the caller's set-reaction intent
    // inverted into a delete with no verdict. Unknown keys
    // refuse, like the channel-status publish builder.
    rejectUnknownChannelStatusKeys(record, NEWSLETTER_STATUS_REACTION_KEYS, 'newsletter status reaction input');
    const jid = reqNewsletterJid(hostRead(() => record['jid'], 'invalid-input'));
    const serverId = reqString(hostRead(() => record['serverId'], 'invalid-input'), 'newsletter status serverId');
    if (serverId.length > MAX_NEWSLETTER_STATUS_SERVER_ID_LENGTH) {
        fail('invalid-input', 'newsletter status serverId must be within the identifier length cap', { what: 'serverId' });
    }
    const reactionRaw = hostRead(() => record['reaction'], 'invalid-input');
    const reaction = reactionRaw !== undefined ? reqString(reactionRaw, 'newsletter status reaction') : undefined;
    if (reaction !== undefined && reaction.length > MAX_NEWSLETTER_STATUS_REACTION_LENGTH) {
        fail('invalid-input', 'newsletter status reaction must be within the display length cap', { what: 'reaction' });
    }
    return {
        tag: 'message',
        attrs: {
            to: jid,
            type: 'reaction',
            server_id: serverId,
            ...(reaction !== undefined ? {} : { edit: '7' })
        },
        content: [{ tag: 'reaction', attrs: reaction !== undefined ? { code: reaction } : {} }]
    };
};
exports.buildNewsletterStatusReactionNode = buildNewsletterStatusReactionNode;
/**
 * Build the local revoke node: a <message> addressed to the
 * newsletter jid with server_id and one bare <revoke> child. LOCAL
 * layout (see the header) — the server revoke stanza shape is not
 * recorded, so this is a validated local surface, not a wire claim.
 */
const buildNewsletterStatusRevokeNode = (input) => {
    const record = reqRecord(input, 'newsletter status revoke input');
    const jid = reqNewsletterJid(hostRead(() => record['jid'], 'invalid-input'));
    const serverId = reqString(hostRead(() => record['serverId'], 'invalid-input'), 'newsletter status serverId');
    // fix2052 (HB-982 addendum 230): the revoke serverId takes
    // the same identifier cap the reaction builder enforces —
    // an overlong id rode whole as the stanza's server_id.
    if (serverId.length > MAX_NEWSLETTER_STATUS_SERVER_ID_LENGTH) {
        fail('invalid-input', 'newsletter status serverId must be within the identifier length cap', { what: 'serverId' });
    }
    return {
        tag: 'message',
        attrs: { to: jid, server_id: serverId },
        content: [{ tag: 'revoke', attrs: {} }]
    };
};
exports.buildNewsletterStatusRevokeNode = buildNewsletterStatusRevokeNode;
/** D-1704-C addendum 2: the recorded status-attribution type for a newsletter status (statusAttributions type 9). */
exports.NEWSLETTER_STATUS_ATTRIBUTION_TYPE = 9;
/**
 * D-1704-C addendum 2: the recorded attribution object a
 * channel-status publish carries — a statusAttributions entry of
 * type NEWSLETTER_STATUS_ATTRIBUTION_TYPE (9) and a
 * featureEligibilities.canBeReshared of true. The proto layer
 * encodes it into the content's ContextInfo (statusAttributions
 * field 65, featureEligibilities field 49 with canBeReshared
 * field 4) when the publish content carries it.
 */
const buildChannelStatusAttribution = () => ({
    statusAttributions: [{ type: exports.NEWSLETTER_STATUS_ATTRIBUTION_TYPE }],
    featureEligibilities: { canBeReshared: true }
});
exports.buildChannelStatusAttribution = buildChannelStatusAttribution;
/**
 * Merge the recorded channel-status attribution into one content
 * value's context (object level, D-1704-C addendum 2). A
 * non-object content cannot carry a context and is refused
 * structured instead of silently dropping the attribution.
 */
const applyChannelStatusAttribution = (content) => {
    if (!isRecord(content)) {
        return fail('invalid-input', 'channel status attribution needs object content to carry its context');
    }
    // fix2474 (HB-982 addendum 270): definitive content —
    // the record itself or an inner shape the spread would
    // carry along — states its own failure; it takes the
    // invalid-input verdict instead of receiving the
    // attribution with the refusal field riding along.
    if (hasDefinitiveRefusal(content)) {
        return fail('invalid-input', 'channel status attribution content carried a definitive refusal');
    }
    // HB-1004 addendum 382 (fix1632): the spread read
    // own-enumerable getters outside any guard — a throwing
    // getter escaped raw instead of this verdict.
    try {
        const record = content;
        for (const key of Object.keys(record)) {
            if (hasDefinitiveRefusal(record[key])) {
                return fail('invalid-input', 'channel status attribution content carried a definitive refusal');
            }
        }
        return { ...record, channelStatusAttribution: (0, exports.buildChannelStatusAttribution)() };
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        return fail('invalid-input', 'channel status attribution content could not be read (an accessor threw)');
    }
};
exports.applyChannelStatusAttribution = applyChannelStatusAttribution;
/** Build the recorded channel-status publish stanza (D-1704-C addenda 1-2). */
/**
 * HB-729 addendum 40: builder inputs take a closed key
 * set — a typo (`mediaID`) used to pass silently and
 * publish a text status with no media_id. Unknown keys
 * refuse.
 */
const rejectUnknownChannelStatusKeys = (record, known, what) => {
    let keys;
    try {
        keys = Object.keys(record);
    }
    catch {
        return fail('invalid-input', `${what} could not be read (an accessor threw)`);
    }
    for (const key of keys) {
        if (!known.has(key)) {
            fail('invalid-input', `${what} received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`);
        }
    }
};
const CHANNEL_STATUS_PUBLISH_KEYS = new Set(['jid', 'id', 'content', 'type', 'mediaId', 'mediaType', 'attribution']);
const CHANNEL_STATUS_POST_KEYS = new Set(['jid', 'content', 'type', 'mediaId', 'mediaType', 'attribution']);
const buildChannelStatusPublishNode = (input) => {
    const record = reqRecord(input, 'channel status publish input');
    rejectUnknownChannelStatusKeys(record, CHANNEL_STATUS_PUBLISH_KEYS, 'channel status publish input');
    const jid = reqNewsletterJid(hostRead(() => record['jid'], 'invalid-input'));
    const id = reqString(hostRead(() => record['id'], 'invalid-input'), 'channel status id');
    // fix2053 (HB-982 addendum 231): the stamped id and type
    // take the clean-identifier binding mediaId/mediaType
    // already take — overlong values rode whole on the stanza
    // (and type returned whole to the postStatus caller).
    if (!(0, iq_js_1.isCleanIdentifier)(id)) {
        fail('invalid-input', 'channel status id must be a clean identifier', { what: 'id' });
    }
    const contentRaw = hostRead(() => record['content'], 'invalid-input');
    if (contentRaw === undefined) {
        fail('invalid-input', 'a channel status needs content');
    }
    // D-1704-C addendum 2: a media publish stamps media_id on
    // the <status> stanza and mediatype on its <plaintext>
    // child, with type 'media' for the recorded image/video
    // publish. Both facets take the clean-identifier binding
    // every other stamped identifier here takes.
    const mediaIdRaw = hostRead(() => record['mediaId'], 'invalid-input');
    const mediaId = mediaIdRaw !== undefined ? reqString(mediaIdRaw, 'channel status mediaId') : undefined;
    if (mediaId !== undefined && !(0, iq_js_1.isCleanIdentifier)(mediaId)) {
        fail('invalid-input', 'channel status mediaId must be a clean identifier', { what: 'mediaId' });
    }
    const mediaTypeRaw = hostRead(() => record['mediaType'], 'invalid-input');
    const mediaType = mediaTypeRaw !== undefined ? reqString(mediaTypeRaw, 'channel status mediaType') : undefined;
    if (mediaType !== undefined && !(0, iq_js_1.isCleanIdentifier)(mediaType)) {
        fail('invalid-input', 'channel status mediaType must be a clean identifier', { what: 'mediaType' });
    }
    const attributionRaw = hostRead(() => record['attribution'], 'invalid-input');
    if (attributionRaw !== undefined && typeof attributionRaw !== 'boolean') {
        fail('invalid-input', 'channel status attribution must be a boolean when present', { what: 'attribution' });
    }
    const typeRaw = hostRead(() => record['type'], 'invalid-input');
    // HB-974 addendum 62: the builder defaulted type
    // 'text' for any content without a mediaId, while
    // postStatus refuses non-text content without an
    // explicit type — a location content built a stanza
    // stamped type text. The builder takes the service's
    // kind/type rule.
    let type;
    if (typeRaw !== undefined) {
        type = reqString(typeRaw, 'channel status type');
        // fix2053 (HB-982 addendum 231): see the id binding above.
        if (!(0, iq_js_1.isCleanIdentifier)(type)) {
            fail('invalid-input', 'channel status type must be a clean identifier', { what: 'type' });
        }
    }
    else if (mediaId !== undefined) {
        type = 'media';
    }
    else if ((0, message_proto_js_1.contentKindOf)(contentRaw) === 'text') {
        type = 'text';
    }
    else {
        return fail('type-required', `channel status content of kind "${(0, message_proto_js_1.contentKindOf)(contentRaw)}" needs an explicit type`, {
            kind: (0, message_proto_js_1.contentKindOf)(contentRaw)
        });
    }
    const content = attributionRaw === true ? (0, exports.applyChannelStatusAttribution)(contentRaw) : contentRaw;
    const protoBytes = (0, message_proto_js_1.buildMessageProto)(content);
    return {
        tag: 'status',
        attrs: { to: jid, id, type, ...(mediaId !== undefined ? { media_id: mediaId } : {}) },
        content: [{ tag: 'plaintext', attrs: mediaType !== undefined ? { mediatype: mediaType } : {}, content: protoBytes }]
    };
};
exports.buildChannelStatusPublishNode = buildChannelStatusPublishNode;
/**
 * Decode an incoming channel-status stanza (D-1704-C addendum 1):
 * a top-level <status> node whose <plaintext> child carries the
 * message proto bytes. Anything else is a structured refusal.
 */
const parseChannelStatusNode = (node) => {
    // fix2468 (HB-982 addendum 266): a definitive layer at
    // any depth of this stanza — node, attrs, content
    // array, plaintext child, or its bytes — takes the
    // invalid-status-node verdict an error-only node takes.
    if (hasDefinitiveRefusal(node) || !isRecord(node) || hostRead(() => node.tag, 'invalid-status-node') !== 'status') {
        fail('invalid-status-node', 'a channel status must arrive as a top-level <status> stanza');
    }
    const statusNode = node;
    const attrsRaw = hostRead(() => statusNode.attrs, 'invalid-status-node');
    if (hasDefinitiveRefusal(attrsRaw)) {
        fail('invalid-status-node', 'a channel status stanza attrs carried a definitive refusal');
    }
    const attrs = isRecord(attrsRaw) ? attrsRaw : {};
    const fromRaw = hostRead(() => attrs['from'], 'invalid-status-node');
    // HB-849 addendum 14: the sender binds to its canonical
    // channel address, like the notification side — a ghost
    // spelling ('abc@newsletter', a leading-zero id) decoded
    // as a status from a channel that does not exist. A
    // device suffix drops into the canonical form.
    const channelJid = typeof fromRaw === 'string' ? canonicalChannelAddressOf(fromRaw) : undefined;
    if (channelJid === undefined) {
        return fail('invalid-status-node', 'a channel status stanza must be addressed from a newsletter channel', {});
    }
    // HB-1018 addendum 16: a whitespace-bearing id/server_id is
    // absent, the ack-parser rule — a blank server_id must not
    // shadow a valid id, and blank alone is still refused.
    // HB-1051 addendum 1: parser and ack builder now share
    // one id contract — the clean-identifier binding (the
    // 256-char cap included). The parser used to accept an
    // id the ack builder could never name, so the status
    // parsed, emitted, and redelivered forever unacked.
    const nonBlankId = (value) => typeof value === 'string' && value.length > 0 && !/[\s\u0000-\u001f\u007f]/.test(value) && !(0, safe_render_js_1.hasLoneSurrogate)(value) ? value : undefined;
    const cleanId = (value) => ((0, iq_js_1.isCleanIdentifier)(value) ? value : undefined);
    const id = cleanId(hostRead(() => attrs['server_id'], 'invalid-status-node')) ?? cleanId(hostRead(() => attrs['id'], 'invalid-status-node'));
    if (id === undefined) {
        return fail('invalid-status-node', 'a channel status stanza carries neither an id nor a server_id');
    }
    const contentRaw = hostRead(() => statusNode.content, 'invalid-status-node');
    if (hasDefinitiveRefusal(contentRaw)) {
        fail('invalid-status-node', 'a channel status stanza content carried a definitive refusal');
    }
    const children = isArrayValue(contentRaw) ? contentRaw : [];
    const plain = hostRead(() => children.find((child) => child !== null && typeof child === 'object' && child.tag === 'plaintext' && child.content instanceof Uint8Array), 'invalid-status-node');
    if (plain === undefined) {
        return fail('invalid-status-node', 'a channel status stanza carries no <plaintext> message payload');
    }
    // fix2468: the plaintext child and its bytes are
    // judged before decoding — definitive bytes never
    // reach the proto parser as a lawful payload.
    const plainBytes = hostRead(() => plain.content, 'invalid-status-node');
    const plainAttrs = hostRead(() => plain.attrs, 'invalid-status-node');
    if (hasDefinitiveRefusal(plain) || hasDefinitiveRefusal(plainAttrs) || hasDefinitiveRefusal(plainBytes)) {
        fail('invalid-status-node', 'a channel status <plaintext> payload carried a definitive refusal');
    }
    const parsed = (0, message_proto_js_1.parseMessageProto)(plainBytes).content;
    // HB-1019 addendum 2: the stanza `t` is decimal epoch
    // seconds or it is nothing — Number() accepted hex,
    // exponent and fractional spellings and huge digit runs
    // (1e23, Infinity), fabricating timestamps that render
    // as Invalid Date downstream. Strict decimal digits,
    // a safe integer, and the tree's wire epoch bound
    // (2100-01-01); anything else omits the timestamp.
    const tRaw = hostRead(() => attrs['t'], 'invalid-status-node');
    const tSeconds = typeof tRaw === 'string' && /^[0-9]+$/.test(tRaw) ? Number(tRaw) : Number.NaN;
    // HB-982 addendum 150: the stanza type takes the clean-identifier binding the list parser uses — a 5000-char or C1-bearing type surfaced whole.
    const typeRaw = cleanId(hostRead(() => attrs['type'], 'invalid-status-node'));
    return {
        id,
        channelJid,
        ...(typeRaw !== undefined ? { type: typeRaw } : {}),
        ...(Number.isSafeInteger(tSeconds) && tSeconds > 0 && tSeconds <= MAX_STATUS_TIMESTAMP_SECONDS ? { messageTimestamp: tSeconds * 1000 } : {}),
        content: parsed
    };
};
exports.parseChannelStatusNode = parseChannelStatusNode;
/** D-1704-C addendum 2: status entries one list parse examines (invariant A). */
const MAX_CHANNEL_STATUS_LIST_ENTRIES = 1024;
/** Build the recorded channel-status list iq (D-1704-C addendum 2). */
const buildChannelStatusListNode = (jid, count) => {
    const channelJid = reqNewsletterJid(jid);
    // The count is a bounded positive integer; an unusable
    // count takes the recorded default page instead of
    // departing as a fabricated bound.
    const boundedCount = typeof count === 'number' && Number.isFinite(count) ? Math.min(MAX_CHANNEL_STATUS_LIST_ENTRIES, Math.max(1, Math.trunc(count))) : 25;
    return {
        tag: 'iq',
        attrs: { to: iq_js_1.SERVER_JID, xmlns: 'newsletter', type: 'get' },
        content: [{ tag: 'statuses', attrs: { type: 'jid', jid: channelJid, count: String(boundedCount) } }]
    };
};
exports.buildChannelStatusListNode = buildChannelStatusListNode;
/**
 * Parse a channel-status list reply (D-1704-C addendum 2): the
 * <status> entries under the reply's <statuses> child (or the
 * reply node itself when it is the statuses container). An entry
 * without a clean id states no status and is skipped; `t` parses
 * strictly like the receive parser's; is_sender 'true' is the
 * only sender spelling.
 */
const parseChannelStatusList = (node) => {
    // fix2469 (HB-982 addendum 267): a definitive reply,
    // container, or entries array takes the
    // invalid-response verdict an error-only reply takes;
    // a definitive entry layer below is skipped instead.
    if (hasDefinitiveRefusal(node) || !isRecord(node)) {
        return fail('invalid-response', 'a channel status list reply must be a stanza node');
    }
    const reply = node;
    let container;
    try {
        container = reply.tag === 'statuses' ? reply : (0, iq_js_1.childOf)(reply, 'statuses');
    }
    catch {
        container = undefined;
    }
    if (container === undefined) {
        return fail('invalid-response', 'a channel status list reply carried no <statuses> node');
    }
    if (hasDefinitiveRefusal(container) || hasDefinitiveRefusal(hostRead(() => container.content, 'invalid-response'))) {
        return fail('invalid-response', 'a channel status list reply carried a definitive refusal');
    }
    const entries = [];
    // HB-795 addendum 63: first copy wins per status id —
    // two entries with one id fabricated two statuses.
    const seenEntryIds = new Set();
    let examined = 0;
    for (const { tag, node: entry } of (0, iq_js_1.iterateChildren)(container)) {
        examined += 1;
        if (examined > MAX_CHANNEL_STATUS_LIST_ENTRIES) {
            break;
        }
        if (tag !== 'status') {
            continue;
        }
        // fix2469: a definitive entry, its attrs, or its
        // content array states no status — skipped like an
        // entry without a clean id, without consuming the id.
        let entryAttrs;
        let entryContent;
        try {
            entryAttrs = entry.attrs;
            entryContent = entry.content;
        }
        catch {
            continue;
        }
        if (hasDefinitiveRefusal(entry) || hasDefinitiveRefusal(entryAttrs) || hasDefinitiveRefusal(entryContent)) {
            continue;
        }
        // fix2469: a definitive plaintext child (or its
        // attrs) refuses the whole entry, not only its
        // media type — judged before the id is consumed.
        const plain = (0, iq_js_1.childOf)(entry, 'plaintext');
        if (plain !== undefined) {
            let plainAttrs;
            try {
                plainAttrs = plain.attrs;
            }
            catch {
                plainAttrs = undefined;
            }
            if (hasDefinitiveRefusal(plain) || hasDefinitiveRefusal(plainAttrs)) {
                continue;
            }
        }
        const id = (0, iq_js_1.attrOf)(entry, 'id');
        if (!(0, iq_js_1.isCleanIdentifier)(id) || seenEntryIds.has(id)) {
            continue;
        }
        seenEntryIds.add(id);
        const serverId = (0, iq_js_1.attrOf)(entry, 'server_id');
        const tRaw = (0, iq_js_1.attrOf)(entry, 't');
        const tSeconds = typeof tRaw === 'string' && /^[0-9]+$/.test(tRaw) ? Number(tRaw) : Number.NaN;
        const type = (0, iq_js_1.attrOf)(entry, 'type');
        const mediaType = plain !== undefined ? (0, iq_js_1.attrOf)(plain, 'mediatype') : undefined;
        entries.push({
            id,
            ...((0, iq_js_1.isCleanIdentifier)(serverId) ? { serverId } : {}),
            ...(Number.isSafeInteger(tSeconds) && tSeconds > 0 && tSeconds <= MAX_STATUS_TIMESTAMP_SECONDS
                ? { messageTimestamp: tSeconds * 1000 }
                : {}),
            ...((0, iq_js_1.isCleanIdentifier)(type) ? { type } : {}),
            isSender: (0, iq_js_1.attrOf)(entry, 'is_sender') === 'true',
            ...((0, iq_js_1.isCleanIdentifier)(mediaType) ? { mediaType } : {})
        });
    }
    return entries;
};
exports.parseChannelStatusList = parseChannelStatusList;
/**
 * Build the ACK answering one <status> stanza that is not a channel
 * status, following the tree's recorded ack shape (the notification
 * ack pattern with the stanza's own class): <ack class="status" id
 * to>, echoing the stanza's type/participant/recipient when present.
 * A stanza without a sender or an id cannot be acked and yields
 * undefined.
 */
const buildChannelStatusAckNode = (node) => {
    let tag;
    try {
        tag = node && typeof node === 'object' ? node.tag : undefined;
    }
    catch {
        return undefined;
    }
    if (!node || typeof node !== 'object' || tag !== 'status') {
        return undefined;
    }
    const stanza = node;
    const from = (0, iq_js_1.attrOf)(stanza, 'from');
    // HB-1051 addendum 1: a stanza naming itself only by
    // server_id is acked by that id — the parser accepts
    // server_id as the status identity, so the ack builder
    // must be able to name it too. The id attribute wins
    // when both are stated (it names the stanza).
    const idAttr = (0, iq_js_1.attrOf)(stanza, 'id');
    const serverIdAttr = (0, iq_js_1.attrOf)(stanza, 'server_id');
    const id = (0, iq_js_1.isCleanIdentifier)(idAttr) ? idAttr : (0, iq_js_1.isCleanIdentifier)(serverIdAttr) ? serverIdAttr : undefined;
    // HB-1018 addendum 30: same clean-identifier binding as the
    // call ack — whitespace/C0/DEL identifiers are not acked or
    // echoed.
    if (!(0, iq_js_1.isCleanIdentifier)(from) || id === undefined) {
        return undefined;
    }
    const attrs = { class: 'status', id, to: from };
    const type = (0, iq_js_1.attrOf)(stanza, 'type');
    if ((0, iq_js_1.isCleanIdentifier)(type)) {
        attrs['type'] = type;
    }
    const participant = (0, iq_js_1.attrOf)(stanza, 'participant');
    if ((0, iq_js_1.isCleanIdentifier)(participant)) {
        attrs['participant'] = participant;
    }
    const recipient = (0, iq_js_1.attrOf)(stanza, 'recipient');
    if ((0, iq_js_1.isCleanIdentifier)(recipient)) {
        attrs['recipient'] = recipient;
    }
    // D-1704-C addendum 2: the recorded status ack layout
    // (class="status") also carries the stanza's server_id
    // and echoes a <status server_id> child — the server
    // names the status by its server id, not only by the
    // stanza id the ack's own id attribute echoes.
    if ((0, iq_js_1.isCleanIdentifier)(serverIdAttr)) {
        attrs['server_id'] = serverIdAttr;
        return { tag: 'ack', attrs, content: [{ tag: 'status', attrs: { server_id: serverIdAttr } }] };
    }
    return { tag: 'ack', attrs };
};
exports.buildChannelStatusAckNode = buildChannelStatusAckNode;
/** HB-1051: channel statuses remembered for redelivery dedupe (invariant A: every collection is bounded). */
const MAX_CHANNEL_STATUS_DEDUPE = 1024;
/**
 * HB-1051 addendum 4 (fix1484): distinct statuses with
 * an emit in flight, and deliveries parked waiting on
 * one key's emit. The marker map and the waiter loop
 * carried no cap — while a host emit hung, every
 * distinct status added a marker and every redelivery
 * parked another waiter promise, both growing with
 * wire traffic and no timeout to free them (invariant
 * A: every collection carries a bound and a written
 * eviction policy). Past either cap the excess
 * delivery returns unacked and unemitted: the server
 * redelivers it once a slot frees, so at-least-once
 * delivery survives the bound instead of the excess
 * being acked into oblivion.
 */
const MAX_CHANNEL_STATUS_EMITS_IN_FLIGHT = 256;
const MAX_CHANNEL_STATUS_WAITERS_PER_KEY = 32;
/**
 * Receive-side wiring for channel statuses (D-1704-C): subscribes to
 * top-level <status> stanzas on the session port, decodes channel
 * statuses through parseChannelStatusNode and emits them as
 * 'newsletter.channel-status', and acks every <status> stanza — a
 * decoded channel status after its emit, anything else on the ack
 * path (HB-1051). A bounded dedupe on (channelJid, id) keeps a
 * redelivered status to one event; the redelivery is still acked.
 * Owns exactly one port subscription; dispose() releases it and
 * clears the dedupe window. Peer data never breaks the receive
 * loop: a malformed stanza degrades to the ack path, and a failed
 * ack send is a missed redelivery guard, never a crash.
 */
class ChannelStatusReceiver {
    port;
    bus;
    name = 'newsletter-status';
    unsubscribe;
    seenStatuses = new Map();
    /**
     * fix1327 (HB-1051 addendum 3): emits in flight per
     * dedupe key. The handler runs concurrently per node,
     * and the dedupe mark lands only after a successful
     * emit (addendum 2) — two concurrent deliveries of
     * one status both passed the seen check before
     * either marked it and emitted twice. A concurrent
     * delivery now waits for the in-flight emit, then
     * re-reads the mark: marked, it acks without
     * emitting; unmarked (the emit failed), it takes
     * over the emit itself.
     */
    statusEmitsInFlight = new Map();
    /** HB-1051 addendum 4 (fix1484): deliveries parked on each key's in-flight emit, capped per key. */
    statusEmitWaiters = new Map();
    // HB-899 addendum 7: registration is its own flag — the
    // port's return value used to double as the idempotence
    // guard, so a port answering undefined (or a truthy
    // non-function) re-registered on every start() and
    // dispose() could not release what it held.
    subscribed = false;
    /**
     * HB-899 addendum 13: the subscription generation. A
     * handler whose release failed (dead handle, async
     * adoption still pending) stays registered at the port;
     * the generation moves on dispose/restart so the
     * orphaned handler stays inert instead of acking a
     * second time beside its replacement.
     */
    subscriptionGeneration = 0;
    /**
     * HB-1004 addendum 258 + HB-975 addendum 66: the port and
     * bus slots, snapshotted and bound at construction.
     * start() read `this.port.onNode` live, so a slot revoked
     * after construction threw raw at subscribe time; bus.emit
     * and port.sendNode were never judged at all, so a dead
     * emit/ack path silently lost valid statuses.
     */
    portOnNode;
    portSendNode;
    busEmit;
    constructor(port, bus) {
        this.port = port;
        this.bus = bus;
        // HB-821: refuse a missing port at construction with a
        // structured error instead of letting start() throw a raw
        // TypeError (mirrors the guarded makeNewsletterStatusSender
        // in this same module).
        // fix2472 (HB-975 addendum 123): lawful port/bus
        // material carrying definitive failure fields takes
        // the invalid-port verdict an error-only port takes,
        // at construction on all three surfaces in this file.
        const onNodeSlot = readPortMethod(port, 'onNode');
        if (hasDefinitiveRefusal(port) || hasDefinitiveRefusal(onNodeSlot) || !isLiveFunction(onNodeSlot)) {
            fail('invalid-port', 'ChannelStatusReceiver requires a session port with onNode');
        }
        const sendNodeSlot = readPortMethod(port, 'sendNode');
        if (hasDefinitiveRefusal(sendNodeSlot) || !isLiveFunction(sendNodeSlot)) {
            fail('invalid-port', 'ChannelStatusReceiver requires a session port with sendNode');
        }
        const bindSlot = (slot) => {
            try {
                return slot.bind(port);
            }
            catch {
                return fail('invalid-port', 'ChannelStatusReceiver port slots could not be bound');
            }
        };
        this.portOnNode = bindSlot(onNodeSlot);
        this.portSendNode = bindSlot(sendNodeSlot);
        if (bus !== undefined) {
            const emitSlot = readPortMethod(bus, 'emit');
            if (hasDefinitiveRefusal(bus) || hasDefinitiveRefusal(emitSlot) || !isLiveFunction(emitSlot)) {
                fail('invalid-port', 'ChannelStatusReceiver bus must be an event bus with an emit() method');
            }
            try {
                this.busEmit = emitSlot.bind(bus);
            }
            catch {
                fail('invalid-port', 'ChannelStatusReceiver bus.emit could not be bound');
            }
        }
    }
    start() {
        if (this.subscribed) {
            return;
        }
        const generation = this.subscriptionGeneration + 1;
        this.subscriptionGeneration = generation;
        let unsubscribe;
        try {
            unsubscribe = this.portOnNode('status', (node) => {
                if (!this.subscribed || generation !== this.subscriptionGeneration) {
                    return;
                }
                void this.handleStatusNode(node, generation).catch(() => {
                    // Peer data must never break the receive loop.
                });
            });
        }
        catch (error) {
            this.subscriptionGeneration += 1;
            if (isKernelErrorValue(error)) {
                throw error;
            }
            fail('invalid-port', 'the channel status subscription could not be started');
        }
        // HB-899 addendum 13: a revoked callable handle takes
        // the refusal a non-function handle takes at sibling
        // services — the registration it stranded stays inert
        // under the moved generation. A thenable handle is
        // adopted: the subscription is live under the flag
        // while adoption runs, and a handle resolving after
        // dispose is released on arrival instead of leaking.
        if (typeof unsubscribe === 'function') {
            // fix2472: a definitive unsubscribe handle states
            // its own failure — the dead-handle refusal, with
            // the stranded handler inert under the moved
            // generation.
            if (hasDefinitiveRefusal(unsubscribe) || !isLiveFunction(unsubscribe)) {
                this.subscriptionGeneration += 1;
                fail('invalid-port', 'the channel status subscription returned a dead unsubscribe handle');
            }
            this.subscribed = true;
            this.unsubscribe = unsubscribe;
            return;
        }
        let thenable = false;
        try {
            thenable =
                unsubscribe !== null &&
                    (typeof unsubscribe === 'object' || typeof unsubscribe === 'function') &&
                    typeof unsubscribe.then === 'function';
        }
        catch {
            thenable = false;
        }
        this.subscribed = true;
        if (thenable) {
            void (0, thenable_js_1.adoptThenable)(unsubscribe).then((resolved) => {
                if (typeof resolved === 'function' && isLiveFunction(resolved)) {
                    if (this.subscribed && generation === this.subscriptionGeneration) {
                        this.unsubscribe = resolved;
                    }
                    else {
                        try {
                            (0, thenable_js_1.settleThenable)(resolved());
                        }
                        catch {
                            // The generation guard already silences it.
                        }
                    }
                }
            }, () => {
                // A failed adoption leaves the flag-held
                // subscription; dispose still silences it.
            });
        }
        // HB-899 addendum 7: anything else leaves the
        // subscription held by the flag alone (the handler
        // above checks it, so dispose still silences a
        // subscription the port gave no handle for).
    }
    dispose() {
        // HB-899 addendum 7: release the registration
        // BEFORE calling the handle — a throwing
        // unsubscribe used to leave the handle in place,
        // so every retry threw again and start() never
        // re-registered. The throw itself is structured,
        // never the port's raw error.
        // HB-899 addendum 13: the generation moves first, so
        // a handler whose release fails stays inert across
        // the restart instead of acking twice.
        this.subscriptionGeneration += 1;
        const unsubscribe = this.unsubscribe;
        this.unsubscribe = undefined;
        this.subscribed = false;
        this.seenStatuses.clear();
        // fix1327: the in-flight markers clear with the
        // dedupe window — a marker left standing made a
        // restarted receiver's first delivery wait on the
        // dead generation's emit and then ack without
        // emitting, so the restarted receiver never
        // emitted the status dispose was meant to free.
        this.statusEmitsInFlight.clear();
        this.statusEmitWaiters.clear();
        if (unsubscribe !== undefined) {
            try {
                // HB-676 addendum 110: the unsubscribe result
                // was discarded — an async release rejecting
                // escaped dispose() as an unhandled rejection.
                // Settle it like the sibling services do.
                (0, thenable_js_1.settleThenable)(unsubscribe());
            }
            catch {
                fail('unsubscribe-failed', 'the channel status subscription could not be released');
            }
        }
    }
    async handleStatusNode(node, generation) {
        let received;
        try {
            received = (0, exports.parseChannelStatusNode)(node);
        }
        catch {
            received = undefined;
        }
        let dedupeKey;
        if (received !== undefined) {
            // HB-1051: a decoded status used to emit and
            // return unacked, so the server redelivered it
            // and every redelivery emitted again. The status
            // is acked after its emit; a redelivery of an
            // already-emitted (channelJid, id) is acked
            // without a second emit.
            // HB-1051 addendum 2: the ack departed before an
            // async emit settled — a rejecting emit lost the
            // status permanently (acked, marked, never
            // delivered), and a sync emit throw escaped to
            // the receive-loop catch with no ack at all, so
            // the redelivery looped on the same throw. The
            // emit is awaited first: the dedupe mark lands
            // only after it succeeds, and an emit failure
            // (sync or async) withholds both mark and ack,
            // so the redelivery retries the emit.
            dedupeKey = JSON.stringify([received.channelJid, received.id]);
            // fix1327: one emit per dedupe key at a time —
            // the in-flight marker is installed
            // synchronously before the emit await, so a
            // concurrent delivery waits on it instead of
            // passing the seen check beside the first.
            while (!this.seenStatuses.has(dedupeKey)) {
                // A waiter whose subscription died while it
                // waited must not take over the emit.
                if (!this.subscribed || generation !== this.subscriptionGeneration) {
                    return;
                }
                const inFlight = this.statusEmitsInFlight.get(dedupeKey);
                if (inFlight !== undefined) {
                    // HB-1051 addendum 4 (fix1484): the
                    // waiter park is capped per key — past
                    // the cap this delivery returns unacked
                    // (the redelivery retries once the emit
                    // settles) instead of retaining another
                    // promise behind a hanging emit.
                    const waiters = this.statusEmitWaiters.get(dedupeKey) ?? 0;
                    if (waiters >= MAX_CHANNEL_STATUS_WAITERS_PER_KEY) {
                        return;
                    }
                    this.statusEmitWaiters.set(dedupeKey, waiters + 1);
                    try {
                        await inFlight;
                    }
                    finally {
                        const remaining = (this.statusEmitWaiters.get(dedupeKey) ?? 1) - 1;
                        if (remaining <= 0) {
                            this.statusEmitWaiters.delete(dedupeKey);
                        }
                        else {
                            this.statusEmitWaiters.set(dedupeKey, remaining);
                        }
                    }
                    continue;
                }
                // HB-1051 addendum 4 (fix1484): the marker
                // map is capped — a new distinct status past
                // the cap returns unacked for redelivery
                // instead of growing the in-flight set with
                // wire traffic.
                if (this.statusEmitsInFlight.size >= MAX_CHANNEL_STATUS_EMITS_IN_FLIGHT) {
                    return;
                }
                let release = () => undefined;
                const marker = new Promise((resolve) => {
                    release = resolve;
                });
                this.statusEmitsInFlight.set(dedupeKey, marker);
                try {
                    const ack = await (0, thenable_js_1.adoptThenable)(this.busEmit?.('newsletter.channel-status', { status: received }));
                    // HB-676 addendum 186 (fix1909): a false/null
                    // ack is the bus's definitive "not delivered"
                    // verdict — discarding it marked and acked a
                    // status nobody received, and the redelivery
                    // acked without re-emitting. It takes the
                    // throw path below (no mark, no ack); a void
                    // ack stays lawful.
                    // HB-676 addendum 232 (fix2035): every other
                    // primitive/array ack is the same refusal; a
                    // non-array object ack stays lawful.
                    // fix2141 (HB-676 addendum 260): a
                    // definitive-refusal record
                    // (acknowledged:false or a non-empty
                    // error) is refused too — no mark, no
                    // ack, the redelivery re-emits.
                    if (isRefusedAck(ack)) {
                        throw new Error('the channel-status emit was refused');
                    }
                }
                catch {
                    return;
                }
                finally {
                    if (this.statusEmitsInFlight.get(dedupeKey) === marker) {
                        this.statusEmitsInFlight.delete(dedupeKey);
                    }
                    release();
                }
                // fix1327: the mark lands only for the
                // generation that emitted — an emit settling
                // across a dispose must not resurrect the
                // dedupe mark dispose cleared, or the
                // restarted receiver acks the redelivery
                // without emitting it.
                if (!this.subscribed || generation !== this.subscriptionGeneration) {
                    return;
                }
                this.seenStatuses.set(dedupeKey, true);
                while (this.seenStatuses.size > MAX_CHANNEL_STATUS_DEDUPE) {
                    const oldest = this.seenStatuses.keys().next().value;
                    this.seenStatuses.delete(oldest);
                }
            }
        }
        // HB-1051 addendum 2: the subscription is re-checked
        // before the ack departs — a dispose during the emit
        // await must not ack for a dead subscription.
        if (!this.subscribed || generation !== this.subscriptionGeneration) {
            return;
        }
        const ack = (0, exports.buildChannelStatusAckNode)(node);
        if (ack !== undefined) {
            // HB-676 addendum 118: the ack send's async result
            // was discarded the same way — a rejected ack
            // orphaned and the dedupe mark kept the status
            // from ever re-acking. The ack is awaited; an ack
            // failure (sync or async) releases the mark so
            // the redelivery emits and acks again.
            try {
                const ackResult = await (0, thenable_js_1.adoptThenable)(this.portSendNode(ack));
                // HB-676 addendum 187 (fix1910): a false/null
                // ack is the port's definitive "ack not
                // written" verdict — discarding it kept the
                // dedupe mark as if the ack had landed. It
                // takes the throw path below, releasing the
                // mark so the redelivery emits and acks
                // again; a void ack stays lawful.
                // HB-676 addendum 233 (fix2036): every other
                // primitive/array ack is the same refusal; a
                // non-array object ack stays lawful.
                // fix2141 (HB-676 addendum 260): a
                // definitive-refusal record
                // (acknowledged:false or a non-empty error)
                // is refused too — the mark is released.
                if (isRefusedAck(ackResult)) {
                    throw new Error('the channel-status ack send was refused');
                }
            }
            catch {
                if (dedupeKey !== undefined) {
                    this.seenStatuses.delete(dedupeKey);
                }
                // A failed ack is a missed redelivery guard, never a crash.
            }
        }
    }
}
exports.ChannelStatusReceiver = ChannelStatusReceiver;
class ChannelStatusService {
    port;
    fetchMetadata;
    bus;
    name = 'channel-status';
    // HB-631 addendum 11: the send-only services carried no
    // dispose latch — a disposed service kept posting. The
    // latch refuses every public surface after dispose;
    // start() clears it (the chats shape).
    disposedFlag = false;
    // HB-631 addendum 20: the lifecycle epoch a post pins
    // at its head; dispose() moves it, so a post whose
    // metadata fetch settles across a dispose (or a
    // dispose -> start cycle) refuses instead of sending
    // from a lifecycle that no longer owns it.
    lifecycleEpoch = 0;
    /**
     * HB-729 addendum 42: the bus slot, snapshotted and
     * bound at construction (the ChannelStatusReceiver
     * shape). The bus parameter used to be accepted and
     * never used — a host wiring it believed posts were
     * observable while nothing ever emitted. A supplied
     * bus now receives the recorded 'newsletter.status'
     * event after every successful post; an unusable bus
     * refuses at construction instead of silently
     * observing nothing.
     */
    busEmit;
    /**
     * HB-1004 addendum 385 (fix1635): the sendNode slot,
     * snapshotted and bound at construction (the
     * ChannelStatusReceiver shape) — postStatus read
     * `this.port.sendNode` live per post, so a slot flipped
     * after construction sent through a function that was
     * never judged, and a flip to a revoked callable failed
     * every post while the judged function sat unused.
     */
    portSendNode;
    constructor(port, fetchMetadata, bus) {
        this.port = port;
        this.fetchMetadata = fetchMetadata;
        this.bus = bus;
        // HB-821 pattern (mirrors ChannelStatusReceiver in this same
        // module): refuse an unusable port or metadata fetch at
        // construction with a structured error instead of failing
        // later with a raw TypeError on first use.
        const sendNodeSlot = readPortMethod(port, 'sendNode');
        if (hasDefinitiveRefusal(port) || hasDefinitiveRefusal(sendNodeSlot) || !isLiveFunction(sendNodeSlot)) {
            fail('invalid-port', 'ChannelStatusService requires a session port with sendNode');
        }
        this.portSendNode = (() => {
            try {
                return sendNodeSlot.bind(port);
            }
            catch {
                return fail('invalid-port', 'ChannelStatusService port.sendNode could not be bound');
            }
        })();
        if (hasDefinitiveRefusal(fetchMetadata) || !isLiveFunction(fetchMetadata)) {
            fail('invalid-input', 'ChannelStatusService requires a fetchMetadata function');
        }
        if (bus !== undefined) {
            const emitSlot = readPortMethod(bus, 'emit');
            if (hasDefinitiveRefusal(bus) || hasDefinitiveRefusal(emitSlot) || !isLiveFunction(emitSlot)) {
                fail('invalid-port', 'ChannelStatusService bus must be an event bus with an emit() method');
            }
            try {
                this.busEmit = emitSlot.bind(bus);
            }
            catch {
                fail('invalid-port', 'ChannelStatusService bus.emit could not be bound');
            }
        }
    }
    // Send-only surface: no port subscription is owned, so
    // start/dispose only move the HB-631 addendum 11 latch.
    start() {
        this.disposedFlag = false;
    }
    dispose() {
        this.disposedFlag = true;
        this.lifecycleEpoch += 1;
    }
    assertLive() {
        if (this.disposedFlag) {
            throw new errors_js_1.KernelError('service/disposed', 'the channel status service has been disposed', {});
        }
    }
    assertEpoch(epochAtSend) {
        if (this.disposedFlag || this.lifecycleEpoch !== epochAtSend) {
            throw new errors_js_1.KernelError('service/disposed', 'the channel status service has been disposed', {});
        }
    }
    epochCurrent(epochAtSend) {
        return !this.disposedFlag && this.lifecycleEpoch === epochAtSend;
    }
    /** Post one status to a channel the caller owns or administers. */
    async postStatus(input) {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        const record = reqRecord(input, 'channel status post input');
        rejectUnknownChannelStatusKeys(record, CHANNEL_STATUS_POST_KEYS, 'channel status post input');
        const jid = reqNewsletterJid(hostRead(() => record['jid'], 'invalid-input'));
        // HB-1004 addendum 114: pin content and type once — each
        // was presence-checked and then re-read, so a changing
        // getter shipped a type/content pair that was never the
        // one validated.
        const contentRaw = hostRead(() => record['content'], 'invalid-input');
        if (contentRaw === undefined) {
            fail('invalid-input', 'a channel status needs content');
        }
        const content = contentRaw;
        const kind = (0, message_proto_js_1.contentKindOf)(content);
        // D-1704-C addendum 2: a media publish carries its
        // media facets through to the builder; the recorded
        // type for it is 'media', so a media post needs no
        // explicit type the way other non-text kinds do.
        const mediaIdRaw = hostRead(() => record['mediaId'], 'invalid-input');
        const mediaTypeRaw = hostRead(() => record['mediaType'], 'invalid-input');
        const attributionRaw = hostRead(() => record['attribution'], 'invalid-input');
        let type;
        const typeRaw = hostRead(() => record['type'], 'invalid-input');
        if (typeRaw !== undefined) {
            type = reqString(typeRaw, 'channel status type');
        }
        else if (mediaIdRaw !== undefined) {
            type = 'media';
        }
        else if (kind === 'text') {
            type = 'text';
        }
        else {
            return fail('type-required', `channel status content of kind "${kind}" needs an explicit type`, { kind });
        }
        // HB-973 addendum 3: channel status posting encodes
        // content without passing through send(), so the keyless
        // non-plaintext media gate must run here too — otherwise
        // undecryptable media posts as a false success.
        (0, messages_js_1.assertSendableMedia)(content);
        // HB-1004 addendum 227: the metadata handoff sits
        // outside the sendNode wrap below — a fetch that
        // throws (or answers through a revoked callable)
        // takes this surface's structured verdict instead of
        // escaping raw.
        let metadata;
        try {
            const answer = this.fetchMetadata(jid);
            // fix2621: judge the answer carrier before
            // adopting it — a definitive Promise
            // answers here as the error-only metadata
            // the mismatch verdict below already
            // refuses, before the role gate.
            if (isDefinitiveThenableAnswer(answer)) {
                swallowAnswerSettlement(answer);
                metadata = { error: 'the port answered a definitive refusal' };
            }
            else {
                metadata = await (0, thenable_js_1.adoptThenable)(answer);
            }
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            return fail('metadata-failed', 'the channel metadata fetch failed', {
                jid,
                reason: safeErrorMessage(error)
            });
        }
        // fix2471 (HB-676 addendum 274): metadata carrying
        // definitive failure fields beside a matching id and
        // an OWNER role is a failed metadata read — it takes
        // the metadata-mismatch verdict error-only metadata
        // takes, before the role gate, and nothing sends.
        if (hasDefinitiveRefusal(metadata)) {
            fail('metadata-mismatch', 'channel metadata carried a definitive refusal', { jid });
        }
        // HB-1007 addendum 7: the role below authorises posting
        // to THIS channel, so the metadata must be this
        // channel's — another channel's OWNER metadata (or a
        // ghost id) walked through the fail-closed gate and
        // posted to a channel the caller may not administer.
        // The id is read exactly once, like the role.
        const metadataId = hostRead(() => (metadata && typeof metadata === 'object' ? metadata.id : undefined), 'metadata-mismatch');
        if (metadataId !== jid) {
            fail('metadata-mismatch', 'channel metadata does not belong to the target channel', {
                jid,
                metadataId: typeof metadataId === 'string' ? metadataId : null
            });
        }
        // HB-1004 add. 25: read viewerRole exactly once — the typeof
        // check and the assignment used to read it separately, so a
        // getter returning 'GUEST' at the check and 'OWNER' at the
        // assignment walked straight through the fail-closed admin
        // gate below.
        const viewerRole = hostRead(() => (metadata && typeof metadata === 'object' ? metadata.viewerRole : undefined), 'not-admin');
        const role = typeof viewerRole === 'string' ? viewerRole : undefined;
        if (role !== 'OWNER' && role !== 'ADMIN') {
            fail('not-admin', 'only the channel owner or an admin may post a channel status', { role: role ?? null });
        }
        // HB-631 addendum 20: the metadata fetch above is
        // the await a dispose can land inside — re-assert
        // the pinned epoch before building or sending, so
        // a disposed service never posts.
        this.assertEpoch(epochAtSend);
        const id = (0, messages_js_1.generateMessageId)();
        const node = (0, exports.buildChannelStatusPublishNode)({
            jid,
            id,
            content,
            type,
            ...(mediaIdRaw !== undefined ? { mediaId: mediaIdRaw } : {}),
            ...(mediaTypeRaw !== undefined ? { mediaType: mediaTypeRaw } : {}),
            ...(attributionRaw !== undefined ? { attribution: attributionRaw } : {})
        });
        // HB-676 addendum 93: sendNode is typed void, so an
        // async host implementation is type-legal — discarding
        // its result orphaned the rejection and resolved the
        // post as sent while the handoff had failed. The
        // handoff is adopted and awaited like the factory
        // sends (addendum 83), and a non-structured failure
        // takes this surface's own send-failed verdict.
        try {
            const answer = this.portSendNode(node);
            // fix2622: judge the answer carrier before
            // adopting it — a definitive Promise
            // answers here as the error-only ack the
            // refused-ack verdict below already
            // refuses, before any emit.
            let ack;
            if (isDefinitiveThenableAnswer(answer)) {
                swallowAnswerSettlement(answer);
                ack = { error: 'the port answered a definitive refusal' };
            }
            else {
                ack = await (0, thenable_js_1.adoptThenable)(answer);
            }
            // HB-676 addendum 177 (fix1884): a false/null ack is
            // the port's definitive "not sent" verdict — the
            // post used to resolve and emit as published. It
            // takes the throw path below, before any emit; a
            // void ack stays lawful.
            // HB-676 addendum 222 (fix2017): every other
            // primitive/array ack is the same refusal; a
            // non-array object ack stays lawful.
            // fix2139 (HB-676 addendum 258): a
            // definitive-refusal record
            // (acknowledged:false or a non-empty error)
            // is refused too, before any emit.
            if (isRefusedAck(ack)) {
                return fail('send-failed', 'the channel status handoff to the session port was refused', { jid });
            }
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            return fail('send-failed', `the channel status handoff to the session port failed: ${safeErrorMessage(error)}`, {
                jid,
                reason: safeErrorMessage(error)
            });
        }
        // HB-729 addendum 42: the post is on the wire —
        // report it on the bus the host wired, with the
        // recorded 'newsletter.status' event. The emit is
        // advisory observability after a successful send:
        // a throwing or rejecting bus loses the report,
        // never the post's verdict, and its rejection is
        // adopted so it cannot orphan.
        // HB-631 addendum 33 (fix1638): the emit rechecks
        // the pinned epoch — a dispose (or dispose -> start)
        // landing inside sendNode kept the caller's result
        // but still published 'posted' from a dead
        // lifecycle into the new one.
        if (this.busEmit !== undefined && this.epochCurrent(epochAtSend)) {
            try {
                void (0, thenable_js_1.adoptThenable)(this.busEmit('newsletter.status', { jid, status: 'posted' })).then(undefined, () => { });
            }
            catch {
                // The post stands; the report is best-effort.
            }
        }
        return { id, jid, type };
    }
    /** Post a plain-text status to a channel the caller owns or administers. */
    async postTextStatus(jid, text) {
        this.assertLive();
        // HB-1018 addendum 16: whitespace-only text posted as a
        // false success; it is empty, like '' already was.
        if (typeof text !== 'string' || text.trim().length === 0 || (0, safe_render_js_1.hasLoneSurrogate)(text)) {
            fail('invalid-input', 'a text channel status needs a non-empty text', { what: 'text' });
        }
        return this.postStatus({ jid, content: { text } });
    }
    /**
     * D-1704-C addendum 2: read one channel's status list
     * through the recorded list iq. The service is send-only
     * by construction, so a port without a query slot is a
     * structured invalid-port refusal here, never a raw
     * TypeError on first use.
     */
    async fetchStatuses(jid, count) {
        this.assertLive();
        const node = (0, exports.buildChannelStatusListNode)(jid, count);
        const querySlot = readPortMethod(this.port, 'query');
        // fix2472: the query slot is judged where it is
        // first used — definitive material takes the same
        // invalid-port verdict a missing slot takes.
        if (hasDefinitiveRefusal(querySlot) || !isLiveFunction(querySlot)) {
            return fail('invalid-port', 'ChannelStatusService.fetchStatuses requires a session port with query');
        }
        let result;
        try {
            const query = querySlot.bind(this.port);
            const answer = query(node);
            // fix2623: judge the answer carrier before
            // adopting it — a definitive Promise is a
            // failed query, so it answers here as the
            // server error node assertIqOk below
            // already refuses with iq/error.
            if (isDefinitiveThenableAnswer(answer)) {
                swallowAnswerSettlement(answer);
                result = { tag: 'iq', attrs: { type: 'error' }, content: [{ tag: 'error', attrs: {} }] };
            }
            else {
                result = await (0, thenable_js_1.adoptThenable)(answer);
            }
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            return fail('send-failed', `the channel status list query failed: ${safeErrorMessage(error)}`, {
                reason: safeErrorMessage(error)
            });
        }
        (0, iq_js_1.assertIqOk)(result, 'newsletter-status:list');
        return (0, exports.parseChannelStatusList)(result);
    }
}
exports.ChannelStatusService = ChannelStatusService;
/**
 * Parse a status ack node: the id / server_id attributes are read
 * back, and an error carried by the node (an <error> child or an
 * error type, per the shared stanza-error guard) becomes a structured
 * 'newsletter-status/ack-error' carrying the stanza's own code and
 * text. A node with neither identity nor error is not an ack.
 */
const parseNewsletterStatusAck = (node) => {
    // fix2470 (HB-982 addendum 268): a definitive layer —
    // node, attrs, content array, echo child, or echo
    // attrs — takes the invalid-ack verdict an error-only
    // ack takes, never a sent confirmation.
    if (hasDefinitiveRefusal(node) || !isRecord(node) || typeof hostRead(() => node.tag, 'invalid-ack') !== 'string') {
        fail('invalid-ack', 'a newsletter status ack must be a stanza node');
    }
    const ackNode = node;
    const attrsRaw = hostRead(() => ackNode.attrs, 'invalid-ack');
    if (hasDefinitiveRefusal(attrsRaw) || hasDefinitiveRefusal(hostRead(() => ackNode.content, 'invalid-ack'))) {
        fail('invalid-ack', 'a newsletter status ack carried a definitive refusal');
    }
    const attrs = isRecord(attrsRaw) ? attrsRaw : {};
    // HB-1018 addendum 9: a whitespace-bearing ack id/server_id
    // names no message — the length-only read surfaced ' ' as the
    // ack identity. It counts as absent, like the empty string,
    // so an ack carrying nothing else is still refused below.
    // fix2054 (HB-982 addendum 232): the ack attrs take the
    // clean-identifier binding (cap 256) the inbound parser
    // and ack builder enforce — an overlong id/server_id/echo/
    // code surfaced whole and echoed whole in the ack-error
    // context. Overlong counts as absent, like blank.
    const nonBlankAttr = (value) => ((0, iq_js_1.isCleanIdentifier)(value) ? value : undefined);
    const id = nonBlankAttr(hostRead(() => attrs['id'], 'invalid-ack'));
    const serverId = nonBlankAttr(hostRead(() => attrs['server_id'], 'invalid-ack'));
    // D-1704-C addendum 2: the recorded ack layout also
    // echoes a <status server_id> child and may carry an
    // <application_error> facet beside the stanza error —
    // both were discarded, so a rejection named neither
    // the status it rejected nor its application cause.
    // The echo surfaces on the ack (and in the rejection
    // context); an application_error is a rejection like
    // the stanza error, surfaced in the same context.
    const echoNode = (0, iq_js_1.childOf)(ackNode, 'status');
    if (echoNode !== undefined) {
        let echoAttrs;
        try {
            echoAttrs = echoNode.attrs;
        }
        catch {
            echoAttrs = undefined;
        }
        if (hasDefinitiveRefusal(echoNode) || hasDefinitiveRefusal(echoAttrs)) {
            fail('invalid-ack', 'a newsletter status ack echo carried a definitive refusal');
        }
    }
    const echoedServerId = echoNode !== undefined ? nonBlankAttr((0, iq_js_1.attrOf)(echoNode, 'server_id')) : undefined;
    const applicationErrorNode = (0, iq_js_1.childOf)(ackNode, 'application_error');
    const applicationCode = applicationErrorNode !== undefined ? nonBlankAttr((0, iq_js_1.attrOf)(applicationErrorNode, 'code')) : undefined;
    const applicationTextRaw = applicationErrorNode !== undefined ? ((0, iq_js_1.attrOf)(applicationErrorNode, 'text') ?? (0, iq_js_1.textOf)(applicationErrorNode)) : undefined;
    const applicationText = typeof applicationTextRaw === 'string' && applicationTextRaw.length > 0 ? (0, safe_render_js_1.sliceWellFormed)(applicationTextRaw, 256) : undefined;
    const info = (0, iq_js_1.stanzaErrorOf)(ackNode);
    if (info !== undefined || applicationErrorNode !== undefined) {
        const text = info?.text ?? applicationText;
        fail('ack-error', `the newsletter status was rejected${text ? `: ${text}` : ''}`, {
            ...(info?.code !== undefined ? { stanzaCode: info.code } : {}),
            ...(info?.text !== undefined ? { stanzaText: info.text } : {}),
            ...(applicationCode !== undefined ? { applicationCode } : {}),
            ...(applicationText !== undefined ? { applicationText } : {}),
            ...(serverId !== undefined ? { serverId } : {}),
            ...(echoedServerId !== undefined ? { echoedServerId } : {})
        });
    }
    if (id === undefined && serverId === undefined && echoedServerId === undefined) {
        fail('invalid-ack', 'a newsletter status ack carries neither an id nor a server_id');
    }
    return {
        ...(id !== undefined ? { id } : {}),
        ...(serverId !== undefined ? { serverId } : {}),
        ...(echoedServerId !== undefined ? { echoedServerId } : {})
    };
};
exports.parseNewsletterStatusAck = parseNewsletterStatusAck;
/**
 * Create a newsletter status sender bound to one session port. The
 * sender holds no state of its own beyond the port; create one per
 * session. Status and revoke sends hand their node to sendNode and
 * await the handoff (their wire ack shape is unrecorded, so no
 * reply is parsed); the reaction send follows the recorded pattern
 * end to end — port.query, the shared reply validation, then the
 * ack parser.
 */
/**
 * HB-973 addendum 3: the factory sends below encode content
 * without passing through send(), so they run the same keyless
 * non-plaintext media gate before building or sending anything.
 * A missing content value stays the builder's own verdict.
 */
const assertStatusContentSendable = (input) => {
    const content = isRecord(input) ? hostRead(() => input['content'], 'invalid-input') : undefined;
    if (content !== undefined) {
        (0, messages_js_1.assertSendableMedia)(content);
    }
};
const makeNewsletterStatusSender = (port) => {
    const sendNodeSlot = readPortMethod(port, 'sendNode');
    const querySlot = readPortMethod(port, 'query');
    if (hasDefinitiveRefusal(port) ||
        hasDefinitiveRefusal(sendNodeSlot) ||
        hasDefinitiveRefusal(querySlot) ||
        !isLiveFunction(sendNodeSlot) ||
        !isLiveFunction(querySlot)) {
        fail('invalid-port', 'makeNewsletterStatusSender requires a session port with sendNode and query');
    }
    // HB-676 addendum 104: every factory handoff takes the
    // postStatus wrap — a port failure keeps its structured
    // code when it has one and otherwise becomes this
    // surface's send-failed verdict, never the port's raw
    // throw. The KernelError check is guarded (HB-1004
    // addendum 226) so a revoked thrown value cannot explode
    // inside the catch.
    const handoff = async (run, judgeAck = false) => {
        try {
            const result = await (0, thenable_js_1.adoptThenable)(run());
            // HB-676 addendum 178 (fix1885): on the sendNode
            // surfaces a false/null ack is the port's definitive
            // "not sent" verdict — it used to resolve the node
            // as sent. It takes the throw path below; a void ack
            // stays lawful. The reactToStatus query answer is
            // not judged here: its ack parser owns that verdict.
            // HB-676 addendum 223 (fix2018): every other
            // primitive/array ack is the same refusal; a
            // non-array object ack stays lawful.
            if (judgeAck && result !== undefined && !isRecord(result)) {
                return fail('send-failed', 'the newsletter status handoff to the session port was refused');
            }
            return result;
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            return fail('send-failed', `the newsletter status handoff to the session port failed: ${safeErrorMessage(error)}`, {
                reason: safeErrorMessage(error)
            });
        }
    };
    // HB-676 addendum 83: sendNode is typed void, so an async host
    // implementation is type-legal — discarding its result orphaned
    // the rejection and returned the node as if sent. Every handoff
    // is adopted and awaited, exactly as reactToStatus already
    // adopts its query: the node resolves only once the port is
    // known to have taken it, and a failed handoff reaches the
    // caller instead of the unhandled-rejection void.
    return {
        async sendStatus(input) {
            assertStatusContentSendable(input);
            const node = (0, exports.buildNewsletterStatusNode)(input);
            await handoff(() => port.sendNode(node), true);
            return node;
        },
        async reactToStatus(input) {
            const node = (0, exports.buildNewsletterStatusReactionNode)(input);
            const result = await handoff(() => port.query(node));
            (0, iq_js_1.assertIqOk)(result, 'newsletter-status:reaction');
            return (0, exports.parseNewsletterStatusAck)(result);
        },
        async revokeStatus(input) {
            const node = (0, exports.buildNewsletterStatusRevokeNode)(input);
            await handoff(() => port.sendNode(node), true);
            return node;
        },
        async publishChannelStatus(input) {
            assertStatusContentSendable(input);
            const node = (0, exports.buildChannelStatusPublishNode)(input);
            await handoff(() => port.sendNode(node), true);
            return node;
        }
    };
};
exports.makeNewsletterStatusSender = makeNewsletterStatusSender;
/**
 * Wire the channel-status send and receive surfaces in one
 * call (batch 3.0.28 feature allocation): the status
 * service's metadata gate is fed by a NewsletterService
 * over the same session port, and the receiver subscribes
 * to inbound channel-status stanzas. start()/dispose()
 * drive both halves; the two halves stay reachable for
 * hosts that want only one direction.
 */
const makeChannelStatus = (port, options = {}) => {
    const newsletters = new newsletter_js_1.NewsletterService(port);
    const service = new ChannelStatusService(port, (jid) => newsletters.getNewsletterMetadata(jid), options.bus);
    const receiver = new ChannelStatusReceiver(port, options.receiverBus);
    return {
        name: 'channel-status',
        service,
        receiver,
        start: () => {
            newsletters.start();
            service.start();
            receiver.start();
        },
        dispose: () => {
            receiver.dispose();
            service.dispose();
            newsletters.dispose();
        }
    };
};
exports.makeChannelStatus = makeChannelStatus;
//# sourceMappingURL=newsletter-status.js.map