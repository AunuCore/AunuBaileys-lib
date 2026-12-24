"use strict";
// Message content protobuf: a hand-built encoder/decoder for the content
// shapes in spec/content-catalog.md, layered on the kernel ProtoWriter /
// readProtoFields pair. Field numbers and sub-message layouts are the
// maintained message-schema facts recorded in the catalog; the encoder
// structure, validation and public shape names are this layer's own.
//
// Every malformed caller input is rejected at this boundary with a
// structured KernelError whose code starts with 'content/'. Nothing is
// silently coerced, truncated or stubbed.
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseMessageProto = exports.wrapDeviceSentMessageBytes = exports.buildSenderKeyDistributionProto = exports.buildMessageProto = exports.unwrapMessageRecord = exports.MESSAGE_ENVELOPE_KEYS = exports.parseUnCountedAssociatedMessageBytesList = exports.buildUnCountedAssociatedMessageBytesList = exports.parseUnCountedAssociatedMessageList = exports.buildUnCountedAssociatedMessageList = exports.uncountedEntryFromContent = exports.MAX_UNCOUNTED_ASSOCIATED_ENTRIES = exports.buildLivePhotoPairing = exports.parseMessageAssociationRecord = exports.validateMessageAssociation = exports.PAIRED_MEDIA_MOTION_PHOTO_CHILD = exports.PAIRED_MEDIA_MOTION_PHOTO_PARENT = exports.PAIRED_MEDIA_ASSOCIATION_TYPE = exports.MESSAGE_ASSOCIATION_TYPES = exports.richInlineImageSubmessage = exports.richLatexSubmessage = exports.richTableSubmessage = exports.richCodeSubmessage = exports.RICH_SUBMESSAGE_TYPE = exports.isGroupStatusAddonKind = exports.GROUP_STATUS_CONTEXT_FIELD = exports.GROUP_STATUS_WRAPPER_FIELD = exports.contentKindOf = exports.BOT_CAPABILITY_TYPES = exports.MAX_MESSAGE_PROTO_BYTES = exports.isDigitUserAddress = void 0;
const node_crypto_1 = require("node:crypto");
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const interop_js_1 = require("./interop.js");
const media_inspect_js_1 = require("./media-inspect.js");
const sticker_exif_js_1 = require("./sticker-exif.js");
const media_js_1 = require("./media.js");
const proto_js_1 = require("../kernel/session/proto.js");
// ---- errors and input guards ----------------------------------------------
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`content/${code}`, message, context);
};
/**
 * Address bindings for encoded key material (HB-953 addendum 1):
 * a mention, a quoted sender and a message-key participant name a
 * user, so only a digit user address encodes; a quoted/key chat
 * names a chat, so only a known chat domain with a digit user
 * part encodes (the named broadcast `status` included). A ghost
 * domain encoded verbatim made the built proto address chats and
 * authors that do not exist.
 */
const USER_SERVERS = new Set(['s.whatsapp.net', 'hosted', 'lid', 'hosted.lid']);
/**
 * The encoder's user-address binding, exported so the sticker
 * surfaces judge mentions by exactly the predicate the encoder
 * applies (HB-974 addendum 27) instead of a looser copy that
 * only lands its verdict after an upload.
 */
// HB-953 addendum 7: the key encoder's digit bindings
// carried no segment cap and no chat length cap — a
// 40-digit chat encoded into a message key no real message
// can match, while the keep-binding and every send gate
// refuse the same target. The bindings take the capped
// segment discipline (at most 32 significant digits,
// leading zeros stripped first) and the 256 address-length
// cap the send path enforces.
const MAX_DIGIT_ADDRESS_LENGTH = 256;
const isCappedDigitSegment = (segment) => /^\d+$/.test(segment) && /^(?:0|[1-9][0-9]{0,31})$/.test(segment.replace(/^0+(?=\d)/, ''));
/**
 * HB-858 addendum 24 (fix1292): user "0" is no account —
 * the send/receive bindings took the non-zero segment
 * (HB-688 addendum 4) while this copy stayed capped, so
 * a ghost address encoded into message keys and
 * content bindings no real message can carry.
 */
const isNonZeroDigitSegment = (segment) => isCappedDigitSegment(segment) && segment.replace(/^0+(?=\d)/, '') !== '0';
const isDigitUserAddress = (value) => {
    if (value.length > MAX_DIGIT_ADDRESS_LENGTH) {
        return false;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    // fix1292: the keyable-device arm joins the segment
    // verdict (the send path's addendum 19 verdict) — a
    // suffix past the keyable range names no device.
    return parsed !== undefined && USER_SERVERS.has(parsed.server) && isNonZeroDigitSegment(parsed.user) && (parsed.device === undefined || parsed.device <= 255);
};
exports.isDigitUserAddress = isDigitUserAddress;
const isInteropChatAddress = (value) => {
    if (value.length > MAX_DIGIT_ADDRESS_LENGTH) {
        return false;
    }
    const parsed = (0, interop_js_1.parseInteropJid)(value);
    return parsed !== undefined && isNonZeroDigitSegment(parsed.user);
};
/** An author address: a digit user, or the recorded interop form an interop author carries. */
const isDigitAuthorAddress = (value) => (0, exports.isDigitUserAddress)(value) || isInteropChatAddress(value);
/** A digit group address (HB-982 addendum 141): fields naming a group — an invite's group, a distribution's group — bind to the group domain, not to any chat domain. */
const isDigitGroupAddress = (value) => {
    if (value.length > MAX_DIGIT_ADDRESS_LENGTH) {
        return false;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined || parsed.server !== 'g.us') {
        return false;
    }
    const segments = parsed.user.split('-');
    return segments.length <= 2 && segments.every(isNonZeroDigitSegment) && (parsed.device === undefined || parsed.device === 0);
};
const isDigitChatAddress = (value) => {
    if (value.length > MAX_DIGIT_ADDRESS_LENGTH) {
        return false;
    }
    if (isInteropChatAddress(value)) {
        return true;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        return false;
    }
    switch (parsed.server) {
        case 's.whatsapp.net':
        case 'hosted':
        case 'lid':
        case 'hosted.lid':
            return isNonZeroDigitSegment(parsed.user) && (parsed.device === undefined || parsed.device <= 255);
        case 'newsletter':
            // fix1292: a channel address carries no
            // device suffix (the send path's addendum
            // 22 verdict).
            return isNonZeroDigitSegment(parsed.user) && (parsed.device === undefined || parsed.device === 0);
        case 'g.us': {
            const segments = parsed.user.split('-');
            return segments.length <= 2 && segments.every(isNonZeroDigitSegment) && (parsed.device === undefined || parsed.device === 0);
        }
        case 'broadcast':
            return parsed.user === 'status' || isNonZeroDigitSegment(parsed.user);
        default:
            return false;
    }
};
/**
 * Safety cap on content nesting (forward chains, quoted stubs, view-once
 * wrappers, nested carousels, limit-sharing wraps). Mirrors the codec's
 * MAX_NODE_DEPTH: without it a cyclic or deeply nested host object (or a
 * hostile wire payload) recurses until the stack overflows into a raw
 * RangeError instead of a structured error. Legitimate nesting is a
 * handful of levels; 32 leaves generous headroom while staying far
 * below any stack limit.
 */
const MAX_CONTENT_DEPTH = 32;
/** Cap on text sub-messages inside one rich response shape: the collection is caller-built, so it gets an explicit bound like every other collection in the tree. */
const MAX_RICH_SUBMESSAGES = 64;
/** Cap on poll options in the shared encoder (HB-583): the option list is caller-built, so it gets the same explicit bound as the other caller-built collections in this tree (MAX_RICH_* = 64). Without it a 5,000-option poll encoded into a ~389 KB proto with no gate at all (invariant A). */
const MAX_POLL_OPTIONS = 64;
/** Parse-side caps on inbound repeated collections (HB-982 addendum 2): poll options, rich sub-messages and poll-result votes mirror the encoder's semantic 64 bound and are refused past it; mentions are addresses, so they take the 256 group-member bound and the surplus is dropped (a 1024 cap would be unreachable: the field-count bound refuses past it first). */
const MAX_MENTIONS = 256;
const MAX_POLL_RESULT_VOTES = MAX_POLL_OPTIONS;
// HB-982 addenda 3/4: semantic caps on the remaining repeated
// collections, shared by encode and parse so the two sides
// cannot diverge. 256 mirrors the group-member / native-flow
// button bound, 64 the rich/poll bound; nested collections
// also carry a total cap so the per-level bound cannot be
// multiplied away (300 sections x 300 rows).
const MAX_BUTTONS = 256;
const MAX_LIST_SECTIONS = 256;
const MAX_LIST_ROWS_PER_SECTION = 256;
const MAX_LIST_ROWS_TOTAL = 1024;
const MAX_CONTACTS = 256;
const MAX_INTERACTIVE_BUTTONS = 256;
const MAX_CAROUSEL_CARDS = 256;
const MAX_STICKER_PACK_STICKERS = 256;
const MAX_STICKER_EMOJIS = 64;
const MAX_STICKER_EMOJIS_TOTAL = 1024;
const MAX_ALBUM_ITEMS = 64;
const MAX_MUSIC_LYRIC_LINES = 512;
const MAX_MUSIC_WORD_OFFSETS = 256;
const checkCollectionCap = (count, cap, code, what) => {
    if (count > cap) {
        fail(code, `${what} carries at most ${cap} entries`, { what, count });
    }
};
const checkDepth = (depth) => {
    if (depth > MAX_CONTENT_DEPTH) {
        fail('depth-exceeded', `content nesting exceeds the ${MAX_CONTENT_DEPTH}-level safety cap`);
    }
};
// HB-1004 addendum 175: Array.isArray throws on a revoked
// proxy, so the record shape itself is judged under a guard
// — an unreadable value is simply not a record, and the
// caller answers its structured verdict instead of leaking
// the raw TypeError.
const isRecord = (value) => {
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 225: the same guard for the array probes —
// an unreadable host value is not an array, and the site's
// structured refusal decides instead of a raw TypeError.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
/**
 * fix2429 (HB-795 addendum 161): whether lawful message
 * material carries the definitive failure fields —
 * acknowledged false, or a non-empty error/errors — beside
 * the material itself. Such material is a read its port
 * marked failed, so the parse site gives it the
 * empty-message verdict malformed bytes already take
 * there and the record unwrap answers the empty record a
 * non-record already earns. The empty spellings (0, '',
 * []) stay non-definitive, and an unreadable field is no
 * data, not a failure verdict.
 */
const hasDefinitiveFailureFields = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    try {
        const record = value;
        if (record.acknowledged === false) {
            return true;
        }
        const error = record.error;
        const errors = record.errors;
        return ((error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0)) ||
            (errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '' && !(Array.isArray(errors) && errors.length === 0)));
    }
    catch {
        return false;
    }
};
const reqRecord = (value, what) => {
    if (!isRecord(value)) {
        fail('invalid-shape', `${what} must be an object`, { what });
    }
    return value;
};
// HB-1018 addenda 64/71: a lone surrogate in any content string
// was encoded as U+FFFD by the UTF-8 writer while the caller's
// record kept the mangled original — the sent text and the
// stored text silently diverged. Well-formedness binds at this
// one encoder boundary every content string shares.
// HB-982 addendum 142: length binds at the same boundary. A
// content string is display text, an address, a code or a
// JSON params blob — 256K characters leaves generous
// headroom over every recorded shape while bounding the
// materialisation one field can force; the total proto cap
// below bounds their sum. Past these caps the only refusal
// used to be the writer's session-class field-length error
// from inside a content boundary.
const MAX_CONTENT_STRING_LENGTH = 262_144;
/** Total encoded-size ceiling of one built message proto (HB-982 addendum 142): collections are capped per dimension, but 256 capped cards of uncapped text still materialised multi-MiB protos. Two MiB sits past every recorded shape's legitimate size and well inside the writer's per-field ceiling. */
exports.MAX_MESSAGE_PROTO_BYTES = 2_097_152;
const reqString = (value, what) => {
    if (typeof value !== 'string' || value.length === 0 || (0, safe_render_js_1.hasLoneSurrogate)(value)) {
        fail('invalid-string', `${what} must be a non-empty string`, { what });
    }
    if (value.length > MAX_CONTENT_STRING_LENGTH) {
        fail('invalid-string', `${what} must be at most ${MAX_CONTENT_STRING_LENGTH} characters`, {
            what,
            length: value.length
        });
    }
    return value;
};
const optString = (value, what) => {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'string' || (0, safe_render_js_1.hasLoneSurrogate)(value)) {
        fail('invalid-string', `${what} must be a string when present`, { what });
    }
    if (value.length > MAX_CONTENT_STRING_LENGTH) {
        fail('invalid-string', `${what} must be at most ${MAX_CONTENT_STRING_LENGTH} characters`, {
            what,
            length: value.length
        });
    }
    return value;
};
// HB-1018 addendum 93: media display text (captions, a
// document title, sticker emojis) is rendered by hosts
// into terminals and logs — the escape-injection class
// the view-once caption gate already closes. Tab and
// newline are ordinary caption whitespace and stay; C0
// controls (ESC, CR above all), DEL, C1 controls and
// bidi/zero-width marks refuse, and the length cap is
// the preview-text class bound.
const MAX_MEDIA_TEXT_LENGTH = 65_536;
const MEDIA_TEXT_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]/;
const optMediaText = (value, what) => {
    const text = optString(value, what);
    if (text !== undefined && (text.length > MAX_MEDIA_TEXT_LENGTH || MEDIA_TEXT_CONTROL.test(text))) {
        fail('invalid-string', `${what} must be display text within the media text cap, without control or bidi marks`, { what });
    }
    return text;
};
/** The parse-side twin: media display text outside the encoder's domain reads as absent, so the media itself still relays. */
const mediaTextInDomain = (value) => value.length <= MAX_MEDIA_TEXT_LENGTH && !MEDIA_TEXT_CONTROL.test(value) && !(0, safe_render_js_1.hasLoneSurrogate)(value);
// HB-1004 addendum 71: an own 'length' property shadows the
// typed-array accessor, so a 1-byte array could claim the exact
// 32 an encKey/secret requires and encode under a lying length
// prefix. Measure through the prototype getter and return a
// copy, so no shadow rides into the encoder.
const typedArrayLengthGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length')?.get;
const trueByteLength = (value) => {
    // HB-1004 addendum 159: the intrinsic getter throws on a
    // Proxy-wrapped view; report -1 like the media copies so
    // the byte gates refuse it with the structured
    // invalid-bytes verdict instead of a raw TypeError.
    try {
        return typedArrayLengthGetter === undefined ? value.length : typedArrayLengthGetter.call(value);
    }
    catch {
        return -1;
    }
};
// HB-1004 addendum 241: `instanceof` throws on a revoked
// proxy — the bytes probe at the parse entry (and this
// build-side twin) escaped raw before the intrinsic-length
// gate addendum 159 installed could answer. An unreadable
// value is not bytes; the structured verdict decides.
const isBytesValue = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 371 (fix1583): instanceof runs
// getPrototypeOf on the caught value, which throws afresh on
// a revoked proxy inside the catch that exists to produce
// the structured verdict.
const isKernelErrorValue = (error) => {
    try {
        return error instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
const reqBytes = (value, what, exactLength) => {
    // HB-1004 addendum 159: -1 (unmeasurable) refuses here
    // too — a bare === 0 check would wave a Proxy-wrapped
    // view past every non-exact-length gate.
    // fix2473 (HB-982 addendum 269) / fix2503 (HB-1057
    // addendum 13): lawful bytes carrying the definitive
    // failure fields are a byte read its port marked
    // failed — media keys, hashes, thumbnails, waveforms,
    // distribution bytes and every sibling byte field this
    // gate serves refuse instead of encoding.
    if (!isBytesValue(value) || trueByteLength(value) <= 0 || hasDefinitiveFailureFields(value)) {
        fail('invalid-bytes', `${what} must be a non-empty Uint8Array`, { what });
    }
    if (exactLength !== undefined && trueByteLength(value) !== exactLength) {
        fail('invalid-bytes', `${what} must be exactly ${exactLength} bytes`, {
            what,
            length: trueByteLength(value)
        });
    }
    // HB-982 addendum 142: a single bytes field larger than
    // the total proto cap can never encode — refuse it here
    // with the content verdict instead of copying it whole
    // into a proto the total cap then rejects.
    if (trueByteLength(value) > exports.MAX_MESSAGE_PROTO_BYTES) {
        fail('invalid-bytes', `${what} must be at most ${exports.MAX_MESSAGE_PROTO_BYTES} bytes`, {
            what,
            length: trueByteLength(value)
        });
    }
    return new Uint8Array(value);
};
const optBytes = (value, what, exactLength) => {
    if (value === undefined) {
        return undefined;
    }
    return reqBytes(value, what, exactLength);
};
// HB-982 addendum 81: a jpeg thumbnail is a preview of a few
// kilobytes; 256 KiB leaves generous headroom while bounding
// the one media byte field that used to encode without any
// cap (a 2 MiB thumbnail rode into the proto whole).
const MAX_JPEG_THUMBNAIL_BYTES = 256 * 1024;
const optThumbnailBytes = (value, what) => {
    const thumbnail = optBytes(value, what);
    if (thumbnail !== undefined && trueByteLength(thumbnail) > MAX_JPEG_THUMBNAIL_BYTES) {
        fail('invalid-bytes', `${what} must be at most ${MAX_JPEG_THUMBNAIL_BYTES} bytes`, {
            what,
            length: trueByteLength(thumbnail)
        });
    }
    // fix2122 (HB-957 addendum 13): the cap alone stamped
    // any bytes under it — plain text or another container
    // rode in as the jpegThumbnail and only the receiver's
    // JPEG decoder refused it. The field names a JPEG, so
    // the held bytes must prove a readable JPEG frame (the
    // in-tree SOF walk) before they encode.
    if (thumbnail !== undefined && (0, media_inspect_js_1.jpegFrameDimensions)(thumbnail) === undefined) {
        fail('invalid-bytes', `${what} must be JPEG bytes with a readable frame`, { what });
    }
    return thumbnail;
};
const optCount = (value, what) => {
    if (value === undefined) {
        return undefined;
    }
    // HB-1022: past the safe-integer bound a count/timestamp is
    // already float-rounded, so encoding it either leaked a
    // session-class varint error or stamped the rounded value;
    // refuse it here, at the one content boundary every count
    // and proto timestamp shares.
    // HB-974 addendum 20: a fractional count was truncated
    // silently (a selectableCount of 1.9 encoded as 1, a
    // startTime of 1000.9 as 1000) — the value stamped was
    // never the value supplied. The count domain is the
    // safe integers; a fraction refuses here.
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        fail('invalid-number', `${what} must be a non-negative safe integer when present`, { what });
    }
    return value;
};
// HB-1022 addendum 1: the media schema's count fields are
// uint32 on the wire — a value past that bound encoded
// whole and a conformant parser truncated it mod 2^32, so
// the stamped value was never the supplied one. Media
// counts take the uint32 ceiling, and a dimension that is
// present names at least one pixel.
const MAX_UINT32 = 0xff_ff_ff_ff;
// HB-974 addendum 43: a sender timestamp is an epoch-millisecond
// value, and the wire epoch domain the receive side enforces
// (2100-01-01) bounds it — past the ceiling the stamped value
// is not a time any conformant peer can read back.
const MAX_WIRE_TIMESTAMP_MS = 4_102_444_800_000;
/** Epoch-seconds domain ceiling (2100), the tree's shared timestamp bound. */
const MAX_EPOCH_SECONDS = 4_102_444_800;
const optTimestampMs = (value, what) => {
    const result = optCount(value, what);
    if (result !== undefined && result > MAX_WIRE_TIMESTAMP_MS) {
        fail('invalid-number', `${what} must be within the wire epoch domain when present`, { what });
    }
    return result;
};
/** Required epoch-millisecond field (HB-982 addendum 141): the reqCount sites naming an epoch took the bare safe-integer domain, so a value no peer can read as a time encoded verbatim beside siblings the wire ceiling already bound. */
const reqTimestampMs = (value, what) => {
    const result = optTimestampMs(value, what);
    if (result === undefined) {
        fail('invalid-number', `${what} is required`, { what });
    }
    return result;
};
/** Required digit group address (HB-982 addendum 141). */
const reqGroupAddress = (value, what) => {
    const address = reqString(value, what);
    if (!isDigitGroupAddress(address)) {
        fail('invalid-address', `${what} must be a digit group address`, { what });
    }
    return address;
};
/** Required digit newsletter address (HB-1088 allocation: the channel invite kinds name a channel). */
const reqNewsletterAddress = (value, what) => {
    const address = reqString(value, what);
    if (!/^\d{5,20}@newsletter$/.test(address)) {
        fail('invalid-address', `${what} must be a digit newsletter address`, { what });
    }
    return address;
};
/** Optional digit user address (HB-982 addendum 141). */
const optUserAddress = (value, what) => {
    const address = optString(value, what);
    if (address !== undefined && !(0, exports.isDigitUserAddress)(address)) {
        fail('invalid-address', `${what} must be a digit user address when present`, { what });
    }
    return address;
};
const optUint32 = (value, what) => {
    const result = optCount(value, what);
    if (result !== undefined && result > MAX_UINT32) {
        fail('invalid-number', `${what} must fit in an unsigned 32-bit integer`, { what });
    }
    return result;
};
const optDimension = (value, what) => {
    const result = optUint32(value, what);
    if (result !== undefined && result < 1) {
        fail('invalid-number', `${what} must be at least 1 when present`, { what });
    }
    return result;
};
// HB-982 addendum 97: a voice waveform is a short amplitude
// strip (tens of bytes in practice); 1 KiB leaves generous
// headroom while bounding the one audio byte field that
// used to encode without any cap — a 1 MiB waveform rode
// into the proto whole and past 10 MiB leaked a
// session-class field-length error.
const MAX_WAVEFORM_BYTES = 1024;
/** Largest blob the media downloader accepts (its 1 GiB cap ceiling) — a fileLength past it names nothing downloadable. */
const MAX_MEDIA_FILE_LENGTH = 1024 * 1024 * 1024;
/**
 * The seconds a media builder stamps (HB-1073): without
 * an explicit caller seconds, the duration computed
 * from the caller's media bytes stamps when the
 * computation proves one — its 64 MiB input cap and the
 * stampable whole-second domain [1, 4294967295] are the
 * computation's own, so bytes past the cap or outside the
 * domain stamp nothing, exactly as uncomputable bytes do.
 * A mediaBytes that is not a byte array at all is a caller
 * shape error and refuses structured, like every other
 * byte field at this boundary.
 *
 * HB-1073 addendum 22: an explicit seconds is judged
 * against the computed duration like every sibling
 * computed fact (dimensions, canvas, hashes) — a claim
 * the held bytes refute refuses structured instead of
 * stamping a duration the proto's own bytes deny, and
 * an explicit 0 is no duration claim at all (the
 * stampable domain starts at 1), so it takes the
 * computed stamp like an absent claim. Bytes proving
 * no duration leave the caller's claim standing.
 */
const mediaSecondsOf = (explicitSeconds, mediaBytes, what) => {
    const explicit = optUint32(explicitSeconds, what);
    if (mediaBytes === undefined) {
        return explicit === 0 ? undefined : explicit;
    }
    if (!isBytesValue(mediaBytes)) {
        fail('invalid-bytes', `${what} mediaBytes must be a Uint8Array when present`, { what });
    }
    const computed = (0, media_inspect_js_1.computeMediaMetadata)(mediaBytes).seconds;
    if (computed === undefined) {
        return explicit === 0 ? undefined : explicit;
    }
    if (explicit === undefined || explicit === 0) {
        return computed;
    }
    if (explicit !== computed) {
        fail('invalid-number', `${what} contradicts the duration computed from mediaBytes`, { what });
    }
    return explicit;
};
/**
 * The dimensions a video builder stamps (HB-1073
 * addendum 8): the seconds wiring stamped the computed
 * duration but left width/height purely caller-stated —
 * a builder holding bytes that prove 640×480 encoded no
 * dimensions when the caller stated none, and stamped a
 * contradicting 1×1 verbatim when the caller stated one.
 * An absent dimension stamps the computed one; a stated
 * dimension the bytes refute refuses structured (the
 * HB-1041 addendum 6 discipline), because the builder
 * holds the refuting bytes in hand. A mediaBytes that
 * is not a byte array refuses like the seconds path.
 */
const mediaDimensionsOf = (explicitWidth, explicitHeight, mediaBytes) => {
    const width = optDimension(explicitWidth, 'video.width');
    const height = optDimension(explicitHeight, 'video.height');
    if (mediaBytes === undefined) {
        return { width, height };
    }
    if (!isBytesValue(mediaBytes)) {
        fail('invalid-bytes', 'video mediaBytes must be a Uint8Array when present', { what: 'video' });
    }
    const computed = (0, media_inspect_js_1.computeMediaMetadata)(mediaBytes);
    if (computed.width !== undefined && width !== undefined && width !== computed.width) {
        fail('invalid-number', 'video.width contradicts the width computed from mediaBytes', { what: 'video.width' });
    }
    if (computed.height !== undefined && height !== undefined && height !== computed.height) {
        fail('invalid-number', 'video.height contradicts the height computed from mediaBytes', { what: 'video.height' });
    }
    return { width: width ?? computed.width, height: height ?? computed.height };
};
/**
 * The canvas and animation facts a sticker builder
 * stamps (HB-1073 addendum 21): the addendum 8
 * discipline against the WebP canvas the tree computes
 * in-library. The builder stamped caller
 * width/height/isAnimated verbatim while holding bytes
 * that refuted them, and stamped no dimensions when
 * the caller stated none although the bytes proved
 * the canvas. Absent facts stamp the computed ones; a
 * stated fact the proven canvas/animation refutes
 * refuses structured. Bytes proving no canvas (a
 * lottie payload, an unparseable blob) leave caller
 * claims standing, exactly as uncomputable video
 * bytes do — the animation verdict is only trusted
 * when a canvas is proven, since the animated probe
 * answers false for non-WebP input too.
 */
const stickerFactsOf = (explicitWidth, explicitHeight, explicitAnimated, mediaBytes, what) => {
    const width = optDimension(explicitWidth, `${what}.width`);
    const height = optDimension(explicitHeight, `${what}.height`);
    const isAnimated = optBool(explicitAnimated, `${what}.isAnimated`);
    if (mediaBytes === undefined) {
        return { width, height, isAnimated };
    }
    const canvas = (0, sticker_exif_js_1.webpCanvasSize)(mediaBytes);
    if (canvas === undefined) {
        return { width, height, isAnimated };
    }
    if (width !== undefined && width !== canvas.width) {
        fail('invalid-number', `${what}.width contradicts the canvas width computed from mediaBytes`, { what: `${what}.width` });
    }
    if (height !== undefined && height !== canvas.height) {
        fail('invalid-number', `${what}.height contradicts the canvas height computed from mediaBytes`, { what: `${what}.height` });
    }
    const computedAnimated = (0, sticker_exif_js_1.webpIsAnimated)(mediaBytes);
    if (isAnimated !== undefined && isAnimated !== computedAnimated) {
        fail('invalid-boolean', `${what}.isAnimated contradicts the animation computed from mediaBytes`, { what: `${what}.isAnimated` });
    }
    return { width: width ?? canvas.width, height: height ?? canvas.height, isAnimated: isAnimated ?? computedAnimated };
};
/**
 * The dimensions an image builder stamps (HB-1073
 * addendum 23): the sticker canvas judgement without
 * the animation fact — the image builder discarded
 * the mediaBytes snapshot, so a WebP image stamped
 * caller dimensions its own bytes refuted (or none
 * while the bytes proved the canvas) and receivers
 * rendered a wrongly-sized placeholder until the
 * download. Absent dimensions stamp the proven
 * canvas; a stated dimension the canvas refutes
 * refuses structured. Bytes proving no canvas (a
 * JPEG or PNG payload, whose dimensions this tree
 * does not compute) leave caller claims standing.
 *
 * HB-1073 addendum 27 (fix1698): the JPEG premise
 * lapsed when the SOF walk landed in-tree — the
 * builder now judges a proven JPEG frame exactly
 * like the WebP canvas (absent dimensions stamp the
 * computed ones, a refuted claim refuses). PNG
 * stays unjudged: the tree computes no IHDR
 * dimensions yet.
 *
 * fix2119 (HB-1073 addendum 29) / fix2120 (HB-1073
 * addendum 30): the PNG IHDR and the GIF logical
 * screen descriptor are judged the same way — both
 * were sniffed (or, for GIF, not even sniffed) while
 * their proven dimensions stamped nothing and a
 * refuted claim stamped verbatim.
 */
const imageDimensionsOf = (explicitWidth, explicitHeight, mediaBytes) => {
    const width = optDimension(explicitWidth, 'image.width');
    const height = optDimension(explicitHeight, 'image.height');
    if (mediaBytes === undefined) {
        return { width, height };
    }
    const canvas = (0, sticker_exif_js_1.webpCanvasSize)(mediaBytes) ?? (0, media_inspect_js_1.jpegFrameDimensions)(mediaBytes) ?? (0, media_inspect_js_1.pngImageDimensions)(mediaBytes) ?? (0, media_inspect_js_1.gifImageDimensions)(mediaBytes);
    if (canvas === undefined) {
        return { width, height };
    }
    if (width !== undefined && width !== canvas.width) {
        fail('invalid-number', 'image.width contradicts the canvas width computed from mediaBytes', { what: 'image.width' });
    }
    if (height !== undefined && height !== canvas.height) {
        fail('invalid-number', 'image.height contradicts the canvas height computed from mediaBytes', { what: 'image.height' });
    }
    return { width: width ?? canvas.width, height: height ?? canvas.height };
};
/**
 * HB-957 addendum 6: the mediaBytes a builder holds are
 * the refuting evidence for its own hash and length
 * claims, like the dimensions of HB-1073 addendum 8 —
 * the builder stamped computed seconds/dimensions from
 * these bytes while a fileSha256, fileLength or
 * fileEncSha256 the same bytes refute encoded verbatim
 * into a proto no downloader could ever verify. Read
 * once, guarded: an unreadable or non-bytes mediaBytes
 * is the caller shape error the seconds path refuses.
 * Returns an intrinsic copy so the claims are judged
 * against the bytes as read, never a live view a
 * getter could rewrite between the judgements.
 */
const mediaBytesOf = (media) => {
    let mediaBytes;
    try {
        mediaBytes = media.mediaBytes;
    }
    catch {
        fail('invalid-bytes', 'media.mediaBytes could not be read', { what: 'media.mediaBytes' });
    }
    if (mediaBytes === undefined) {
        return undefined;
    }
    if (!isBytesValue(mediaBytes) || trueByteLength(mediaBytes) <= 0) {
        fail('invalid-bytes', 'media.mediaBytes must be a non-empty Uint8Array when present', { what: 'media.mediaBytes' });
    }
    // HB-982 addendum 158: the bytes themselves take
    // the fileLength domain before any copy — mediaBytes
    // past the 1 GiB download ceiling without a stated
    // fileLength used to be copied whole, hashed and
    // encrypted into a proto no downloader could ever
    // fetch, because the domain judged only claims the
    // caller happened to state.
    const mediaByteLength = trueByteLength(mediaBytes);
    if (mediaByteLength > MAX_MEDIA_FILE_LENGTH) {
        fail('invalid-number', `media.mediaBytes must name a downloadable blob of 1 to ${MAX_MEDIA_FILE_LENGTH} bytes`, {
            what: 'media.mediaBytes',
            length: mediaByteLength
        });
    }
    return new Uint8Array(mediaBytes);
};
/** HB-957 addendum 6: judge the hash/length claims of one media core against the bytes the builder holds (see mediaBytesOf). Absent claims are not judged; present ones the bytes refute refuse structured. */
const verifyMediaBytesClaims = (mediaBytes, kind, claims) => {
    if (mediaBytes === undefined) {
        return;
    }
    if (claims.fileLength !== undefined && claims.fileLength !== mediaBytes.length) {
        fail('invalid-number', 'media.fileLength contradicts the length of mediaBytes', { what: 'media.fileLength' });
    }
    if (claims.fileSha256 !== undefined) {
        const digest = new Uint8Array((0, node_crypto_1.createHash)('sha256').update(mediaBytes).digest());
        if (!digest.every((byte, index) => byte === claims.fileSha256[index])) {
            fail('invalid-bytes', 'media.fileSha256 contradicts the SHA-256 of mediaBytes', { what: 'media.fileSha256' });
        }
    }
    if (claims.fileEncSha256 !== undefined && claims.mediaKey !== undefined) {
        const expected = (0, media_js_1.computeMediaEncSha256)(claims.mediaKey, kind, mediaBytes);
        if (!expected.every((byte, index) => byte === claims.fileEncSha256[index])) {
            fail('invalid-bytes', 'media.fileEncSha256 contradicts the encrypted SHA-256 of mediaBytes under media.mediaKey', {
                what: 'media.fileEncSha256'
            });
        }
    }
};
const optWaveformBytes = (value, what) => {
    const waveform = optBytes(value, what);
    if (waveform !== undefined && trueByteLength(waveform) > MAX_WAVEFORM_BYTES) {
        fail('invalid-bytes', `${what} must be at most ${MAX_WAVEFORM_BYTES} bytes`, {
            what,
            length: trueByteLength(waveform)
        });
    }
    return waveform;
};
const reqCount = (value, what) => {
    const result = optCount(value, what);
    if (result === undefined) {
        fail('invalid-number', `${what} is required`, { what });
    }
    return result;
};
const optBool = (value, what) => {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'boolean') {
        fail('invalid-boolean', `${what} must be a boolean when present`, { what });
    }
    return value;
};
const optFinite = (value, what) => {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        fail('invalid-number', `${what} must be a finite number when present`, { what });
    }
    return value;
};
const reqFinite = (value, what) => {
    const result = optFinite(value, what);
    if (result === undefined) {
        fail('invalid-number', `${what} is required`, { what });
    }
    return result;
};
/**
 * HB-974 addendum 39: a float32 wire field takes only
 * values the float32 domain represents finitely — a
 * finite double past the float32 range (1e308) stamped
 * as float32 Infinity, which the parse then surfaced
 * and the re-encode refused, breaking generate/relay
 * parity. The stamped value is the float32 rounding of
 * the supplied one, so the domain check is on that
 * rounding.
 */
const optFloat32 = (value, what) => {
    const result = optFinite(value, what);
    if (result !== undefined && !Number.isFinite(Math.fround(result))) {
        fail('invalid-number', `${what} must be representable as a finite float32 when present`, { what });
    }
    return result;
};
/** Mentions are a string array by contract: a non-string element is a structured rejection, never an encode-time explosion. */
const optMentions = (value) => {
    if (value === undefined) {
        return undefined;
    }
    if (!isArrayValue(value)) {
        fail('invalid-mentions', 'mentions must be an array of strings');
    }
    // HB-1004 add. 54: snapshot each element as it is validated
    // and return the snapshot — spreading the caller's array
    // afterwards read every element a second time, so a getter
    // could answer a real JID at validation and whitespace (or
    // a non-string) at the spread, and the second value is the
    // one that got encoded.
    const snapshot = [];
    // HB-795 add. 10/27: the same mention listed twice encoded
    // twice (a repeated mentionedJid field). Mentions are a
    // set of addresses — the first copy wins and a duplicate
    // does not spend the mentions cap either.
    // HB-795 addendum 123 (fix1697): the set folds identity
    // spellings — a hosted twin or a device spelling of an
    // already-listed user is the same mention, and the
    // verbatim dedupe encoded it twice, splitting one
    // identity across two mentionedJid fields the send
    // path's canonical fold would have merged. The first
    // occurrence emits its canonical spelling (the
    // identity key itself), and the cap counts folded
    // entries.
    const seenMentions = new Set();
    for (const entry of value) {
        if (typeof entry !== 'string') {
            fail('invalid-mentions', 'every mention must be a string', { entry: (0, errors_js_1.safeStringify)(entry) });
        }
        // HB-953: an empty string is a string, so it used to pass
        // this guard and be encoded verbatim as an empty
        // mentionedJid — a ghost mention the build reported as
        // success. It is refused here, at the one encoder entry
        // every content kind shares. HB-1018 add. 5: the same
        // ghost in whitespace form (' ', ' @lid') passed the
        // length-only check; a mention is an address, and an
        // address never carries whitespace.
        if (entry.length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(entry)) {
            fail('invalid-mentions', 'every mention must be a non-empty JID string without whitespace');
        }
        // HB-953 addendum 1: a mention names a user — a group,
        // channel or foreign-domain value encoded verbatim as
        // a mentionedJid nobody can resolve.
        if (!(0, exports.isDigitUserAddress)(entry)) {
            fail('invalid-mentions', 'every mention must be a user JID');
        }
        const folded = (0, identity_js_1.userIdentityKeyOf)(entry);
        if (seenMentions.has(folded)) {
            continue;
        }
        seenMentions.add(folded);
        snapshot.push(folded);
        checkCollectionCap(snapshot.length, MAX_MENTIONS, 'invalid-mentions', 'mentions');
    }
    return snapshot;
};
/**
 * Bot capability names and their recorded wire values, offered on the
 * rich tag card's bot metadata. A caller may use a name or the raw
 * number; an unknown NAME is rejected at build, never silently
 * dropped. Wire fact — the recorded capability enum.
 */
// HB-988 addendum 5: the table the builder consults is private
// and the export is a frozen copy — mutating the exported record
// used to change the wire byte a capability name encodes to (or
// delete the name into a build refusal) process-wide.
const BOT_CAPABILITY_TYPES_INTERNAL = {
    UNKNOWN: 0,
    PROGRESS_INDICATOR: 1,
    RICH_RESPONSE_HEADING: 2,
    RICH_RESPONSE_NESTED_LIST: 3,
    AI_MEMORY: 4,
    RICH_RESPONSE_THREAD_SURFING: 5,
    RICH_RESPONSE_TABLE: 6,
    RICH_RESPONSE_CODE: 7,
    RICH_RESPONSE_STRUCTURED_RESPONSE: 8,
    RICH_RESPONSE_INLINE_IMAGE: 9,
    WA_IG_1P_PLUGIN_RANKING_CONTROL: 10,
    WA_IG_1P_PLUGIN_RANKING_UPDATE_1: 11,
    WA_IG_1P_PLUGIN_RANKING_UPDATE_2: 12,
    WA_IG_1P_PLUGIN_RANKING_UPDATE_3: 13,
    WA_IG_1P_PLUGIN_RANKING_UPDATE_4: 14,
    WA_IG_1P_PLUGIN_RANKING_UPDATE_5: 15,
    WA_IG_1P_PLUGIN_RANKING_UPDATE_6: 16,
    WA_IG_1P_PLUGIN_RANKING_UPDATE_7: 17,
    WA_IG_1P_PLUGIN_RANKING_UPDATE_8: 18,
    WA_IG_1P_PLUGIN_RANKING_UPDATE_9: 19,
    WA_IG_1P_PLUGIN_RANKING_UPDATE_10: 20,
    RICH_RESPONSE_SUB_HEADING: 21,
    RICH_RESPONSE_GRID_IMAGE: 22,
    AI_STUDIO_UGC_MEMORY: 23,
    RICH_RESPONSE_LATEX: 24,
    RICH_RESPONSE_MAPS: 25,
    RICH_RESPONSE_INLINE_REELS: 26,
    AGENTIC_PLANNING: 27,
    ACCOUNT_LINKING: 28,
    STREAMING_DISAGGREGATION: 29,
    RICH_RESPONSE_GRID_IMAGE_3P: 30,
    RICH_RESPONSE_LATEX_INLINE: 31,
    QUERY_PLAN: 32,
    PROACTIVE_MESSAGE: 33,
    RICH_RESPONSE_UNIFIED_RESPONSE: 34,
    PROMOTION_MESSAGE: 35,
    SIMPLIFIED_PROFILE_PAGE: 36,
    RICH_RESPONSE_SOURCES_IN_MESSAGE: 37,
    RICH_RESPONSE_SIDE_BY_SIDE_SURVEY: 38,
    RICH_RESPONSE_UNIFIED_TEXT_COMPONENT: 39,
    AI_SHARED_MEMORY: 40,
    RICH_RESPONSE_UNIFIED_SOURCES: 41,
    RICH_RESPONSE_UNIFIED_DOMAIN_CITATIONS: 42,
    RICH_RESPONSE_UR_INLINE_REELS_ENABLED: 43,
    RICH_RESPONSE_UR_MEDIA_GRID_ENABLED: 44,
    RICH_RESPONSE_UR_TIMESTAMP_PLACEHOLDER: 45,
    RICH_RESPONSE_IN_APP_SURVEY: 46,
    AI_RESPONSE_MODEL_BRANDING: 47,
    SESSION_TRANSPARENCY_SYSTEM_MESSAGE: 48,
    RICH_RESPONSE_UR_REASONING: 49,
    RICH_RESPONSE_UR_ZEITGEIST_CITATIONS: 50,
    RICH_RESPONSE_UR_ZEITGEIST_CAROUSEL: 51,
    AI_IMAGINE_LOADING_INDICATOR: 52,
    RICH_RESPONSE_UR_IMAGINE: 53,
    AI_IMAGINE_UR_TO_NATIVE_LOADING_INDICATOR: 54,
    RICH_RESPONSE_UR_BLOKS_ENABLED: 55,
    RICH_RESPONSE_INLINE_LINKS_ENABLED: 56,
    RICH_RESPONSE_UR_IMAGINE_VIDEO: 57,
    JSON_PATCH_STREAMING: 58,
    AI_TAB_FORCE_CLIPPY: 59,
    UNIFIED_RESPONSE_EMBEDDED_SCREENS: 60,
    AI_SUBSCRIPTION_ENABLED: 61,
    UNIFIED_RESPONSE_AI_CONTENT_SEARCH_ENABLED: 62,
    UNIFIED_RESPONSE_MARKDOWN_LINKS_ENABLED: 63,
    AI_RICH_RESPONSE_MAPS_V2_ENABLED: 64,
    AI_SUBSCRIPTION_METERING_ENABLED: 65,
    RICH_RESPONSE_SPORTS_WIDGET_ENABLED: 66,
    AI_RICH_RESPONSE_ARTIFACTS_ENABLED: 67,
    AI_RICH_RESPONSE_EMAIL_CALENDAR_ENABLED: 68,
    AI_RICH_RESPONSE_REMINDERS_ENABLED: 69,
    AI_STOP_GENERATION_ENABLED: 70,
    AI_RICH_RESPONSE_3P_LINKING_CARD_ENABLED: 71,
    HATCH_NOTIFICATION_METADATA_EVENT_ENABLED: 72,
    AI_SUGGESTED_REPLIES_ENABLED: 73,
    RICH_RESPONSE_IN_APP_SURVEY_BLOKS: 74,
    RICH_RESPONSE_IMAGE_SOURCE_ATTRIBUTION: 75,
    HATCH_CONNECTOR_ACTION_CARD_ENABLED: 76,
    HATCH_SECURE_CREDENTIAL_CARD_ENABLED: 77,
    HATCH_BROWSER_TASK_CARD_ENABLED: 78,
    HATCH_ARTIFACT_CARD_ENABLED: 79,
    AI_STUDY_CENTER_ENABLED: 80,
    AI_MUSE_JARVIS_SCHEMA_ENABLED: 81,
    AI_STUDY_QUIZ_ENABLED: 82,
    HATCH_CVM_ENABLED: 83,
    RICH_RESPONSE_SOCIAL_ENTITY_PREFETCH_SCHEDULER_ENABLED: 84,
    AI_MUSE_JARVIS_EXTENDED_CARDS_ENABLED: 85,
    AI_INTERJECTIONS_ENABLED: 86,
    AI_RICH_RESPONSE_READ_ALOUD_ENABLED: 87,
    AI_RICH_RESPONSE_ITEM_LISTS_ENABLED: 88,
    RICH_RESPONSE_SIDE_BY_SIDE_BUFFER_BOTH: 89,
    AI_MUSE_JARVIS_ENVELOPE_GZIP_ENABLED: 90,
    // HB-1087: names 91–100 allocated from the recorded
    // capability enum — the numbers always encoded, so
    // refusing the names only made the same wire value
    // unspellable.
    AI_RICH_RESPONSE_INLINE_MEDIA_LIGHTBOX_ENABLED: 91,
    HATCH_DEVICE_NODE_HOST: 92,
    AI_MUSE_JARVIS_PAYLOAD_GZIP_ENABLED: 93,
    AI_RICH_RESPONSE_A2UI_CARDS_ENABLED: 94,
    AI_RICH_RESPONSE_READ_ALOUD_LENGTH_APPROXIMATION_ENABLED: 95,
    AI_RICH_RESPONSE_READ_ALOUD_ACTION_TRAY_ENABLED: 96,
    RICH_RESPONSE_SIDE_BY_SIDE_PARALLEL_STREAMING: 97,
    AI_MUSE_WALLET_SETUP_UR_ENABLED: 98,
    AI_MUSE_WALLET_SETUP_ADD_CARD_ENABLED: 99,
    AI_MUSE_CONNECTOR_RECONNECT_CARD_ENABLED: 100
};
exports.BOT_CAPABILITY_TYPES = Object.freeze({ ...BOT_CAPABILITY_TYPES_INTERNAL });
const CONTENT_KEYS = new Set([
    'text',
    'extendedText',
    'image',
    'video',
    'audio',
    'sticker',
    'document',
    'event',
    'pollCreation',
    'pollVote',
    'secretEncryptedMessage',
    'pollResult',
    'scheduledCallCreation',
    'scheduledCallEdit',
    'album',
    'contacts',
    'location',
    'reaction',
    'buttonReply',
    'listReply',
    'groupInvite',
    'pin',
    'product',
    'aiRichResponse',
    'richTagCard',
    'sharePhoneNumber',
    'requestPhoneNumber',
    'forward',
    'delete',
    'disappearingSetting',
    'limitSharing',
    'memberLabel',
    'statusMention',
    'chatTheme',
    'stickerAudio',
    'stickerPack',
    'interactive',
    'buttons',
    'list',
    'a2ui',
    'senderKeyDistribution',
    'historySyncNotification',
    'appStateSyncKeyShare',
    'appStateSyncKeyRequest',
    'splitPaymentUpdate',
    'music',
    'statusLinkPreview',
    'botPlatformRegistrationSuccess',
    'botForwarded',
    'newsletterFollowerInvite',
    'newsletterAdminInvite',
    'statusNotification',
    'statusQuoted',
    'statusStickerInteraction'
]);
/** Contextual facet names that may sit at the content root beside the shape key (HB-729 addendum 26). */
const ROOT_FACET_KEYS = new Set(['mentions', 'quoted', 'channelStatusAttribution', 'forwardedNewsletter', 'groupStatus']);
/** The single shape key of a content value; malformed unions are rejected structurally. */
const contentKindOf = (content) => {
    if (!isRecord(content)) {
        fail('invalid-content', 'content must be an object with exactly one shape key');
    }
    // HB-1004 addendum 300: the key walk itself is guarded —
    // a proxy whose ownKeys trap throws used to escape this
    // boundary as a raw error without a content/* code.
    let allKeys = [];
    try {
        allKeys = Object.keys(content);
    }
    catch {
        fail('invalid-content', 'content could not be read (an accessor threw)');
    }
    const keys = allKeys.filter((key) => CONTENT_KEYS.has(key));
    if (keys.length !== 1) {
        fail('invalid-content', `content must carry exactly one known shape key, got ${keys.length}`, { keys });
    }
    // Foreign root keys are refused at the encode pin
    // (HB-729 addendum 26), not here: this probe also runs
    // ahead of verdicts that outrank the encode refusal —
    // a re-send under a spent id with uncanonicalisable
    // content must read as the duplicate-id conflict it
    // is (HB-737 addendum 6), never as a key complaint.
    return keys[0];
};
exports.contentKindOf = contentKindOf;
/**
 * Pin the content's top level for encoding (HB-1004
 * addendum 300): the shape slot and the root attribution
 * are read exactly once, under a guard — a throwing slot
 * getter used to escape encodeShape's per-case reads as
 * a raw error, and a flipping getter could answer the
 * kind check and the encoder differently. Only the top
 * level is pinned: the slot's own fields keep their
 * per-site guards (the addendum-110 pinning pattern),
 * whose verdicts name the field that refused.
 */
const pinContentForEncode = (content, kind) => {
    try {
        const record = content;
        // HB-729 addendum 26: a foreign key beside the shape
        // key (a typo'd facet above all) used to vanish
        // silently — the encode succeeded and the stanza
        // simply never carried what the caller asked for.
        // Unknown root keys refuse by name at this encode
        // boundary; the Contextual facet names are the
        // recorded root facets beside the shape key.
        for (const key of Object.keys(record)) {
            if (key !== kind && !ROOT_FACET_KEYS.has(key)) {
                // HB-982 addendum 175: cap the refused-key echo at 512
                // well-formed units, the messages-service discipline.
                fail('invalid-content', `content received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, { key: (0, safe_render_js_1.sliceWellFormed)(key, 512) });
            }
        }
        const slot = record[kind];
        const pinned = { [kind]: slot };
        // HB-729 addendum 26: a Contextual facet at the root
        // beside a record slot belongs inside that record —
        // the pin carries only the slot, so a root facet
        // here would vanish silently; refuse it by name.
        // Beside the string slot (text) the root facets ARE
        // the shape's contextual fields and ride along.
        for (const facet of ROOT_FACET_KEYS) {
            const value = record[facet];
            if (value === undefined) {
                continue;
            }
            if (typeof slot === 'string' || facet === 'channelStatusAttribution') {
                pinned[facet] = value;
            }
            else {
                fail('invalid-content', `content.${facet} belongs inside the ${kind} shape, not at the content root`, { key: facet });
            }
        }
        return pinned;
    }
    catch (err) {
        // The facet refusal above is already structured;
        // only a raw accessor throw takes the generic verdict.
        if (isKernelErrorValue(err)) {
            throw err;
        }
        return fail('invalid-content', 'content could not be read (an accessor threw)');
    }
};
// ---- low-level field helpers ------------------------------------------------
const joinBytes = (chunks) => {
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
const varintChunk = (value) => {
    const bytes = [];
    let v = value;
    while (v > 0x7f) {
        bytes.push((v & 0x7f) | 0x80);
        v = Math.floor(v / 128);
    }
    bytes.push(v);
    return Uint8Array.from(bytes);
};
/** 64-bit fixed field (wire type 1), used for the double coordinates of location shapes. */
const fixed64Field = (field, value) => {
    const tag = varintChunk((field << 3) | 1);
    const body = new Uint8Array(8);
    new DataView(body.buffer).setFloat64(0, value, true);
    return joinBytes([tag, body]);
};
/** 32-bit fixed field (wire type 5), used for the ARGB colours of the chat-theme shape (D-1698-B). */
const fixed32Field = (field, value) => {
    const tag = varintChunk((field << 3) | 5);
    const body = new Uint8Array(4);
    new DataView(body.buffer).setUint32(0, value >>> 0, true);
    return joinBytes([tag, body]);
};
/** Float field: a float32 carried in a wire-type-5 field (chat-theme dim levels, D-1698-B). */
const floatField = (field, value) => {
    const body = new Uint8Array(4);
    const view = new DataView(body.buffer);
    view.setFloat32(0, value, true);
    return fixed32Field(field, view.getUint32(0, true));
};
const fFixed32 = (fields, field) => {
    const bytes = fFixedBytes(fields, field, 5);
    if (bytes === undefined) {
        return undefined;
    }
    return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
};
const fFloat = (fields, field) => {
    const bytes = fFixedBytes(fields, field, 5);
    if (bytes === undefined) {
        return undefined;
    }
    return new DataView(bytes.buffer, bytes.byteOffset, 4).getFloat32(0, true);
};
// ---- chat theme setting (D-1698-B / D-1704-J) --------------------------------
const CHAT_THEME_WALLPAPER_FIELD = {
    default: 10,
    solidColor: 11,
    stockImage: 12,
    customImage: 13,
    animated: 14
};
const optArgb = (value, what) => {
    const result = optCount(value, what);
    if (result !== undefined && result > 0xff_ff_ff_ff) {
        fail('invalid-chat-theme', `${what} must fit in an unsigned 32-bit ARGB value`, { what });
    }
    return result;
};
/**
 * HB-729 addendum 15: the theme builders read only the
 * keys they know, so an unrecognised key (a typo'd
 * 'colourSchemeId') vanished while the rest encoded and
 * the send resolved as a success. Keys outside the
 * recorded theme/wallpaper sets refuse at this shared
 * builder boundary, whichever surface supplied them.
 */
const CHAT_THEME_KEYS = new Set(['settingTimestampMs', 'clearTheme', 'colorSchemeId', 'wallpaper']);
const CHAT_THEME_WALLPAPER_KEYS = new Set([
    'kind',
    'isDoodleEnabled',
    'backgroundLightArgb',
    'backgroundDarkArgb',
    'doodleLightArgb',
    'doodleDarkArgb',
    'stockImageId',
    'animatedWallpaperId',
    'dimLevel',
    'directPath',
    'mediaKey',
    'fileEncSha256',
    'fileSha256'
]);
/**
 * Reject keys a shape record does not name (HB-729
 * addendum 26): a foreign or typo'd key inside a shape
 * used to vanish from the encode while the send reported
 * success. The key walk is guarded like the theme twin
 * below, and the refusal names the key.
 */
const rejectUnknownShapeKeys = (record, known, what) => {
    let keys = [];
    try {
        keys = Object.keys(record);
    }
    catch {
        fail('invalid-content', `${what} could not be read`, { what });
    }
    for (const key of keys) {
        if (!known.has(key)) {
            fail('invalid-content', `${what} received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, { what, key: (0, safe_render_js_1.sliceWellFormed)(key, 512) });
        }
    }
};
/** Location record keys: its own facets plus the Contextual surface every contextual shape may carry. */
const LOCATION_KEYS = new Set([
    'latitude',
    'longitude',
    'name',
    'address',
    'accuracyInMeters',
    'caption',
    'live',
    'mentions',
    'quoted',
    'memberLabel',
    'channelStatusAttribution',
    'forwardedNewsletter',
    'groupStatus'
]);
const rejectUnknownThemeKeys = (record, known, what) => {
    let keys = [];
    try {
        keys = Object.keys(record);
    }
    catch {
        fail('invalid-chat-theme', `${what} could not be read`, { what });
    }
    for (const key of keys) {
        if (!known.has(key)) {
            fail('invalid-chat-theme', `${what} received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, { what, key: (0, safe_render_js_1.sliceWellFormed)(key, 512) });
        }
    }
};
const buildChatThemeWallpaperBytes = (value) => {
    const wallpaper = reqRecord(value, 'chatTheme.wallpaper');
    rejectUnknownThemeKeys(wallpaper, CHAT_THEME_WALLPAPER_KEYS, 'chatTheme.wallpaper');
    const kind = wallpaper['kind'];
    if (kind !== 'default' && kind !== 'solidColor' && kind !== 'stockImage' && kind !== 'customImage' && kind !== 'animated') {
        fail('invalid-chat-theme', 'chatTheme.wallpaper.kind must name a recorded wallpaper arm', {});
    }
    const field = CHAT_THEME_WALLPAPER_FIELD[kind];
    if (kind === 'default') {
        const inner = new proto_js_1.ProtoWriter();
        const doodle = optBool(wallpaper['isDoodleEnabled'], 'chatTheme.wallpaper.isDoodleEnabled');
        if (doodle !== undefined) {
            inner.boolField(1, doodle);
        }
        return { field, bytes: inner.finish() };
    }
    if (kind === 'solidColor') {
        const chunks = [];
        const light = optArgb(wallpaper['backgroundLightArgb'], 'chatTheme.wallpaper.backgroundLightArgb');
        if (light !== undefined) {
            chunks.push(fixed32Field(1, light));
        }
        const dark = optArgb(wallpaper['backgroundDarkArgb'], 'chatTheme.wallpaper.backgroundDarkArgb');
        if (dark !== undefined) {
            chunks.push(fixed32Field(2, dark));
        }
        const doodle = optBool(wallpaper['isDoodleEnabled'], 'chatTheme.wallpaper.isDoodleEnabled');
        if (doodle !== undefined) {
            chunks.push(new proto_js_1.ProtoWriter().boolField(3, doodle).finish());
        }
        const doodleLight = optArgb(wallpaper['doodleLightArgb'], 'chatTheme.wallpaper.doodleLightArgb');
        if (doodleLight !== undefined) {
            chunks.push(fixed32Field(4, doodleLight));
        }
        const doodleDark = optArgb(wallpaper['doodleDarkArgb'], 'chatTheme.wallpaper.doodleDarkArgb');
        if (doodleDark !== undefined) {
            chunks.push(fixed32Field(5, doodleDark));
        }
        return { field, bytes: joinBytes(chunks) };
    }
    if (kind === 'stockImage' || kind === 'animated') {
        const idField = kind === 'stockImage' ? 'stockImageId' : 'animatedWallpaperId';
        const inner = new proto_js_1.ProtoWriter().stringField(1, reqString(wallpaper[idField], `chatTheme.wallpaper.${idField}`));
        const chunks = [inner.finish()];
        const dim = optFloat32(wallpaper['dimLevel'], 'chatTheme.wallpaper.dimLevel');
        if (dim !== undefined) {
            chunks.push(floatField(2, dim));
        }
        return { field, bytes: joinBytes(chunks) };
    }
    // customImage
    // HB-1018 addendum 111: the wallpaper directPath is a
    // media download locator and takes the media core's
    // locator domain — a traversal or relative path
    // encoded verbatim into a proto no downloader would
    // fetch (and a host honouring the raw path could be
    // steered outside the media root).
    const wallpaperDirectPath = reqString(wallpaper['directPath'], 'chatTheme.wallpaper.directPath');
    if (!(0, media_js_1.isValidMediaDirectPath)(wallpaperDirectPath)) {
        fail('invalid-locator', 'chatTheme.wallpaper.directPath must be a downloadable media direct path', { what: 'chatTheme.wallpaper.directPath' });
    }
    const inner = new proto_js_1.ProtoWriter().stringField(1, wallpaperDirectPath);
    const mediaKey = optBytes(wallpaper['mediaKey'], 'chatTheme.wallpaper.mediaKey', 32);
    if (mediaKey !== undefined) {
        inner.bytesField(2, mediaKey);
    }
    const fileEncSha256 = optBytes(wallpaper['fileEncSha256'], 'chatTheme.wallpaper.fileEncSha256', 32);
    if (fileEncSha256 !== undefined) {
        inner.bytesField(3, fileEncSha256);
    }
    const fileSha256 = optBytes(wallpaper['fileSha256'], 'chatTheme.wallpaper.fileSha256', 32);
    if (fileSha256 !== undefined) {
        inner.bytesField(4, fileSha256);
    }
    // fix1268 (HB-1018 addendum 113): the wallpaper arm
    // takes the media core's decryptability gate
    // (addendum 86) — a 32-byte media key, or the
    // plaintext hash pair. Without it the encoder
    // published a wallpaper no peer could decrypt,
    // including the keyless arm a wrong-length wire key
    // leaves behind at parse.
    // The enc hash is what claims encryption: an arm
    // carrying fileSha256 with NO enc hash claims a
    // plaintext blob the sha identifies (the shape a
    // wrong-length wire enc hash leaves at parse,
    // HB-982 addendum 153), so it stays relayable; an
    // enc hash standing without a key — alone or
    // beside a differing sha — claims an encrypted
    // blob nobody can open and refuses.
    const wallpaperPlaintextClaim = fileSha256 !== undefined &&
        (fileEncSha256 === undefined || fileEncSha256.every((byte, index) => byte === fileSha256[index]));
    if (mediaKey === undefined && !wallpaperPlaintextClaim) {
        fail('invalid-media-key', 'chatTheme.wallpaper.customImage requires a media key or the plaintext hash pair', { what: 'chatTheme.wallpaper.mediaKey' });
    }
    const chunks = [inner.finish()];
    const dim = optFloat32(wallpaper['dimLevel'], 'chatTheme.wallpaper.dimLevel');
    if (dim !== undefined) {
        chunks.push(floatField(5, dim));
    }
    return { field, bytes: joinBytes(chunks) };
};
const buildChatThemeSettingBytes = (record) => {
    rejectUnknownThemeKeys(record, CHAT_THEME_KEYS, 'chatTheme');
    const inner = new proto_js_1.ProtoWriter();
    // HB-974 addendum 39: the setting stamp is an
    // epoch-millisecond value — it takes the wire epoch
    // domain like every other sender timestamp, not the
    // bare safe-integer count domain.
    const timestamp = optTimestampMs(record['settingTimestampMs'], 'chatTheme.settingTimestampMs');
    if (timestamp !== undefined) {
        inner.varintField(1, BigInt(timestamp));
    }
    const clear = optBool(record['clearTheme'], 'chatTheme.clearTheme');
    if (clear !== undefined) {
        inner.boolField(2, clear);
    }
    const scheme = optString(record['colorSchemeId'], 'chatTheme.colorSchemeId');
    if (scheme !== undefined) {
        inner.stringField(3, scheme);
    }
    if (record['wallpaper'] !== undefined) {
        const wallpaper = buildChatThemeWallpaperBytes(record['wallpaper']);
        inner.bytesField(wallpaper.field, wallpaper.bytes);
    }
    return inner.finish();
};
const parseChatThemeSetting = (bytes) => {
    const fields = (0, proto_js_1.readProtoFields)(bytes);
    const parsed = {};
    // HB-974 addendum 39: a stamp past the wire epoch
    // domain reads as absent — surfacing 2^53-1 handed
    // hosts a setting time no Date can hold, and the
    // re-encode then refused what the parse produced.
    const timestamp = fNum(fields, 1);
    if (timestamp !== undefined && timestamp <= MAX_WIRE_TIMESTAMP_MS) {
        parsed.settingTimestampMs = timestamp;
    }
    const clear = fBool(fields, 2);
    if (clear !== undefined) {
        parsed.clearTheme = clear;
    }
    const scheme = fString(fields, 3);
    if (scheme !== undefined) {
        parsed.colorSchemeId = scheme;
    }
    for (const [kind, field] of Object.entries(CHAT_THEME_WALLPAPER_FIELD)) {
        const armBytes = fBytes(fields, field);
        if (armBytes === undefined) {
            continue;
        }
        const arm = (0, proto_js_1.readProtoFields)(armBytes);
        const wallpaper = { kind };
        let armUsable = true;
        if (kind === 'default') {
            const doodle = fBool(arm, 1);
            if (doodle !== undefined) {
                wallpaper.isDoodleEnabled = doodle;
            }
        }
        else if (kind === 'solidColor') {
            const light = fFixed32(arm, 1);
            if (light !== undefined) {
                wallpaper.backgroundLightArgb = light;
            }
            const dark = fFixed32(arm, 2);
            if (dark !== undefined) {
                wallpaper.backgroundDarkArgb = dark;
            }
            const doodle = fBool(arm, 3);
            if (doodle !== undefined) {
                wallpaper.isDoodleEnabled = doodle;
            }
            const doodleLight = fFixed32(arm, 4);
            if (doodleLight !== undefined) {
                wallpaper.doodleLightArgb = doodleLight;
            }
            const doodleDark = fFixed32(arm, 5);
            if (doodleDark !== undefined) {
                wallpaper.doodleDarkArgb = doodleDark;
            }
        }
        else if (kind === 'stockImage' || kind === 'animated') {
            const id = fString(arm, 1);
            if (id !== undefined) {
                if (kind === 'stockImage') {
                    wallpaper.stockImageId = id;
                }
                else {
                    wallpaper.animatedWallpaperId = id;
                }
            }
            // HB-974 addendum 39: a non-finite float32
            // (NaN/Infinity bits) states no dim level —
            // surfacing it verbatim broke the re-encode
            // parity the encode side enforces.
            const dim = fFloat(arm, 2);
            if (dim !== undefined && Number.isFinite(dim)) {
                wallpaper.dimLevel = dim;
            }
        }
        else {
            // HB-1018 addendum 111 / HB-982 addendum 153:
            // the parse normalises the wallpaper locator
            // and key material to the domains the encoder
            // judges, the media core's discipline — an
            // out-of-domain locator or a wrong-length key
            // or hash reads as absent, so the theme message
            // itself still relays instead of refusing whole
            // (or spreading the traversal to the next peer).
            const directPath = fString(arm, 1);
            if (directPath !== undefined && (0, media_js_1.isValidMediaDirectPath)(directPath)) {
                wallpaper.directPath = directPath;
            }
            else {
                // A custom-image arm without a usable locator
                // cannot be re-encoded: the shared encoder
                // requires the locator, so keeping the arm
                // would make the whole theme refuse at relay.
                // Drop the arm; the theme facts still relay.
                armUsable = false;
            }
            const mediaKey = fBytes(arm, 2);
            if (mediaKey !== undefined && trueByteLength(mediaKey) === 32) {
                wallpaper.mediaKey = mediaKey;
            }
            const fileEncSha256 = fBytes(arm, 3);
            if (fileEncSha256 !== undefined && trueByteLength(fileEncSha256) === 32) {
                wallpaper.fileEncSha256 = fileEncSha256;
            }
            const fileSha256 = fBytes(arm, 4);
            if (fileSha256 !== undefined && trueByteLength(fileSha256) === 32) {
                wallpaper.fileSha256 = fileSha256;
            }
            const dim = fFloat(arm, 5);
            if (dim !== undefined && Number.isFinite(dim)) {
                wallpaper.dimLevel = dim;
            }
        }
        if (armUsable) {
            parsed.wallpaper = wallpaper;
        }
        break;
    }
    return parsed;
};
// HB-609 addendum 64: a singular protobuf field is
// last-wins, and only an entry carrying the field's own
// wire type is that field at all — the first-match find
// let an earlier duplicate win over the value a conformant
// parser reads, and a wrong-wire entry shadowed the valid
// one behind it. Every singular read below takes the LAST
// entry of the right wire type.
const lastFieldOfWire = (fields, field, wire) => {
    for (let i = fields.length - 1; i >= 0; i--) {
        const entry = fields[i];
        if (entry.field === field && entry.wire === wire) {
            return entry;
        }
    }
    return undefined;
};
const fBytes = (fields, field) => lastFieldOfWire(fields, field, 2)?.bytes;
const fFixedBytes = (fields, field, wire) => {
    const bytes = lastFieldOfWire(fields, field, wire)?.bytes;
    return bytes !== undefined && bytes.length === (wire === 1 ? 8 : 4) ? bytes : undefined;
};
const fAllBytes = (fields, field) => fields.filter((entry) => entry.field === field && entry.wire === 2 && entry.bytes !== undefined).map((entry) => entry.bytes);
const fString = (fields, field) => {
    const bytes = fBytes(fields, field);
    if (bytes === undefined) {
        return undefined;
    }
    const decoded = new TextDecoder().decode(bytes);
    // HB-982 addendum 202 (fix1745): the encoder's
    // per-field string cap binds at parse too — a
    // 300.000-char field inside the total proto cap used
    // to parse, commit, and then refuse every relay. An
    // over-cap string reads as absent (the fix1361 shape):
    // a required field then takes its ghost refusal
    // below, an optional field degrades to absent, and no
    // committed record carries a string the relay refuses.
    return decoded.length <= MAX_CONTENT_STRING_LENGTH ? decoded : undefined;
};
const fNum = (fields, field) => {
    const entry = lastFieldOfWire(fields, field, 0);
    // HB-1022 addendum 1: a varint past the safe-integer
    // bound converts to a rounded neighbour, never the
    // value the peer sent — outside the exactly
    // representable domain the field reads as absent,
    // like a wrong-length fixed field does.
    return entry?.varint === undefined || entry.varint > BigInt(Number.MAX_SAFE_INTEGER) ? undefined : Number(entry.varint);
};
/** A media dimension off the wire: a uint32 of at least 1 (HB-1022 addendum 1). */
const fDimension = (fields, field) => {
    const value = fNum(fields, field);
    return value !== undefined && value >= 1 && value <= MAX_UINT32 ? value : undefined;
};
/** A uint32 count off the wire (HB-1022 addendum 1). */
const fUint32 = (fields, field) => {
    const value = fNum(fields, field);
    return value !== undefined && value <= MAX_UINT32 ? value : undefined;
};
/**
 * An epoch-millisecond timestamp off the wire (HB-1022
 * addendum 6): the parse twin of optTimestampMs — the
 * 2100 wire ceiling the encoder enforces binds here
 * too, so a past-ceiling value reads as absent instead
 * of committing a record the relay refuses.
 */
const fTimestampMs = (fields, field) => {
    const value = fNum(fields, field);
    return value !== undefined && value <= MAX_WIRE_TIMESTAMP_MS ? value : undefined;
};
/** An epoch-seconds timestamp off the wire (HB-1022 addendum 6): the parse twin of optEpochSeconds. */
const fEpochSeconds = (fields, field) => {
    const value = fNum(fields, field);
    return value !== undefined && value <= MAX_EPOCH_SECONDS ? value : undefined;
};
/**
 * A stamped media duration off the wire (HB-1073
 * addendum 22): the stampable domain starts at 1, so
 * a wire 0 is no duration claim and reads as absent,
 * matching the builder — otherwise a peer's 0 would
 * commit a duration the relay then drops.
 */
const fSeconds = (fields, field) => {
    const value = fNum(fields, field);
    return value !== undefined && value >= 1 && value <= MAX_UINT32 ? value : undefined;
};
const fBool = (fields, field) => {
    const value = fNum(fields, field);
    return value === undefined ? undefined : value !== 0;
};
const fDouble = (fields, field) => {
    const bytes = fFixedBytes(fields, field, 1);
    if (bytes === undefined) {
        return undefined;
    }
    return new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, true);
};
// ---- shared sub-message builders ---------------------------------------------
/**
 * Cap on message-key identifiers (HB-982 addendum 84),
 * mirroring the receive boundary's identifier cap: a key
 * id past it names no bound target. The encode side
 * refuses past it too (HB-982 addendum 137) — a giant id
 * used to encode, send and commit while this tree's own
 * parser emptied it on read-back, so the key we emitted
 * could never match a real message.
 */
const MAX_MESSAGE_KEY_IDENTIFIER_LENGTH = 1024;
const validateQuoted = (value) => {
    const quoted = reqRecord(value, 'quoted');
    const id = quoted['id'];
    const chat = quoted['chat'];
    const sender = quoted['sender'];
    // HB-1018 add. 5: whitespace-only (or whitespace-bearing)
    // key parts passed the length-only guard and encoded a
    // quoted reference to a ghost chat/sender; key parts are
    // addresses and ids, neither of which carries whitespace.
    if (typeof id !== 'string' ||
        id.length === 0 ||
        id.length > MAX_MESSAGE_KEY_IDENTIFIER_LENGTH ||
        /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(id) ||
        typeof chat !== 'string' ||
        chat.length === 0 ||
        /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(chat) ||
        typeof sender !== 'string' ||
        sender.length === 0 ||
        /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(sender)) {
        fail('invalid-quote-key', 'a quoted reference needs a complete key: non-empty id, chat and sender strings without whitespace');
    }
    // HB-953 addendum 1: the key parts are addresses, not just
    // strings — a foreign-domain chat or a non-user sender
    // encoded a quote reference to a conversation that does
    // not exist.
    if (!isDigitChatAddress(chat) || !isDigitAuthorAddress(sender)) {
        fail('invalid-quote-key', 'a quoted reference needs a known chat address and a user sender address');
    }
    const ref = { id: id, chat: chat, sender: sender };
    if (quoted['stub'] !== undefined) {
        ref.stub = quoted['stub'];
    }
    return ref;
};
/** Cap on a group member label (HB-1052): a short tag beside a member's name, never a paragraph. */
const MAX_MEMBER_LABEL_LENGTH = 256;
const hasLabelControlChars = (value) => /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]/.test(value) || (0, safe_render_js_1.hasLoneSurrogate)(value);
/** Validate a caller-supplied member label for encoding (HB-1052); the empty label clears. */
const validateMemberLabelInput = (value, what) => {
    const record = reqRecord(value, what);
    const label = record['label'];
    if (typeof label !== 'string' || label.length > MAX_MEMBER_LABEL_LENGTH || hasLabelControlChars(label)) {
        fail('invalid-member-label', `${what}.label must be a string of at most ${MAX_MEMBER_LABEL_LENGTH} characters without control characters`, {
            what
        });
    }
    const result = { label: label };
    const labelTimestamp = optCount(record['labelTimestamp'], `${what}.labelTimestamp`);
    if (labelTimestamp !== undefined) {
        result.labelTimestamp = labelTimestamp;
    }
    // HB-1052 addendum 1: field 3 is an optional bool with
    // presence — an explicit false (hide the badge) is a
    // stated value distinct from absence, and round-trips.
    const showAdminBadge = optBool(record['showAdminBadge'], `${what}.showAdminBadge`);
    if (showAdminBadge !== undefined) {
        result.showAdminBadge = showAdminBadge;
    }
    return result;
};
/** Encode one member label submessage: label (1), labelTimestamp (2), showAdminBadge (3). */
const buildMemberLabelBytes = (input) => {
    const writer = new proto_js_1.ProtoWriter().stringField(1, input.label);
    if (input.labelTimestamp !== undefined) {
        writer.varintField(2, BigInt(input.labelTimestamp));
    }
    if (input.showAdminBadge !== undefined) {
        writer.boolField(3, input.showAdminBadge);
    }
    return writer.finish();
};
/**
 * Parse one member label submessage (HB-1052). The label is
 * capped and control-bearing labels read as malformed
 * (undefined): a label is host-displayed text, so a hostile
 * peer must not smuggle terminal/bidi controls through it.
 * The timestamp is sanitised by fNum's safe-integer domain.
 */
const parseMemberLabel = (bytes) => {
    const fields = (0, proto_js_1.readProtoFields)(bytes);
    const label = fString(fields, 1);
    if (label === undefined || label.length > MAX_MEMBER_LABEL_LENGTH || hasLabelControlChars(label)) {
        return undefined;
    }
    const parsed = { label };
    const labelTimestamp = fNum(fields, 2);
    if (labelTimestamp !== undefined) {
        parsed.labelTimestamp = labelTimestamp;
    }
    const showAdminBadge = fBool(fields, 3);
    if (showAdminBadge !== undefined) {
        parsed.showAdminBadge = showAdminBadge;
    }
    return parsed;
};
const validateForwardedNewsletter = (value) => {
    const info = reqRecord(value, 'forwardedNewsletter');
    const jid = info['newsletterJid'];
    const name = info['newsletterName'];
    if (typeof jid !== 'string' || jid.length === 0 || typeof name !== 'string' || name.length === 0) {
        fail('invalid-forwarded-newsletter', 'forwardedNewsletter needs non-empty newsletterJid and newsletterName strings');
    }
    const result = { newsletterJid: jid, newsletterName: name };
    const serverMessageId = optCount(info['serverMessageId'], 'forwardedNewsletter.serverMessageId');
    if (serverMessageId !== undefined) {
        result.serverMessageId = serverMessageId;
    }
    const contentType = optString(info['contentType'], 'forwardedNewsletter.contentType');
    if (contentType !== undefined) {
        result.contentType = contentType;
    }
    const accessibilityText = optString(info['accessibilityText'], 'forwardedNewsletter.accessibilityText');
    if (accessibilityText !== undefined) {
        result.accessibilityText = accessibilityText;
    }
    const forwardingScore = optCount(info['forwardingScore'], 'forwardedNewsletter.forwardingScore');
    if (forwardingScore !== undefined) {
        result.forwardingScore = forwardingScore;
    }
    return result;
};
/** Cap on status attribution entries one context carries (D-1704-C addendum 2): the list is caller-built, so it takes the rich-collection bound. */
const MAX_STATUS_ATTRIBUTIONS = 64;
/** Highest recorded status attribution type: the schema enum runs 0..8 and the newsletter-status type is 9 (D-1704-C addendum 2). */
const MAX_STATUS_ATTRIBUTION_TYPE = 9;
const STATUS_ATTRIBUTION_KEYS = new Set(['statusAttributions', 'featureEligibilities']);
const STATUS_ATTRIBUTION_ENTRY_KEYS = new Set(['type']);
const FEATURE_ELIGIBILITIES_KEYS = new Set(['canBeReshared']);
const rejectUnknownAttributionKeys = (record, known, what) => {
    let keys = [];
    try {
        keys = Object.keys(record);
    }
    catch {
        fail('invalid-status-attribution', `${what} could not be read`, { what });
    }
    for (const key of keys) {
        if (!known.has(key)) {
            fail('invalid-status-attribution', `${what} received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, { what, key: (0, safe_render_js_1.sliceWellFormed)(key, 512) });
        }
    }
};
/**
 * Validate a caller-supplied channel-status attribution for
 * encoding (D-1704-C addendum 2). Only the recorded facets
 * encode: statusAttributions entries carrying a type inside
 * the recorded enum domain (a safe integer, 0..9) and a
 * featureEligibilities record whose canBeReshared is a
 * boolean. Anything else — an unrecorded key, an out-of-domain
 * type, an attribution naming no facet at all — refuses
 * structured instead of encoding a different attribution
 * than the caller asked for.
 */
const validateChannelStatusAttribution = (value, what) => {
    const record = reqRecord(value, what);
    rejectUnknownAttributionKeys(record, STATUS_ATTRIBUTION_KEYS, what);
    const result = {};
    const attributionsRaw = record['statusAttributions'];
    if (attributionsRaw !== undefined) {
        if (!isArrayValue(attributionsRaw) || attributionsRaw.length === 0) {
            fail('invalid-status-attribution', `${what}.statusAttributions must be a non-empty array when present`, { what });
        }
        checkCollectionCap(attributionsRaw.length, MAX_STATUS_ATTRIBUTIONS, 'invalid-status-attribution', `${what}.statusAttributions`);
        const attributions = [];
        for (const entryRaw of attributionsRaw) {
            const entry = reqRecord(entryRaw, `${what}.statusAttributions[]`);
            rejectUnknownAttributionKeys(entry, STATUS_ATTRIBUTION_ENTRY_KEYS, `${what}.statusAttributions[]`);
            const type = entry['type'];
            if (typeof type !== 'number' || !Number.isSafeInteger(type) || type < 0 || type > MAX_STATUS_ATTRIBUTION_TYPE) {
                fail('invalid-status-attribution', `${what}.statusAttributions[].type must be a safe integer inside the recorded attribution type domain (0..${MAX_STATUS_ATTRIBUTION_TYPE})`, {
                    what
                });
            }
            attributions.push({ type: type });
        }
        result.statusAttributions = attributions;
    }
    const eligibilitiesRaw = record['featureEligibilities'];
    if (eligibilitiesRaw !== undefined) {
        const eligibilities = reqRecord(eligibilitiesRaw, `${what}.featureEligibilities`);
        rejectUnknownAttributionKeys(eligibilities, FEATURE_ELIGIBILITIES_KEYS, `${what}.featureEligibilities`);
        const canBeReshared = eligibilities['canBeReshared'];
        if (canBeReshared !== undefined && typeof canBeReshared !== 'boolean') {
            fail('invalid-status-attribution', `${what}.featureEligibilities.canBeReshared must be a boolean when present`, { what });
        }
        result.featureEligibilities = canBeReshared !== undefined ? { canBeReshared: canBeReshared } : {};
    }
    if (result.statusAttributions === undefined && result.featureEligibilities === undefined) {
        fail('invalid-status-attribution', `${what} must carry statusAttributions or featureEligibilities`, { what });
    }
    return result;
};
/** Encode one status attribution entry: type (1). */
const buildStatusAttributionBytes = (input) => new proto_js_1.ProtoWriter().varintField(1, input.type).finish();
/** Encode the feature eligibilities sub-message: canBeReshared (4), only when stated. */
const buildFeatureEligibilitiesBytes = (input) => {
    const writer = new proto_js_1.ProtoWriter();
    if (input.canBeReshared !== undefined) {
        writer.boolField(4, input.canBeReshared);
    }
    return writer.finish();
};
/**
 * Parse one status attribution entry (D-1704-C addendum 2).
 * A type outside the recorded enum domain reads as malformed
 * (undefined), like a ghost mention: the message itself is
 * sound, only the attribution entry is not.
 */
const parseStatusAttribution = (bytes) => {
    const type = fNum((0, proto_js_1.readProtoFields)(bytes), 1);
    return type !== undefined && type <= MAX_STATUS_ATTRIBUTION_TYPE ? { type } : undefined;
};
/** Parse the feature eligibilities sub-message: canBeReshared (4) surfaces only when stated. */
const parseFeatureEligibilities = (bytes) => {
    const canBeReshared = fBool((0, proto_js_1.readProtoFields)(bytes), 4);
    return canBeReshared !== undefined ? { canBeReshared } : {};
};
/**
 * Group status wire facts (HB-795 addenda 87/89, spec
 * content-catalog.md D-2387-A): ContextInfo field 66 carries
 * the `isGroupStatus` flag on the inner message, Message
 * field 103 carries the group-status wrapper (the
 * future-proof shape: field 1 holds the wrapped message),
 * and the stanza carries an `is_group_status` meta. The
 * message context info (Message field 35) stays OUTSIDE the
 * wrapper. Add-on/protocol shapes are never wrapped — the
 * recorded unwrapped set below travels plain under the
 * meta alone, judged on the effective shape through any
 * forward layers. The recorded set names wire shapes this
 * layer carries as: reaction, pollVote (poll update),
 * secretEncryptedMessage (the encrypted add-on carrier),
 * pin, senderKeyDistribution, and every protocol-message
 * shape (delete, disappearingSetting, limitSharing,
 * memberLabel, statusMention, chatTheme,
 * appStateSyncKeyRequest, sharePhoneNumber). Recorded
 * add-on names with no content kind in this layer
 * (comment/keep-in-chat shapes) have nothing to wrap here.
 */
exports.GROUP_STATUS_WRAPPER_FIELD = 103;
exports.GROUP_STATUS_CONTEXT_FIELD = 66;
const GROUP_STATUS_ADDON_KINDS = new Set([
    'reaction',
    'pollVote',
    'secretEncryptedMessage',
    'pin',
    'senderKeyDistribution',
    'delete',
    'disappearingSetting',
    'limitSharing',
    'memberLabel',
    'statusMention',
    'chatTheme',
    'appStateSyncKeyRequest',
    'sharePhoneNumber'
]);
/**
 * The group status mark on one content value, validated:
 * the inner shape's `groupStatus` facet, or the root facet
 * beside the string (text) slot. A present non-boolean
 * refuses like the context boundary always has.
 */
const groupStatusMarkOf = (content, kind) => {
    const record = content;
    let mark;
    try {
        const slot = record[kind];
        mark =
            typeof slot === 'string'
                ? record['groupStatus']
                : slot !== null && typeof slot === 'object'
                    ? slot['groupStatus']
                    : undefined;
    }
    catch {
        return fail('invalid-group-status', 'the group status mark could not be read (an accessor threw)');
    }
    if (mark === undefined) {
        return false;
    }
    if (typeof mark !== 'boolean') {
        return fail('invalid-group-status', 'groupStatus must be a boolean when present');
    }
    return mark;
};
/**
 * The effective shape and group status mark through any
 * forward layers (HB-795 addendum 89): the add-on verdict
 * and the wrapper decision judge the innermost shape, and
 * a mark at any layer marks the whole value.
 */
const groupStatusShapeOf = (content) => {
    let current = content;
    let marked = false;
    for (let depth = 0; depth <= 32; depth += 1) {
        const kind = (0, exports.contentKindOf)(current);
        if (groupStatusMarkOf(current, kind)) {
            marked = true;
        }
        if (kind !== 'forward') {
            return { kind, marked };
        }
        const inner = current['forward'];
        if (inner === null || typeof inner !== 'object') {
            return { kind, marked };
        }
        current = inner['content'];
        if (current === null || typeof current !== 'object') {
            return { kind: 'forward', marked };
        }
    }
    return { kind: (0, exports.contentKindOf)(current), marked };
};
/** True when the effective shape is a group-status add-on shape that travels unwrapped (HB-795 addendum 89). */
const isGroupStatusAddonKind = (kind) => GROUP_STATUS_ADDON_KINDS.has(kind);
exports.isGroupStatusAddonKind = isGroupStatusAddonKind;
const buildContextInfo = (patch, depth = 0) => {
    // Two recorded context facets carry field NAMES but no recorded
    // field NUMBER anywhere in the tree's sources. Encoding either
    // would mean inventing wire bytes, and dropping either silently
    // would hide a caller-requested facet — so both refuse by name
    // until a number is recorded (catalog entries D-1501-A / D-1506-A).
    // The group status flag is no longer one of them: its field
    // number (66) is recorded (HB-795 addendum 87) and encodes below.
    if (patch.forwardedNewsletter !== undefined) {
        fail('forwarded-newsletter-wire-unrecorded', 'the context field number for the forwarded-channel attribution is not recorded; refusing to invent it');
    }
    if (patch.isSpoiler === true) {
        fail('spoiler-wire-unrecorded', 'the context field number for the media spoiler flag is not recorded; refusing to invent it');
    }
    const writer = new proto_js_1.ProtoWriter();
    let any = false;
    if (patch.quoted !== undefined) {
        const quoted = validateQuoted(patch.quoted);
        writer.stringField(1, quoted.id);
        writer.stringField(2, quoted.sender);
        if (quoted.stub !== undefined) {
            // HB-1055: the stub rides as a preview, never as the
            // quoted message itself — media credentials and
            // interactive actions are stripped before the stub
            // encodes, so quoting a 1:1 media message into a
            // group cannot hand its decryption key and locator
            // to members who never received it.
            const stubBytes = buildQuotedStubProto(quoted.stub, depth + 1);
            if (stubBytes !== undefined) {
                writer.bytesField(3, stubBytes);
            }
        }
        writer.stringField(4, quoted.chat);
        any = true;
    }
    if (patch.mentions !== undefined) {
        for (const mention of patch.mentions) {
            writer.stringField(15, mention);
        }
        any = true;
    }
    if (patch.forwardingScore !== undefined) {
        writer.varintField(21, patch.forwardingScore);
        any = true;
    }
    if (patch.isForwarded === true) {
        writer.boolField(22, true);
        any = true;
    }
    if (patch.featureEligibilities !== undefined) {
        writer.bytesField(49, buildFeatureEligibilitiesBytes(patch.featureEligibilities));
        any = true;
    }
    if (patch.memberLabel !== undefined) {
        writer.bytesField(62, buildMemberLabelBytes(patch.memberLabel));
        any = true;
    }
    if (patch.statusAttributions !== undefined) {
        for (const attribution of patch.statusAttributions) {
            writer.bytesField(65, buildStatusAttributionBytes(attribution));
        }
        any = true;
    }
    if (patch.pairedMediaType !== undefined) {
        writer.varintField(59, patch.pairedMediaType);
        any = true;
    }
    if (patch.isGroupStatus === true) {
        writer.boolField(exports.GROUP_STATUS_CONTEXT_FIELD, true);
        any = true;
    }
    return any ? writer.finish() : undefined;
};
const validatePairedMediaType = (value, what) => {
    if (value !== exports.PAIRED_MEDIA_MOTION_PHOTO_PARENT && value !== exports.PAIRED_MEDIA_MOTION_PHOTO_CHILD) {
        fail('invalid-paired-media', `${what} must be a recorded paired-media type (motion-photo parent ${exports.PAIRED_MEDIA_MOTION_PHOTO_PARENT} or child ${exports.PAIRED_MEDIA_MOTION_PHOTO_CHILD})`, { what });
    }
    return value;
};
const contextPatchOf = (input, extra) => {
    const patch = { ...extra };
    const mentions = optMentions(input['mentions']);
    if (mentions !== undefined) {
        patch.mentions = mentions;
    }
    if (input['quoted'] !== undefined) {
        patch.quoted = validateQuoted(input['quoted']);
    }
    if (input['memberLabel'] !== undefined) {
        patch.memberLabel = validateMemberLabelInput(input['memberLabel'], 'memberLabel');
    }
    if (input['channelStatusAttribution'] !== undefined) {
        const attribution = validateChannelStatusAttribution(input['channelStatusAttribution'], 'channelStatusAttribution');
        if (attribution.statusAttributions !== undefined) {
            patch.statusAttributions = attribution.statusAttributions;
        }
        if (attribution.featureEligibilities !== undefined) {
            patch.featureEligibilities = attribution.featureEligibilities;
        }
    }
    if (input['forwardedNewsletter'] !== undefined) {
        patch.forwardedNewsletter = validateForwardedNewsletter(input['forwardedNewsletter']);
    }
    if (input['pairedMediaType'] !== undefined) {
        patch.pairedMediaType = validatePairedMediaType(input['pairedMediaType'], 'pairedMediaType');
    }
    const spoiler = input['spoiler'];
    if (spoiler !== undefined) {
        if (typeof spoiler !== 'boolean') {
            fail('invalid-spoiler', 'spoiler must be a boolean when present');
        }
        if (spoiler === true) {
            patch.isSpoiler = true;
        }
    }
    const groupStatus = input['groupStatus'];
    if (groupStatus !== undefined) {
        if (typeof groupStatus !== 'boolean') {
            fail('invalid-group-status', 'groupStatus must be a boolean when present');
        }
        if (groupStatus === true) {
            patch.isGroupStatus = true;
        }
    }
    return patch;
};
const withContext = (writer, field, input, extra, depth = 0) => {
    const bytes = buildContextInfo(contextPatchOf(input, extra), depth);
    if (bytes !== undefined) {
        writer.bytesField(field, bytes);
    }
};
const parseContextInfo = (bytes, depth = 0) => {
    if (bytes === undefined) {
        return { present: false };
    }
    const fields = (0, proto_js_1.readProtoFields)(bytes);
    const patch = { present: true };
    // HB-1018 addendum 18: a blank or whitespace-bearing mention
    // is a ghost address the encoder refuses (optMentions); on
    // the parse side it is dropped, never committed as a fact.
    // HB-953 addendum 5: the parse side mirrors the encoder's
    // full mention binding — a group, channel or foreign-domain
    // mention names no user and drops like a blank one, and a
    // repeated mention is one fact, so duplicates neither commit
    // twice nor spend the mentions cap (optMentions dedupes the
    // same way before its cap).
    const mentions = [];
    const seenMentions = new Set();
    for (const entry of fAllBytes(fields, 15)) {
        const mention = new TextDecoder().decode(entry);
        // HB-795 addendum 123 (fix1697): the parse dedupe
        // folds identity spellings like the encoder — a
        // hosted or device twin of a listed user is the
        // same mention, committed once in its canonical
        // spelling.
        const folded = (0, identity_js_1.userIdentityKeyOf)(mention);
        if (mention.length === 0 ||
            /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(mention) ||
            !(0, exports.isDigitUserAddress)(mention) ||
            seenMentions.has(folded)) {
            continue;
        }
        seenMentions.add(folded);
        mentions.push(folded);
        if (mentions.length >= MAX_MENTIONS) {
            break;
        }
    }
    if (mentions.length > 0) {
        patch.mentions = mentions;
    }
    const stanzaId = fString(fields, 1);
    if (stanzaId !== undefined) {
        const quoted = {
            id: stanzaId,
            chat: fString(fields, 4) ?? '',
            sender: fString(fields, 2) ?? ''
        };
        // HB-1018 addendum 21: a quoted key part carrying
        // whitespace/control characters is a ghost reference
        // the encoder refuses (validateQuoted); drop it at
        // parse instead of committing it as a fact.
        // HB-953 addendum 5: the address binding mirrors
        // validateQuoted too — a quoted chat outside the
        // recorded chat domains or a sender that is not a
        // digit user address is the same ghost in domain
        // form, and committing it stored a quote reference
        // to a conversation that does not exist.
        const ghostKey = 
        // HB-982 addendum 137: an overlong quoted id is
        // the same ghost — parseMessageKey empties ids
        // past the cap, and a quoted reference retained
        // at 5.000 characters matched nothing either.
        quoted.id.length > MAX_MESSAGE_KEY_IDENTIFIER_LENGTH ||
            [quoted.id, quoted.chat, quoted.sender].some((part) => part.length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(part)) ||
            !isDigitChatAddress(quoted.chat) ||
            !isDigitAuthorAddress(quoted.sender);
        if (!ghostKey) {
            const stubBytes = fBytes(fields, 3);
            if (stubBytes !== undefined && stubBytes.length > 0) {
                // HB-609 addendum 77: the stub is an optional
                // preview of the quoted message — a stub that
                // fails to parse (truncated bytes, a shape from
                // a newer client) degrades to no stub, never to
                // a lost parent message. The parent was
                // decrypted and core-acked already; failing its
                // parse here dropped a sound message forever.
                // HB-1055: a stub that does parse is stored as
                // a sanitised preview (no media credentials, no
                // interactive actions).
                try {
                    const stub = sanitizeQuotedStub((0, exports.parseMessageProto)(stubBytes, depth + 1).content);
                    if (stub !== undefined) {
                        quoted.stub = stub;
                    }
                }
                catch {
                    // The preview is unreadable; the quote
                    // reference itself stands without it.
                }
            }
            patch.quoted = quoted;
        }
    }
    const score = fNum(fields, 21);
    if (score !== undefined) {
        patch.forwardingScore = score;
    }
    if (fBool(fields, 22) === true) {
        patch.isForwarded = true;
    }
    // HB-1052: ContextInfo field 62 carries the sender's
    // member label. A malformed label drops like a ghost
    // mention — the message itself is sound, only the tag
    // is not. HB-609 addendum 77: a label whose bytes are
    // truncated makes the field reader throw before the
    // shape verdict above can run — that throw degrades
    // the same way instead of failing the parent parse.
    const memberLabelBytes = fBytes(fields, 62);
    if (memberLabelBytes !== undefined) {
        let memberLabel;
        try {
            memberLabel = parseMemberLabel(memberLabelBytes);
        }
        catch {
            memberLabel = undefined;
        }
        if (memberLabel !== undefined) {
            patch.memberLabel = memberLabel;
        }
    }
    // D-1704-C addendum 2: ContextInfo field 49 carries the
    // feature eligibilities and the repeated field 65 the
    // status attributions. Malformed facets degrade like the
    // member label above — an unreadable eligibilities
    // sub-message drops, an attribution entry outside the
    // recorded type domain drops, and the surplus past the
    // encoder's cap drops without spending the parent parse.
    const eligibilitiesBytes = fBytes(fields, 49);
    if (eligibilitiesBytes !== undefined) {
        try {
            patch.featureEligibilities = parseFeatureEligibilities(eligibilitiesBytes);
        }
        catch {
            // The eligibilities facet is unreadable; the
            // message itself stands without it.
        }
    }
    // HB-1049 addendum 3: ContextInfo field 59 carries
    // the paired-media marking. Only the recorded
    // motion-photo pair values surface; any other wire
    // value reads as absent, the malformed-facet
    // discipline above.
    const pairedMediaType = fNum(fields, 59);
    if (pairedMediaType === exports.PAIRED_MEDIA_MOTION_PHOTO_PARENT || pairedMediaType === exports.PAIRED_MEDIA_MOTION_PHOTO_CHILD) {
        patch.pairedMediaType = pairedMediaType;
    }
    // HB-795 addendum 87: ContextInfo field 66 is the group
    // status flag. Only a stated true surfaces, like the
    // forwarded flag above — a false or absent field is no
    // mark, never a fabricated one.
    if (fBool(fields, exports.GROUP_STATUS_CONTEXT_FIELD) === true) {
        patch.isGroupStatus = true;
    }
    const attributions = [];
    for (const entryBytes of fAllBytes(fields, 65)) {
        if (attributions.length >= MAX_STATUS_ATTRIBUTIONS) {
            break;
        }
        let attribution;
        try {
            attribution = parseStatusAttribution(entryBytes);
        }
        catch {
            attribution = undefined;
        }
        if (attribution !== undefined) {
            attributions.push(attribution);
        }
    }
    if (attributions.length > 0) {
        patch.statusAttributions = attributions;
    }
    return patch;
};
const applyContext = (target, patch) => {
    if (patch.isGroupStatus === true) {
        target.groupStatus = true;
    }
    if (patch.mentions !== undefined) {
        target.mentions = patch.mentions;
    }
    if (patch.quoted !== undefined) {
        target.quoted = patch.quoted;
    }
    if (patch.memberLabel !== undefined) {
        target.memberLabel = patch.memberLabel;
    }
    if (patch.pairedMediaType !== undefined) {
        target.pairedMediaType = patch.pairedMediaType;
    }
    if (patch.statusAttributions !== undefined || patch.featureEligibilities !== undefined) {
        target.channelStatusAttribution = {
            ...(patch.statusAttributions !== undefined ? { statusAttributions: patch.statusAttributions } : {}),
            ...(patch.featureEligibilities !== undefined ? { featureEligibilities: patch.featureEligibilities } : {})
        };
    }
    return target;
};
// ---- rich tag card (HB-604) ---------------------------------------------------
/** Local guard: a card never carries more capabilities than this. */
const MAX_RICH_TAG_CARD_CAPS = 64;
/** Recorded default bot address stamped into the card's forward info. */
const RICH_TAG_CARD_DEFAULT_BOT_JID = '0@bot';
/** Caps on the unified-response payload (HB-1066): a JSON document or its gzip form, never an unbounded blob. */
const MAX_UNIFIED_RESPONSE_DATA_CHARS = 1_000_000;
const MAX_UNIFIED_RESPONSE_GZIP_BYTES = 1024 * 1024;
/** Cap on one rich sub-message metadata payload (HB-1066). */
const MAX_RICH_METADATA_BYTES = 256 * 1024;
/** Caps on the bot-metadata text fields (HB-1065/HB-1067/HB-1068). */
const MAX_BOT_DISCLAIMER_CHARS = 4096;
const MAX_BOT_RESPONSE_ID_CHARS = 256;
const MAX_BOT_PROMPT_KEY_CHARS = 256;
const RICH_METADATA_FIELDS = [
    ['gridImage', 2],
    ['image', 4],
    ['code', 5],
    ['table', 6],
    ['dynamic', 7],
    ['latex', 8],
    ['map', 9],
    ['contentItems', 10]
];
/** Validate one unified-response payload for encoding (HB-1066). */
const validateUnifiedResponse = (value, what) => {
    const record = reqRecord(value, what);
    const normalized = {};
    const data = record['data'];
    if (data !== undefined) {
        if (typeof data !== 'string' || data.length === 0 || data.length > MAX_UNIFIED_RESPONSE_DATA_CHARS || (0, safe_render_js_1.hasLoneSurrogate)(data)) {
            fail('invalid-rich', `${what}.data must be a non-empty JSON string within the unified-response cap`, { what });
        }
        try {
            JSON.parse(data);
        }
        catch {
            fail('invalid-rich', `${what}.data must be parseable JSON`, { what });
        }
        normalized.data = data;
    }
    const gzipData = record['gzipData'];
    if (gzipData !== undefined) {
        // HB-1004 addendum 372 (fix1584): the bytes probe is
        // the guarded isBytesValue — a revoked proxy made
        // the bare instanceof throw raw instead of taking
        // this invalid-rich verdict.
        if (!isBytesValue(gzipData) || trueByteLength(gzipData) === 0 || trueByteLength(gzipData) > MAX_UNIFIED_RESPONSE_GZIP_BYTES) {
            fail('invalid-rich', `${what}.gzipData must be non-empty bytes within the unified-response cap`, { what });
        }
        normalized.gzipData = new Uint8Array(gzipData);
    }
    if (normalized.data === undefined && normalized.gzipData === undefined) {
        fail('invalid-rich', `${what} needs a data or gzipData payload`, { what });
    }
    return normalized;
};
const buildUnifiedResponseBytes = (unified) => {
    const writer = new proto_js_1.ProtoWriter();
    if (unified.data !== undefined) {
        writer.stringField(1, unified.data);
    }
    if (unified.gzipData !== undefined) {
        writer.bytesField(2, unified.gzipData);
    }
    return writer.finish();
};
/** Parse one unified-response payload; an out-of-domain field reads as absent (HB-1066). */
const parseUnifiedResponse = (bytes) => {
    const fields = (0, proto_js_1.readProtoFields)(bytes);
    const parsed = {};
    const data = fString(fields, 1);
    if (data !== undefined && data.length > 0 && data.length <= MAX_UNIFIED_RESPONSE_DATA_CHARS && !(0, safe_render_js_1.hasLoneSurrogate)(data)) {
        parsed.data = data;
    }
    const gzipData = fBytes(fields, 2);
    if (gzipData !== undefined && trueByteLength(gzipData) > 0 && trueByteLength(gzipData) <= MAX_UNIFIED_RESPONSE_GZIP_BYTES) {
        parsed.gzipData = gzipData;
    }
    return parsed.data === undefined && parsed.gzipData === undefined ? undefined : parsed;
};
/** Validate one rich sub-message's metadata payloads for encoding (HB-1066). */
const validateRichMetadata = (sub, what) => {
    const metadata = {};
    for (const [key] of RICH_METADATA_FIELDS) {
        const value = sub[key];
        if (value === undefined) {
            continue;
        }
        if (!(value instanceof Uint8Array) || trueByteLength(value) === 0 || trueByteLength(value) > MAX_RICH_METADATA_BYTES) {
            fail('invalid-rich', `${what}.${key} must be non-empty bytes within the rich metadata cap`, { what });
        }
        metadata[key] = new Uint8Array(value);
    }
    return metadata;
};
const buildRichSubmessageBytes = (sub) => {
    const writer = new proto_js_1.ProtoWriter().varintField(1, sub.messageType ?? 2);
    for (const [key, field] of RICH_METADATA_FIELDS) {
        const value = sub[key];
        if (value !== undefined) {
            writer.bytesField(field, value);
        }
    }
    if (sub.messageText !== undefined) {
        writer.stringField(3, sub.messageText);
    }
    return writer.finish();
};
/** Parse one rich sub-message, metadata included; an out-of-domain metadata payload reads as absent (HB-1066). */
const parseRichSubmessage = (bytes) => {
    const fields = (0, proto_js_1.readProtoFields)(bytes);
    const entry = {};
    const type = fNum(fields, 1);
    if (type !== undefined) {
        entry.messageType = type;
    }
    const text = fString(fields, 3);
    // HB-609 addendum 78: a present-but-empty text field is
    // the ghost spelling the encoder refuses — it names no
    // text, so the entry carries none (a metadata payload
    // beside it stays sound on its own).
    if (text !== undefined && text.length > 0) {
        entry.messageText = text;
    }
    for (const [key, field] of RICH_METADATA_FIELDS) {
        const value = fBytes(fields, field);
        if (value !== undefined && trueByteLength(value) > 0 && trueByteLength(value) <= MAX_RICH_METADATA_BYTES) {
            entry[key] = value;
        }
    }
    return entry;
};
/** A rich sub-message is sound when it carries a type, a text, or a metadata payload (HB-1066). */
const isSoundRichSubmessage = (sub) => sub.messageType !== undefined ||
    (sub.messageText !== undefined && sub.messageText.length > 0) ||
    RICH_METADATA_FIELDS.some(([key]) => sub[key] !== undefined);
/**
 * Recorded rich sub-message type values (HB-1075): the
 * catalog records TEXT 2 and CODE 5 (its golden vector);
 * the table/latex/image sub-message type values are not
 * recorded, so their builders below take the type from
 * the caller instead of inventing one. The donor's typed
 * inner shapes (tokenized code, table rows, latex source,
 * reelItem, carousel) stay deferred until byte-verified
 * vectors exist — HB-1075's own adoption condition — and
 * what is allocated here is the recorded-bytes sub-message
 * surface for code/table/latex/inlineImage with parity
 * vectors in the catalog.
 */
exports.RICH_SUBMESSAGE_TYPE = Object.freeze({ TEXT: 2, CODE: 5 });
const validateRecordedRichBytes = (value, what) => {
    if (!(value instanceof Uint8Array) || trueByteLength(value) === 0 || trueByteLength(value) > MAX_RICH_METADATA_BYTES) {
        fail('invalid-rich', `${what} must be non-empty recorded sub-message bytes within the rich metadata cap`, { what });
    }
    // Recorded bytes are a sub-message: well-formed
    // protobuf is the one verdict this layer can honestly
    // apply without inventing the inner shape.
    try {
        (0, proto_js_1.readProtoFields)(value);
    }
    catch {
        fail('invalid-rich', `${what} must be a well-formed recorded sub-message`, { what });
    }
    return new Uint8Array(value);
};
const validateRichSubmessageType = (value, what) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 0x7fffffff) {
        fail('invalid-rich', `${what} must be a recorded sub-message type value`, { what });
    }
    return value;
};
/** Build a code sub-message from its recorded bytes (HB-1075; type 5 is the catalog-recorded value). */
const richCodeSubmessage = (recordedBytes) => ({
    messageType: exports.RICH_SUBMESSAGE_TYPE.CODE,
    code: validateRecordedRichBytes(recordedBytes, 'rich code sub-message')
});
exports.richCodeSubmessage = richCodeSubmessage;
/** Build a table sub-message from its recorded bytes (HB-1075); the type value is caller-recorded. */
const richTableSubmessage = (recordedBytes, messageType) => ({
    messageType: validateRichSubmessageType(messageType, 'rich table sub-message type'),
    table: validateRecordedRichBytes(recordedBytes, 'rich table sub-message')
});
exports.richTableSubmessage = richTableSubmessage;
/** Build a latex sub-message from its recorded bytes (HB-1075); the type value is caller-recorded. */
const richLatexSubmessage = (recordedBytes, messageType) => ({
    messageType: validateRichSubmessageType(messageType, 'rich latex sub-message type'),
    latex: validateRecordedRichBytes(recordedBytes, 'rich latex sub-message')
});
exports.richLatexSubmessage = richLatexSubmessage;
/** Build an inline-image sub-message from its recorded bytes (HB-1075; rides the recorded image field 4). */
const richInlineImageSubmessage = (recordedBytes, messageType) => ({
    messageType: validateRichSubmessageType(messageType, 'rich inline-image sub-message type'),
    image: validateRecordedRichBytes(recordedBytes, 'rich inline-image sub-message')
});
exports.richInlineImageSubmessage = richInlineImageSubmessage;
const normalizeRichTagCardCap = (cap, index) => {
    if (typeof cap === 'number') {
        if (!Number.isInteger(cap) || cap < 0 || cap > 0x7fffffff) {
            fail('invalid-rich-tag-card', `richTagCard.caps[${index}] must be a non-negative integer within the enum range`, { index });
        }
        return cap;
    }
    if (typeof cap === 'string' && Object.prototype.hasOwnProperty.call(BOT_CAPABILITY_TYPES_INTERNAL, cap)) {
        return BOT_CAPABILITY_TYPES_INTERNAL[cap];
    }
    // An unknown capability name is a build error, never a silent drop.
    return fail('invalid-rich-tag-card', `richTagCard.caps[${index}] is not a recorded bot capability name or number`, { index });
};
const validateRichTagCardInput = (value) => {
    const record = reqRecord(value, 'richTagCard');
    const subsRaw = record['submessages'];
    let submessages;
    if (isArrayValue(subsRaw) && subsRaw.length > 0) {
        submessages = subsRaw.map((entry, index) => {
            const sub = reqRecord(entry, `richTagCard.submessages[${index}]`);
            const typeRaw = sub['messageType'];
            const textRaw = sub['messageText'];
            if (typeRaw !== undefined && (!Number.isInteger(typeRaw) || typeRaw < 0)) {
                fail('invalid-rich-tag-card', `richTagCard.submessages[${index}].messageType must be a non-negative integer`, { index });
            }
            if (textRaw !== undefined && typeof textRaw !== 'string') {
                fail('invalid-rich-tag-card', `richTagCard.submessages[${index}].messageText must be a string`, { index });
            }
            const metadata = validateRichMetadata(sub, `richTagCard.submessages[${index}]`);
            if (typeRaw === undefined && textRaw === undefined && Object.keys(metadata).length === 0) {
                fail('invalid-rich-tag-card', `richTagCard.submessages[${index}] carries neither a type, a text, nor metadata`, { index });
            }
            const normalized = { messageType: typeRaw ?? 2, ...metadata };
            if (textRaw !== undefined) {
                normalized.messageText = textRaw;
            }
            return normalized;
        });
    }
    else {
        const text = record['text'];
        if (typeof text !== 'string' || text.length === 0) {
            fail('invalid-rich-tag-card', 'richTagCard needs a non-empty text or a non-empty submessages array');
        }
        submessages = [{ messageType: 2, messageText: text }];
    }
    if (submessages.length > MAX_RICH_SUBMESSAGES) {
        fail('invalid-rich-tag-card', `richTagCard carries at most ${MAX_RICH_SUBMESSAGES} sub-messages, got ${submessages.length}`, {
            count: submessages.length
        });
    }
    const normalized = { submessages, botJid: RICH_TAG_CARD_DEFAULT_BOT_JID };
    const modelNameOverride = record['modelNameOverride'];
    if (modelNameOverride !== undefined) {
        if (typeof modelNameOverride !== 'string' || modelNameOverride.length === 0) {
            fail('invalid-rich-tag-card', 'richTagCard.modelNameOverride must be a non-empty string');
        }
        normalized.modelNameOverride = modelNameOverride;
    }
    const invokerJid = record['invokerJid'];
    if (invokerJid !== undefined) {
        if (typeof invokerJid !== 'string' || !invokerJid.includes('@')) {
            fail('invalid-rich-tag-card', 'richTagCard.invokerJid must be an address string');
        }
        normalized.invokerJid = invokerJid;
    }
    const capsRaw = record['caps'];
    if (capsRaw !== undefined) {
        if (!isArrayValue(capsRaw)) {
            fail('invalid-rich-tag-card', 'richTagCard.caps must be an array of capability names or numbers');
        }
        const capsList = capsRaw;
        if (capsList.length > MAX_RICH_TAG_CARD_CAPS) {
            fail('invalid-rich-tag-card', `richTagCard.caps carries at most ${MAX_RICH_TAG_CARD_CAPS} entries, got ${capsList.length}`, {
                count: capsList.length
            });
        }
        normalized.caps = capsList.map((cap, index) => normalizeRichTagCardCap(cap, index));
    }
    const botJid = record['botJid'];
    if (botJid !== undefined) {
        if (typeof botJid !== 'string' || !botJid.includes('@')) {
            fail('invalid-rich-tag-card', 'richTagCard.botJid must be an address string');
        }
        normalized.botJid = botJid;
    }
    // HB-1067: the bot-metadata disclaimer (field 11) is
    // stamped even when empty by the recorded envelope,
    // so the empty string is a stated value here, not a
    // missing one.
    const messageDisclaimerText = record['messageDisclaimerText'];
    if (messageDisclaimerText !== undefined) {
        if (typeof messageDisclaimerText !== 'string' || messageDisclaimerText.length > MAX_BOT_DISCLAIMER_CHARS || (0, safe_render_js_1.hasLoneSurrogate)(messageDisclaimerText)) {
            fail('invalid-rich-tag-card', 'richTagCard.messageDisclaimerText must be a string within the disclaimer cap');
        }
        normalized.messageDisclaimerText = messageDisclaimerText;
    }
    const botResponseId = record['botResponseId'];
    if (botResponseId !== undefined) {
        if (typeof botResponseId !== 'string' ||
            botResponseId.length === 0 ||
            botResponseId.length > MAX_BOT_RESPONSE_ID_CHARS ||
            KEY_IDENTIFIER_MALFORMED.test(botResponseId)) {
            fail('invalid-rich-tag-card', 'richTagCard.botResponseId must be a non-empty identifier string');
        }
        normalized.botResponseId = botResponseId;
    }
    const promptKey = record['promptKey'];
    if (promptKey !== undefined) {
        if (typeof promptKey !== 'string' ||
            promptKey.length === 0 ||
            promptKey.length > MAX_BOT_PROMPT_KEY_CHARS ||
            KEY_IDENTIFIER_MALFORMED.test(promptKey)) {
            fail('invalid-rich-tag-card', 'richTagCard.promptKey must be a non-empty identifier string');
        }
        normalized.promptKey = promptKey;
    }
    if (record['unifiedResponse'] !== undefined) {
        normalized.unifiedResponse = validateUnifiedResponse(record['unifiedResponse'], 'richTagCard.unifiedResponse');
    }
    return normalized;
};
/**
 * The card's bot metadata (message context info field 7): invoker
 * (field 5), model metadata (field 10, name override at field 3), and
 * capability metadata (field 13, capabilities packed at field 1 —
 * the packed form is what the recorded encoder emits). Empty when the
 * card carries no tag fields; the caller still writes the field,
 * because the envelope always carries a bot metadata entry.
 */
const buildBotMetadataBytes = (card) => {
    const writer = new proto_js_1.ProtoWriter();
    if (card.invokerJid !== undefined) {
        writer.stringField(5, card.invokerJid);
    }
    if (card.modelNameOverride !== undefined) {
        writer.bytesField(10, new proto_js_1.ProtoWriter().stringField(3, card.modelNameOverride).finish());
    }
    // HB-1067: disclaimer text (field 11) and response
    // id (field 26) ride the same metadata.
    if (card.messageDisclaimerText !== undefined) {
        writer.stringField(11, card.messageDisclaimerText);
    }
    if (card.caps !== undefined) {
        const packed = joinBytes(card.caps.map((cap) => varintChunk(cap)));
        writer.bytesField(13, new proto_js_1.ProtoWriter().bytesField(1, packed).finish());
    }
    if (card.botResponseId !== undefined) {
        writer.stringField(26, card.botResponseId);
    }
    // HB-1065/HB-1068: prompt template metadata (field
    // 47) carries the prompt key at its field 1.
    if (card.promptKey !== undefined) {
        writer.bytesField(47, new proto_js_1.ProtoWriter().stringField(1, card.promptKey).finish());
    }
    return writer.finish();
};
/** Parse the card's bot metadata back into tag fields (capabilities return as numbers). */
const parseBotMetadata = (bytes) => {
    const fields = (0, proto_js_1.readProtoFields)(bytes);
    const parsed = {};
    const invokerJid = fString(fields, 5);
    if (invokerJid !== undefined) {
        parsed.invokerJid = invokerJid;
    }
    const modelBytes = fBytes(fields, 10);
    if (modelBytes !== undefined) {
        const modelNameOverride = fString((0, proto_js_1.readProtoFields)(modelBytes), 3);
        if (modelNameOverride !== undefined) {
            parsed.modelNameOverride = modelNameOverride;
        }
    }
    // HB-1067: disclaimer (11) and response id (26)
    // parse under the same domain the encoder takes —
    // out-of-domain reads as absent.
    const messageDisclaimerText = fString(fields, 11);
    if (messageDisclaimerText !== undefined && messageDisclaimerText.length <= MAX_BOT_DISCLAIMER_CHARS && !(0, safe_render_js_1.hasLoneSurrogate)(messageDisclaimerText)) {
        parsed.messageDisclaimerText = messageDisclaimerText;
    }
    const botResponseId = fString(fields, 26);
    if (botResponseId !== undefined &&
        botResponseId.length > 0 &&
        botResponseId.length <= MAX_BOT_RESPONSE_ID_CHARS &&
        !KEY_IDENTIFIER_MALFORMED.test(botResponseId)) {
        parsed.botResponseId = botResponseId;
    }
    // HB-1065/HB-1068: prompt template metadata (47)
    // carries the prompt key at its field 1.
    const promptTemplateBytes = fBytes(fields, 47);
    if (promptTemplateBytes !== undefined) {
        const promptKey = fString((0, proto_js_1.readProtoFields)(promptTemplateBytes), 1);
        if (promptKey !== undefined && promptKey.length > 0 && promptKey.length <= MAX_BOT_PROMPT_KEY_CHARS && !KEY_IDENTIFIER_MALFORMED.test(promptKey)) {
            parsed.promptKey = promptKey;
        }
    }
    const capabilityBytes = fBytes(fields, 13);
    if (capabilityBytes !== undefined) {
        // HB-1022 addendum 3: a capability is an enum-range
        // integer (0..0x7fffffff, the encoder's domain) —
        // a wire value outside it reads as absent, the
        // fNum discipline, instead of committing a cap no
        // relay can re-encode. Packed values decode with
        // BigInt under the kernel's 10-byte varint cap:
        // 32-bit shift arithmetic wrapped a 2^35 value
        // into a plausible 8 and turned 2^32-1 into -1.
        // HB-982 addendum 182: the committed list takes
        // the encoder's cap — decoding stops at the cap
        // instead of materialising one entry per packed
        // byte up to the whole-proto bound.
        const caps = [];
        const pushCap = (value) => {
            if (value >= 0n && value <= 0x7fffffffn && caps.length < MAX_RICH_TAG_CARD_CAPS) {
                caps.push(Number(value));
            }
        };
        for (const entry of (0, proto_js_1.readProtoFields)(capabilityBytes)) {
            if (caps.length >= MAX_RICH_TAG_CARD_CAPS) {
                break;
            }
            if (entry.field !== 1) {
                continue;
            }
            if (entry.varint !== undefined) {
                pushCap(entry.varint);
            }
            else if (entry.bytes !== undefined) {
                // Packed varints: decode the byte stream value by value.
                let offset = 0;
                while (offset < entry.bytes.length && caps.length < MAX_RICH_TAG_CARD_CAPS) {
                    let value = 0n;
                    let shift = 0n;
                    let terminated = false;
                    for (let read = 0; read < 10 && offset < entry.bytes.length; read++) {
                        const byte = entry.bytes[offset];
                        offset += 1;
                        value |= BigInt(byte & 0x7f) << shift;
                        if ((byte & 0x80) === 0) {
                            terminated = true;
                            break;
                        }
                        shift += 7n;
                    }
                    if (!terminated) {
                        // A truncated or overlong packed
                        // varint names no capability —
                        // the remainder reads as absent
                        // rather than a partial value.
                        break;
                    }
                    pushCap(value);
                }
            }
        }
        parsed.caps = caps;
    }
    return parsed;
};
const buildMessageKey = (value, what) => {
    const key = reqRecord(value, what);
    const chat = key['chat'];
    const id = key['id'];
    // HB-1018 add. 5: as in validateQuoted, whitespace in a key
    // part is a ghost address/id, not a key — the length-only
    // guard encoded it verbatim.
    // HB-982 addendum 137: the id takes the identifier cap
    // on encode too — past it the key names no target this
    // tree's own parser would keep.
    if (typeof chat !== 'string' || chat.length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(chat) || typeof id !== 'string' || id.length === 0 || id.length > MAX_MESSAGE_KEY_IDENTIFIER_LENGTH || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(id)) {
        fail('invalid-message-key', `${what} needs a complete key: non-empty chat and id strings without whitespace`, { what });
    }
    // HB-953 addendum 1: the key's chat is a chat address — a
    // foreign-domain value encoded a reaction/edit/delete key
    // no peer could ever match to a real message.
    if (!isDigitChatAddress(chat)) {
        fail('invalid-message-key', `${what} needs a known chat address`, { what });
    }
    const writer = new proto_js_1.ProtoWriter().stringField(1, chat);
    if (key['fromMe'] !== undefined) {
        writer.boolField(2, optBool(key['fromMe'], `${what}.fromMe`));
    }
    writer.stringField(3, id);
    const participant = optString(key['participant'], `${what}.participant`);
    if (participant !== undefined) {
        if (participant.length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(participant)) {
            fail('invalid-message-key', `${what}.participant must be a non-empty address string without whitespace`, { what });
        }
        // HB-953 addendum 1: a key participant is the message
        // author — a user address, never a channel or group.
        if (!isDigitAuthorAddress(participant)) {
            fail('invalid-message-key', `${what}.participant must be a user address`, { what });
        }
        writer.stringField(4, participant);
    }
    return writer.finish();
};
/**
 * The parse side of the identifier cap: a key id past it
 * names no bound target, so the parse answers the empty
 * id every key gate already treats as unknown — instead
 * of emitting a 200.000-character id verbatim to the
 * service bus, retaining it in the committed record, and
 * handing it to host store lookups. The chat and
 * participant identifiers take the same cap: an overlong
 * one is no address a gate could bind.
 */
/**
 * Key-identifier hygiene (HB-1034 addendum 3): the same
 * whitespace/control/bidi refusal the builder applies —
 * an id carrying any of it names no message a host
 * could match, and a bidi-bearing id is a display
 * spoofing vector in host UIs. The parse side answers
 * the empty id for a malformed one, exactly as for an
 * overlong one.
 */
const KEY_IDENTIFIER_MALFORMED = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const parseMessageKey = (bytes) => {
    const fields = (0, proto_js_1.readProtoFields)(bytes);
    const rawChat = fString(fields, 1) ?? '';
    const rawId = fString(fields, 3) ?? '';
    const key = {
        chat: rawChat.length <= MAX_MESSAGE_KEY_IDENTIFIER_LENGTH && !KEY_IDENTIFIER_MALFORMED.test(rawChat) ? rawChat : '',
        id: rawId.length <= MAX_MESSAGE_KEY_IDENTIFIER_LENGTH && !KEY_IDENTIFIER_MALFORMED.test(rawId) ? rawId : ''
    };
    const fromMe = fBool(fields, 2);
    if (fromMe !== undefined) {
        key.fromMe = fromMe;
    }
    const participant = fString(fields, 4);
    if (participant !== undefined) {
        // HB-1034 addendum 2: a stated participant that is
        // malformed or overlong names no author — the parse
        // answers the empty participant every author gate
        // refuses, instead of dropping the field into an
        // absent participant the gates wave through.
        key.participant =
            participant.length <= MAX_MESSAGE_KEY_IDENTIFIER_LENGTH && !KEY_IDENTIFIER_MALFORMED.test(participant) ? participant : '';
    }
    return key;
};
/**
 * Whether a parsed key clears the encoder's own bar
 * (HB-609 addendum 138, fix1429): buildMessageKey
 * refuses an empty chat or id, a chat outside the
 * digit chat addresses, and a participant that is
 * not a digit author address (the empty participant
 * parseMessageKey answers for a malformed one
 * included). A key-bearing shape whose key falls
 * short is a ghost the parse must refuse, not a
 * record the relay later rejects.
 */
const isCompleteMessageKey = (key) => key.chat.length > 0 &&
    key.id.length > 0 &&
    isDigitChatAddress(key.chat) &&
    (key.participant === undefined || isDigitAuthorAddress(key.participant));
// ---- message association + uncounted associated lists (HB-1049 addenda 1-2) ----
/**
 * Recorded MessageAssociation.AssociationType values
 * (HB-1049 addendum 1): the ledger verifies three named
 * anchors — STICKER_ANNOTATION 11, MOTION_PHOTO 12,
 * POLL_ADD_OPTION 20 — and the paired-media facet's type
 * 24, whose name the ledger does not record. The table
 * carries only the named anchors; a caller may also pass
 * a raw non-negative enum value, exactly as the recorded
 * donor surface validates names against its table.
 */
// Frozen copy pattern (HB-988): the builder consults the
// private table; mutating the export must not retarget a
// name's wire value process-wide.
const MESSAGE_ASSOCIATION_TYPES_INTERNAL = {
    STICKER_ANNOTATION: 11,
    MOTION_PHOTO: 12,
    POLL_ADD_OPTION: 20,
    // HB-1049 addendum 3: the paired-media type 24 is
    // named ORIGINAL_IMAGE_DUAL_UPLOAD in the recorded
    // schema table (values 0-24).
    ORIGINAL_IMAGE_DUAL_UPLOAD: 24
};
exports.MESSAGE_ASSOCIATION_TYPES = Object.freeze({ ...MESSAGE_ASSOCIATION_TYPES_INTERNAL });
/** The paired-media association type the HB-1049 parent facet records (unnamed in the ledger). */
exports.PAIRED_MEDIA_ASSOCIATION_TYPE = 24;
/** Recorded PairedMediaType values (ContextInfo field 59, HB-1049 addendum 3). */
exports.PAIRED_MEDIA_MOTION_PHOTO_PARENT = 5;
exports.PAIRED_MEDIA_MOTION_PHOTO_CHILD = 6;
const normalizeAssociationType = (value, what) => {
    if (typeof value === 'number') {
        if (!Number.isSafeInteger(value) || value < 0 || value > 0x7fffffff) {
            fail('invalid-association', `${what} must be a non-negative enum value within range`, { what });
        }
        return value;
    }
    if (typeof value === 'string' && Object.prototype.hasOwnProperty.call(MESSAGE_ASSOCIATION_TYPES_INTERNAL, value)) {
        return MESSAGE_ASSOCIATION_TYPES_INTERNAL[value];
    }
    return fail('invalid-association', `${what} must be a recorded association type name or a raw enum value`, { what });
};
/**
 * Validate one generic message association (HB-1049
 * addendum 1): the type resolves through the recorded
 * table, the parent key takes the full message-key
 * verdict, and an association naming an album parent is
 * refused — the recorded surface rejects the
 * albumParentKey conflict instead of letting two parent
 * mechanisms claim one child.
 */
const validateMessageAssociation = (input, content) => {
    const record = reqRecord(input, 'messageAssociation');
    // fix2497 (HB-1049 addendum 4): a lawful association
    // carrying the definitive failure fields at the input,
    // parent-key or content layer is a read marked failed,
    // not an association to validate (the live-photo
    // pairing rides this same judgement for its parent).
    if (hasDefinitiveFailureFields(record) || hasDefinitiveFailureFields(record['parent']) || (content !== undefined && hasDefinitiveFailureFields(content))) {
        fail('invalid-association', 'messageAssociation material must not carry definitive failure fields', { what: 'messageAssociation' });
    }
    const associationType = normalizeAssociationType(record['type'], 'messageAssociation.type');
    // Reuse the key encoder's verdict without keeping its
    // bytes: the record surface is what this layer can
    // honestly allocate (see buildMessageProto).
    buildMessageKey(record['parent'], 'messageAssociation.parent');
    const messageIndex = optCount(record['messageIndex'], 'messageAssociation.messageIndex');
    const parent = record['parent'];
    if (content !== undefined && typeof content === 'object' && content !== null && 'album' in content) {
        fail('invalid-association', 'a message association cannot name an album parent; album membership is its own parent mechanism', {});
    }
    return {
        associationType,
        parentMessageKey: {
            chat: parent.chat,
            id: parent.id,
            ...(parent.fromMe !== undefined ? { fromMe: parent.fromMe } : {}),
            ...(parent.participant !== undefined ? { participant: parent.participant } : {})
        },
        ...(messageIndex !== undefined ? { messageIndex } : {})
    };
};
exports.validateMessageAssociation = validateMessageAssociation;
/**
 * Encode one message association (HB-1049 addendum 3):
 * MessageAssociation { associationType (1),
 * parentMessageKey (2), messageIndex (3) }, carried at
 * MessageContextInfo field 10. The field numbers are
 * recorded in spec/content-catalog.md from the donor
 * schema, corroborated by the recorded tag values.
 */
const buildMessageAssociationBytes = (record) => {
    const writer = new proto_js_1.ProtoWriter()
        .varintField(1, record.associationType)
        .bytesField(2, buildMessageKey(record.parentMessageKey, 'messageAssociation.parent'));
    if (record.messageIndex !== undefined) {
        writer.varintField(3, BigInt(record.messageIndex));
    }
    return writer.finish();
};
/**
 * Parse one message association submessage (HB-1049
 * addendum 3). A malformed association reads as absent,
 * never a throw on wire data: the type takes the
 * recorded enum domain, the parent key must name a
 * complete key, and the index takes the count domain.
 */
const parseMessageAssociationBytes = (bytes) => {
    let fields;
    try {
        fields = (0, proto_js_1.readProtoFields)(bytes);
    }
    catch {
        return undefined;
    }
    const associationType = fNum(fields, 1);
    if (associationType === undefined || associationType > 0x7fffffff) {
        return undefined;
    }
    const parentBytes = fBytes(fields, 2);
    if (parentBytes === undefined) {
        return undefined;
    }
    let parent;
    try {
        parent = parseMessageKey(parentBytes);
    }
    catch {
        return undefined;
    }
    // HB-609 addendum 151 (fix1744): the association's
    // parent key takes the complete-key judgement — a
    // malformed participant used to ride through unchecked.
    if (!isCompleteMessageKey(parent)) {
        return undefined;
    }
    const record = { associationType, parentMessageKey: parent };
    const messageIndex = fNum(fields, 3);
    if (messageIndex !== undefined) {
        record.messageIndex = messageIndex;
    }
    return record;
};
/**
 * Parse a decoded record's messageContextInfo.messageAssociation
 * (HB-1049 addendum 1). Record-level, like the envelope
 * facets whose byte field numbers this tree does not
 * record: a malformed association reads as absent, never
 * a throw on wire data.
 */
const parseMessageAssociationRecord = (record) => {
    if (!isRecord(record)) {
        return undefined;
    }
    const contextInfo = record['messageContextInfo'];
    if (!isRecord(contextInfo)) {
        return undefined;
    }
    const association = contextInfo['messageAssociation'];
    if (!isRecord(association)) {
        return undefined;
    }
    const associationRecord = association;
    const type = associationRecord['associationType'];
    if (typeof type !== 'number' || !Number.isSafeInteger(type) || type < 0 || type > 0x7fffffff) {
        return undefined;
    }
    const parentRaw = associationRecord['parentMessageKey'];
    if (!isRecord(parentRaw)) {
        return undefined;
    }
    const parentRecord = parentRaw;
    const chat = parentRecord['remoteJid'] ?? parentRecord['chat'];
    const id = parentRecord['id'];
    if (typeof chat !== 'string' || chat.length === 0 || typeof id !== 'string' || id.length === 0) {
        return undefined;
    }
    const parent = { chat: chat, id: id };
    if (typeof parentRecord['fromMe'] === 'boolean') {
        parent.fromMe = parentRecord['fromMe'];
    }
    if (typeof parentRecord['participant'] === 'string' && parentRecord['participant'].length > 0) {
        parent.participant = parentRecord['participant'];
    }
    const recordResult = { associationType: type, parentMessageKey: parent };
    const messageIndex = associationRecord['messageIndex'];
    if (typeof messageIndex === 'number' && Number.isSafeInteger(messageIndex) && messageIndex >= 0) {
        recordResult.messageIndex = messageIndex;
    }
    return recordResult;
};
exports.parseMessageAssociationRecord = parseMessageAssociationRecord;
/** Largest presentation offset a live-photo pairing may record (one hour of motion segment headroom). */
const MAX_MOTION_PHOTO_OFFSET_MS = 3_600_000;
/**
 * Build the live-photo pairing for a cover parent
 * (HB-1049 addendum 1): the native form sends the cover
 * image as parent and the video as a MOTION_PHOTO child
 * associated to it. The motion_jpeg container form (XMP
 * APP1 segment plus appended MP4) records segment names
 * only in the ledger — its packet bytes are not recorded,
 * so this layer allocates the pairing surface and the
 * catalog states the container bound.
 */
const buildLivePhotoPairing = (parent, motionPhotoPresentationOffsetMs) => {
    const association = (0, exports.validateMessageAssociation)({ type: 'MOTION_PHOTO', parent });
    if (motionPhotoPresentationOffsetMs !== undefined &&
        (typeof motionPhotoPresentationOffsetMs !== 'number' ||
            !Number.isSafeInteger(motionPhotoPresentationOffsetMs) ||
            motionPhotoPresentationOffsetMs < 0 ||
            motionPhotoPresentationOffsetMs > MAX_MOTION_PHOTO_OFFSET_MS)) {
        fail('invalid-association', 'motionPhotoPresentationOffsetMs must be a safe integer within the offset cap when supplied', {});
    }
    return {
        association,
        ...(motionPhotoPresentationOffsetMs !== undefined ? { motionPhotoPresentationOffsetMs } : {})
    };
};
exports.buildLivePhotoPairing = buildLivePhotoPairing;
/** Local v3 bounds for one uncounted associated list (invariant A: the wire carries no count, the surface still caps). */
exports.MAX_UNCOUNTED_ASSOCIATED_ENTRIES = 512;
const MAX_UNCOUNTED_ENTRY_BYTES = 1024 * 1024;
const validateUnCountedEntry = (value, what) => {
    const record = reqRecord(value, what);
    // fix2498 (HB-1049 addendum 5) / fix2499 (addendum 6):
    // a lawful entry or key record carrying the definitive
    // failure fields is a read marked failed, not an entry
    // to encode — uncountedEntryFromContent's key takes
    // this same judgement.
    if (hasDefinitiveFailureFields(record) || hasDefinitiveFailureFields(record['key'])) {
        fail('invalid-uncounted-list', `${what} must not carry definitive failure fields`, { what });
    }
    buildMessageKey(record['key'], `${what}.key`);
    const key = record['key'];
    const entry = {
        key: {
            chat: key.chat,
            id: key.id,
            ...(key.fromMe !== undefined ? { fromMe: key.fromMe } : {}),
            ...(key.participant !== undefined ? { participant: key.participant } : {})
        }
    };
    const messageBytes = record['messageBytes'];
    if (messageBytes !== undefined) {
        if (hasDefinitiveFailureFields(messageBytes) || !isBytesValue(messageBytes) || trueByteLength(messageBytes) === 0 || trueByteLength(messageBytes) > MAX_UNCOUNTED_ENTRY_BYTES) {
            fail('invalid-uncounted-list', `${what}.messageBytes must be non-empty bytes within the entry cap`, { what });
        }
        // The recorded bytes must be a well-formed message:
        // the shared parser is the verdict, so a relay of
        // this entry can never carry bytes generate refuses.
        try {
            (0, exports.parseMessageProto)(messageBytes);
        }
        catch {
            fail('invalid-uncounted-list', `${what}.messageBytes must be a well-formed message proto`, { what });
        }
        entry.messageBytes = new Uint8Array(messageBytes);
    }
    const timestamp = record['messageTimestamp'];
    if (timestamp !== undefined) {
        if (typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) || timestamp < 0) {
            fail('invalid-uncounted-list', `${what}.messageTimestamp must be a non-negative safe integer when supplied`, { what });
        }
        entry.messageTimestamp = timestamp;
    }
    const status = record['status'];
    if (status !== undefined) {
        if (typeof status !== 'number' || !Number.isSafeInteger(status) || status < 0 || status > 0x7fffffff) {
            fail('invalid-uncounted-list', `${what}.status must be a non-negative enum value when supplied`, { what });
        }
        entry.status = status;
    }
    const participant = record['participant'];
    if (participant !== undefined) {
        if (typeof participant !== 'string' || participant.length === 0 || !isDigitAuthorAddress(participant)) {
            fail('invalid-uncounted-list', `${what}.participant must be a user address when supplied`, { what });
        }
        entry.participant = participant;
    }
    const pushName = record['pushName'];
    if (pushName !== undefined) {
        if (typeof pushName !== 'string' || pushName.length === 0 || pushName.length > 256 || CONTROL_OR_SPACE.test(pushName)) {
            fail('invalid-uncounted-list', `${what}.pushName must be a non-empty string within the cap when supplied`, { what });
        }
        entry.pushName = pushName;
    }
    const messageSecret = record['messageSecret'];
    if (messageSecret !== undefined) {
        // fix2498: the secret's definitive verdict is this
        // list's own, judged before the shared byte gate.
        if (hasDefinitiveFailureFields(messageSecret)) {
            fail('invalid-uncounted-list', `${what}.messageSecret must not carry definitive failure fields`, { what });
        }
        entry.messageSecret = reqBytes(messageSecret, `${what}.messageSecret`, 32);
    }
    return entry;
};
const buildUnCountedEntryBytes = (entry) => {
    const writer = new proto_js_1.ProtoWriter().bytesField(1, buildMessageKey(entry.key, 'uncounted entry key'));
    if (entry.messageBytes !== undefined) {
        writer.bytesField(2, entry.messageBytes);
    }
    if (entry.messageTimestamp !== undefined) {
        writer.varintField(3, entry.messageTimestamp);
    }
    if (entry.status !== undefined) {
        writer.varintField(4, entry.status);
    }
    if (entry.participant !== undefined) {
        writer.stringField(5, entry.participant);
    }
    if (entry.pushName !== undefined) {
        writer.stringField(19, entry.pushName);
    }
    if (entry.messageSecret !== undefined) {
        writer.bytesField(49, entry.messageSecret);
    }
    return writer.finish();
};
const parseUnCountedEntry = (bytes) => {
    let fields;
    try {
        fields = (0, proto_js_1.readProtoFields)(bytes);
    }
    catch {
        return undefined;
    }
    const keyBytes = fBytes(fields, 1);
    if (keyBytes === undefined) {
        return undefined;
    }
    const key = parseMessageKey(keyBytes);
    if (key.chat.length === 0 || key.id.length === 0) {
        return undefined;
    }
    const entry = { key };
    const messageBytes = fBytes(fields, 2);
    if (messageBytes !== undefined && trueByteLength(messageBytes) > 0 && trueByteLength(messageBytes) <= MAX_UNCOUNTED_ENTRY_BYTES) {
        entry.messageBytes = messageBytes;
    }
    const timestamp = fNum(fields, 3);
    if (timestamp !== undefined) {
        entry.messageTimestamp = timestamp;
    }
    const status = fNum(fields, 4);
    if (status !== undefined) {
        entry.status = status;
    }
    const participant = fString(fields, 5);
    if (participant !== undefined && participant.length > 0) {
        entry.participant = participant;
    }
    const pushName = fString(fields, 19);
    if (pushName !== undefined && pushName.length > 0 && pushName.length <= 256) {
        entry.pushName = pushName;
    }
    const messageSecret = fBytes(fields, 49);
    if (messageSecret !== undefined && trueByteLength(messageSecret) === 32) {
        entry.messageSecret = messageSecret;
    }
    return entry;
};
/** Build one uncounted entry from a content value through the shared encoder (generate↔relay parity). */
const uncountedEntryFromContent = (key, content) => {
    return validateUnCountedEntry({ key, messageBytes: (0, exports.buildMessageProto)(content) }, 'uncounted entry');
};
exports.uncountedEntryFromContent = uncountedEntryFromContent;
/**
 * Encode an UnCountedAssociatedMessageList (HB-1049
 * addendum 2 recorded layout: repeated messages 1,
 * parentMessage 2, associationType 3).
 */
const buildUnCountedAssociatedMessageList = (input) => {
    const record = reqRecord(input, 'uncountedAssociatedMessageList');
    const rawEntries = record['entries'];
    // fix2498 (HB-1049 addendum 5): the input and entries
    // layers take the definitive judgement too.
    if (hasDefinitiveFailureFields(record) || hasDefinitiveFailureFields(rawEntries)) {
        fail('invalid-uncounted-list', 'an uncounted associated list must not carry definitive failure fields', {});
    }
    if (!isArrayValue(rawEntries) || rawEntries.length === 0 || rawEntries.length > exports.MAX_UNCOUNTED_ASSOCIATED_ENTRIES) {
        fail('invalid-uncounted-list', `an uncounted associated list needs 1..${exports.MAX_UNCOUNTED_ASSOCIATED_ENTRIES} entries`, {});
    }
    const writer = new proto_js_1.ProtoWriter();
    for (let index = 0; index < rawEntries.length; index += 1) {
        const entry = validateUnCountedEntry(rawEntries[index], `entries[${index}]`);
        writer.bytesField(1, buildUnCountedEntryBytes(entry));
    }
    if (record['parentMessage'] !== undefined) {
        if (hasDefinitiveFailureFields(record['parentMessage'])) {
            fail('invalid-uncounted-list', 'uncountedAssociatedMessageList.parentMessage must not carry definitive failure fields', {});
        }
        writer.bytesField(2, buildMessageKey(record['parentMessage'], 'uncountedAssociatedMessageList.parentMessage'));
    }
    if (record['associationType'] !== undefined) {
        writer.varintField(3, normalizeAssociationType(record['associationType'], 'uncountedAssociatedMessageList.associationType'));
    }
    return writer.finish();
};
exports.buildUnCountedAssociatedMessageList = buildUnCountedAssociatedMessageList;
/** Parse an UnCountedAssociatedMessageList; an entry without a sound key is dropped, never a throw on wire data. */
const parseUnCountedAssociatedMessageList = (bytes) => {
    if (!(bytes instanceof Uint8Array) || trueByteLength(bytes) === 0) {
        return undefined;
    }
    let fields;
    try {
        fields = (0, proto_js_1.readProtoFields)(bytes);
    }
    catch {
        return undefined;
    }
    const entries = [];
    for (const entryBytes of fAllBytes(fields, 1).slice(0, exports.MAX_UNCOUNTED_ASSOCIATED_ENTRIES)) {
        const entry = parseUnCountedEntry(entryBytes);
        if (entry !== undefined) {
            entries.push(entry);
        }
    }
    if (entries.length === 0) {
        return undefined;
    }
    const list = { entries };
    const parentBytes = fBytes(fields, 2);
    if (parentBytes !== undefined) {
        const parent = parseMessageKey(parentBytes);
        if (parent.chat.length > 0 && parent.id.length > 0) {
            list.parentMessage = parent;
        }
    }
    const associationType = fNum(fields, 3);
    if (associationType !== undefined && associationType <= 0x7fffffff) {
        list.associationType = associationType;
    }
    return list;
};
exports.parseUnCountedAssociatedMessageList = parseUnCountedAssociatedMessageList;
/**
 * Encode the WithMessageBytes variant (HB-1049 addendum
 * 2): the ledger records the variant as the bytes-list
 * sibling of the container above; its parent/type
 * numbering follows the sibling's recorded layout, which
 * the catalog states as this variant's bound.
 */
const buildUnCountedAssociatedMessageBytesList = (input) => {
    const record = reqRecord(input, 'uncountedAssociatedMessageBytesList');
    const rawList = record['messageBytesList'];
    // fix2499 (HB-1049 addendum 6): the input and list
    // layers take the definitive judgement too.
    if (hasDefinitiveFailureFields(record) || hasDefinitiveFailureFields(rawList)) {
        fail('invalid-uncounted-list', 'an uncounted associated bytes list must not carry definitive failure fields', {});
    }
    if (!isArrayValue(rawList) || rawList.length === 0 || rawList.length > exports.MAX_UNCOUNTED_ASSOCIATED_ENTRIES) {
        fail('invalid-uncounted-list', `an uncounted associated bytes list needs 1..${exports.MAX_UNCOUNTED_ASSOCIATED_ENTRIES} entries`, {});
    }
    const writer = new proto_js_1.ProtoWriter();
    for (let index = 0; index < rawList.length; index += 1) {
        const entryBytes = rawList[index];
        if (hasDefinitiveFailureFields(entryBytes) || !isBytesValue(entryBytes) || trueByteLength(entryBytes) === 0 || trueByteLength(entryBytes) > MAX_UNCOUNTED_ENTRY_BYTES) {
            fail('invalid-uncounted-list', `messageBytesList[${index}] must be non-empty bytes within the entry cap`, { index });
        }
        try {
            (0, exports.parseMessageProto)(entryBytes);
        }
        catch {
            fail('invalid-uncounted-list', `messageBytesList[${index}] must be a well-formed message proto`, { index });
        }
        writer.bytesField(1, entryBytes);
    }
    if (record['parentMessage'] !== undefined) {
        if (hasDefinitiveFailureFields(record['parentMessage'])) {
            fail('invalid-uncounted-list', 'uncountedAssociatedMessageBytesList.parentMessage must not carry definitive failure fields', {});
        }
        writer.bytesField(2, buildMessageKey(record['parentMessage'], 'uncountedAssociatedMessageBytesList.parentMessage'));
    }
    if (record['associationType'] !== undefined) {
        writer.varintField(3, normalizeAssociationType(record['associationType'], 'uncountedAssociatedMessageBytesList.associationType'));
    }
    return writer.finish();
};
exports.buildUnCountedAssociatedMessageBytesList = buildUnCountedAssociatedMessageBytesList;
/** Parse the WithMessageBytes variant; malformed entries drop, never a throw on wire data. */
const parseUnCountedAssociatedMessageBytesList = (bytes) => {
    if (!(bytes instanceof Uint8Array) || trueByteLength(bytes) === 0) {
        return undefined;
    }
    let fields;
    try {
        fields = (0, proto_js_1.readProtoFields)(bytes);
    }
    catch {
        return undefined;
    }
    const messageBytesList = fAllBytes(fields, 1)
        .slice(0, exports.MAX_UNCOUNTED_ASSOCIATED_ENTRIES)
        .filter((entryBytes) => trueByteLength(entryBytes) > 0 && trueByteLength(entryBytes) <= MAX_UNCOUNTED_ENTRY_BYTES);
    if (messageBytesList.length === 0) {
        return undefined;
    }
    const list = { messageBytesList };
    const parentBytes = fBytes(fields, 2);
    if (parentBytes !== undefined) {
        const parent = parseMessageKey(parentBytes);
        if (parent.chat.length > 0 && parent.id.length > 0) {
            list.parentMessage = parent;
        }
    }
    const associationType = fNum(fields, 3);
    if (associationType !== undefined && associationType <= 0x7fffffff) {
        list.associationType = associationType;
    }
    return list;
};
exports.parseUnCountedAssociatedMessageBytesList = parseUnCountedAssociatedMessageBytesList;
// ---- media field writers ------------------------------------------------------
// HB-1018 addendum 25: C0/DEL controls are not whitespace, so a
// /\s/ guard alone let them ride verbatim into locators.
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/** HB-878 addendum 10: an https url on a caller-allowed host is a downloadable locator for this build. */
const isCallerAllowedMediaUrl = (url, allowedMediaHosts) => {
    if (allowedMediaHosts === undefined || allowedMediaHosts.size === 0) {
        return false;
    }
    // HB-982 addendum 89: the caller-allowed branch takes the
    // same locator cap as the allowlist predicate — a
    // 100.029-char url on a listed host encoded whole while
    // the allowlist path refused past 8192.
    // HB-878 addendum 18: and the same port/userinfo/control
    // discipline — only the host membership differs between
    // the two branches, never the locator shape.
    // HB-1021 addendum 2: the pathname discipline too — a
    // root pathname on a caller-allowed host names no blob.
    if (url.length === 0 || url.length > media_js_1.MAX_MEDIA_LOCATOR_LENGTH || CONTROL_OR_SPACE.test(url)) {
        return false;
    }
    try {
        const parsed = new URL(url);
        return (parsed.protocol === 'https:' &&
            parsed.port.length === 0 &&
            parsed.username.length === 0 &&
            parsed.password.length === 0 &&
            // HB-878 addendum 35 (fix1737): the fragment
            // takes the same refusal as the allowlist
            // predicate — only the host membership
            // differs between the two branches.
            parsed.hash.length === 0 &&
            allowedMediaHosts.has(parsed.hostname.toLowerCase()) &&
            (0, media_js_1.isValidMediaDirectPath)(parsed.pathname));
    }
    catch {
        return false;
    }
};
// HB-1018 addendum 87: a mimetype names a type domain —
// the inspector drops one outside its media type's domain
// (HB-633 addendum 7), but the encoder wrote any string
// verbatim, so an image carrying text/html was published
// and then read back with no mimetype at all. The base
// type must be a well-formed token pair inside the kind's
// domain (a document names no single domain); parameters
// stay token=value pairs.
const MIMETYPE_BASE_SHAPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
const MIMETYPE_PARAMETER_SHAPE = /^[a-z0-9!#$&^_.+-]+=[a-z0-9!#$&^_.+-]+$/i;
const MIMETYPE_CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]/;
const MEDIA_MIMETYPE_DOMAINS = {
    image: 'image/',
    video: 'video/',
    audio: 'audio/',
    sticker: 'image/'
};
const isMediaMimetypeInDomain = (mimetype, kind) => {
    const segments = mimetype.split(';');
    const base = segments[0].trim().toLowerCase();
    const domain = MEDIA_MIMETYPE_DOMAINS[kind];
    return (mimetype.length > 0 &&
        mimetype.length <= 256 &&
        mimetype === mimetype.trim() &&
        !MIMETYPE_CONTROL.test(mimetype) &&
        !(0, safe_render_js_1.hasLoneSurrogate)(mimetype) &&
        MIMETYPE_BASE_SHAPE.test(base) &&
        (domain === undefined || base.startsWith(domain)) &&
        !segments.slice(1).some((segment) => !MIMETYPE_PARAMETER_SHAPE.test(segment.trim())));
};
const reqMediaMimetype = (value, kind) => {
    const mimetype = reqString(value, 'media.mimetype');
    if (!isMediaMimetypeInDomain(mimetype, kind)) {
        fail('invalid-mimetype', `media.mimetype must name a ${kind} media type`, { what: 'media.mimetype' });
    }
    return mimetype;
};
/**
 * HB-957 addendum 8 (fix1699): the mimetype claim is
 * judged against the container the held bytes prove,
 * like the hash and dimension claims beside it — the
 * domain check alone stamped JPEG bytes as image/png
 * and MP3 bytes as audio/ogg (with the MP3 duration),
 * and a receiver choosing its decode path from the
 * mimetype failed on a proto its own bytes refuted.
 * Bytes proving no container leave the domain-checked
 * claim standing. A document's generic
 * application/octet-stream names no container and
 * stands beside any proven one.
 */
const verifyMediaMimetypeAgreement = (mediaBytes, kind, mimetype) => {
    if (mediaBytes === undefined) {
        return;
    }
    const sniffed = (0, media_inspect_js_1.sniffMediaContainer)(mediaBytes);
    if (sniffed === undefined) {
        return;
    }
    const base = (mimetype.split(';')[0].trim().toLowerCase());
    if (kind === 'document' && base === 'application/octet-stream') {
        return;
    }
    if (!sniffed.mimetypes.includes(base)) {
        fail('invalid-mimetype', `media.mimetype contradicts the ${sniffed.container} container computed from mediaBytes`, {
            what: 'media.mimetype',
            container: sniffed.container
        });
    }
};
// HB-982 addendum 106: the parse-side mimetype domain — wire
// media whose mimetype is absent or outside its kind's domain
// used to parse verbatim (or as ''), inspect ready, download,
// and then fail the relay encode. The parse substitutes the
// kind's plain default so the media it surfaces is the media
// the encoder accepts; an in-domain wire mimetype stands.
const MEDIA_MIMETYPE_DEFAULTS = {
    image: 'image/jpeg',
    video: 'video/mp4',
    audio: 'audio/ogg',
    sticker: 'image/webp',
    document: 'application/octet-stream'
};
// HB-1018 addendum 87: a document fileName is a name a
// host may store by — a separator or traversal segment in
// it escapes the store directory, and an unbounded one
// rides whole. One plain file name: no separator, no
// control, at most 255 characters.
const MAX_MEDIA_FILE_NAME_LENGTH = 255;
/** Optional epoch-seconds field (HB-982 addendum 141): the seconds-domain twin of optTimestampMs. */
const optEpochSeconds = (value, what) => {
    const result = optCount(value, what);
    if (result !== undefined && result > MAX_EPOCH_SECONDS) {
        fail('invalid-number', `${what} must be within the wire epoch domain when present`, { what });
    }
    return result;
};
const isPlainMediaFileName = (fileName) => fileName.length > 0 &&
    fileName.length <= MAX_MEDIA_FILE_NAME_LENGTH &&
    fileName !== '.' &&
    fileName !== '..' &&
    !fileName.includes('/') &&
    !fileName.includes('\\') &&
    !MIMETYPE_CONTROL.test(fileName) &&
    !(0, safe_render_js_1.hasLoneSurrogate)(fileName);
const reqMediaFileName = (value, what) => {
    const fileName = reqString(value, what);
    if (!isPlainMediaFileName(fileName)) {
        fail('invalid-file-name', `${what} must be a plain file name without separators`, { what });
    }
    return fileName;
};
// HB-1018 addendum 90: the parse side of the fileName domain
// — a peer document named '../../evil.sh' surfaced verbatim
// to the host (whose store-by-name would escape its
// directory) and then failed the relay encode. An
// out-of-domain wire name is replaced at parse by its last
// path segment with controls stripped, or a plain fallback
// name when no usable segment survives, so the surfaced
// document is storable and relayable.
const parseMediaFileName = (value) => {
    if (value !== undefined && isPlainMediaFileName(value)) {
        return value;
    }
    const segment = (value ?? '').split(/[\\/]/).pop() ?? '';
    const cleaned = segment.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]/g, '');
    const bounded = cleaned.length > MAX_MEDIA_FILE_NAME_LENGTH ? cleaned.slice(0, MAX_MEDIA_FILE_NAME_LENGTH) : cleaned;
    const candidate = bounded.length > 0 && !/[\ud800-\udbff]$/.test(bounded) ? bounded : bounded.slice(0, -1);
    return isPlainMediaFileName(candidate) ? candidate : 'file';
};
const writeMediaCore = (writer, media, fields, allowedMediaHosts, kind = 'document') => {
    const url = reqString(media.url, 'media.url');
    // HB-1018 addendum 85: the encoder is the public content
    // boundary, so a locator the downloader itself refuses
    // (an http or off-allowlist url) must refuse here too —
    // it used to encode into a proto whose own parse the
    // inspector then judged missing-media-location, and an
    // undownloadable message was sent silently. HB-878
    // addendum 10: hosts the caller explicitly allowed ride
    // beside the recorded allowlist.
    if (!(0, media_js_1.isValidMediaDownloadUrl)(url) && !isCallerAllowedMediaUrl(url, allowedMediaHosts)) {
        fail('invalid-locator', 'media.url must be a downloadable media url', { what: 'media.url' });
    }
    // HB-878 addendum 26: a caller-allowed url standing
    // alone (no directPath) encodes a proto this tree's
    // own parse cannot relay — the parse drops a
    // non-allowlist url, leaving an empty locator the
    // relay encode refuses. The encoder never emits an
    // unrelayable proto (invariant D): a caller-allowed
    // locator must carry its directPath, which the parse
    // derives a relayable url from.
    const callerAllowedOnlyUrl = !(0, media_js_1.isValidMediaDownloadUrl)(url);
    const mimetype = reqMediaMimetype(media.mimetype, kind);
    const fileSha256 = reqBytes(media.fileSha256, 'media.fileSha256', 32);
    const caption = optMediaText(media.caption, 'media.caption');
    // HB-974 addendum 38: the media counts take their
    // real domains at this boundary — a fileLength names
    // a blob this tree can download (at least one byte,
    // at most the 1 GiB ceiling), and a mediaKeyTimestamp
    // is epoch seconds inside the 2100 ceiling. Values
    // outside encoded verbatim and relayed whole.
    const fileLength = optCount(media.fileLength, 'media.fileLength');
    if (fileLength !== undefined && (fileLength < 1 || fileLength > MAX_MEDIA_FILE_LENGTH)) {
        fail('invalid-number', `media.fileLength must name a downloadable blob of 1 to ${MAX_MEDIA_FILE_LENGTH} bytes`, { what: 'media.fileLength' });
    }
    const mediaKey = optBytes(media.mediaKey, 'media.mediaKey', 32);
    const fileEncSha256 = optBytes(media.fileEncSha256, 'media.fileEncSha256', 32);
    const directPath = optString(media.directPath, 'media.directPath');
    if (callerAllowedOnlyUrl && directPath === undefined) {
        fail('invalid-locator', 'a caller-allowed media.url must carry its directPath so the message stays relayable', { what: 'media.directPath' });
    }
    const mediaKeyTimestamp = optCount(media.mediaKeyTimestamp, 'media.mediaKeyTimestamp');
    if (mediaKeyTimestamp !== undefined && mediaKeyTimestamp > MAX_EPOCH_SECONDS) {
        fail('invalid-number', 'media.mediaKeyTimestamp must be epoch seconds within the 2100 ceiling', { what: 'media.mediaKeyTimestamp' });
    }
    const jpegThumbnail = optThumbnailBytes(media.jpegThumbnail, 'media.jpegThumbnail');
    // HB-729 addendum 14: a supplied media field this shape
    // carries no slot for used to be validated and then
    // silently dropped — an audio caption vanished while
    // the mention layer reconciled mentions against a
    // caption that was never sent. A field with no slot is
    // refused by name instead of dropped.
    const requireSlot = (present, slot, what) => {
        if (present && slot === undefined) {
            fail('invalid-media-field', `${what} is not carried by this media shape`, { what });
        }
    };
    requireSlot(caption !== undefined, fields.caption, 'media.caption');
    requireSlot(fileLength !== undefined, fields.fileLength, 'media.fileLength');
    requireSlot(mediaKey !== undefined, fields.mediaKey, 'media.mediaKey');
    requireSlot(fileEncSha256 !== undefined, fields.fileEncSha256, 'media.fileEncSha256');
    requireSlot(directPath !== undefined, fields.directPath, 'media.directPath');
    requireSlot(mediaKeyTimestamp !== undefined, fields.mediaKeyTimestamp, 'media.mediaKeyTimestamp');
    requireSlot(jpegThumbnail !== undefined, fields.jpegThumbnail, 'media.jpegThumbnail');
    // HB-1018 addendum 86: the proto must be downloadable
    // by the same rule the inspector and downloader apply
    // — a 32-byte media key, or the plaintext hash pair
    // (fileEncSha256 equalling fileSha256, HB-724). Media
    // with neither encoded into a message nobody could
    // fetch, including an enc hash standing alone.
    const plaintextPair = fileEncSha256 !== undefined && fileEncSha256.every((byte, index) => byte === fileSha256[index]);
    if (mediaKey === undefined && !plaintextPair) {
        fail('invalid-media-key', 'media requires a media key or the plaintext hash pair', { what: 'media.mediaKey' });
    }
    // HB-957 addendum 6: claims the held bytes refute
    // refuse here, before a byte of the core is written
    // (see verifyMediaBytesClaims). The plaintext pair
    // needs no separate enc judgement: its fileEncSha256
    // equals the fileSha256 the bytes just proved.
    // HB-1004 addendum 333: the snapshot is returned to
    // the builder — the seconds and dimensions readers
    // judge this same copy, so one build reads
    // mediaBytes exactly once and every stamped fact
    // names the blob whose hash was just verified. A
    // flipping getter used to verify one blob here and
    // stamp another blob's facts beside its hash.
    const mediaBytesSnapshot = mediaBytesOf(media);
    verifyMediaBytesClaims(mediaBytesSnapshot, kind, {
        fileSha256,
        ...(fileLength !== undefined ? { fileLength } : {}),
        ...(mediaKey !== undefined ? { mediaKey } : {}),
        ...(fileEncSha256 !== undefined ? { fileEncSha256 } : {})
    });
    verifyMediaMimetypeAgreement(mediaBytesSnapshot, kind, mimetype);
    writer.stringField(fields.url, url);
    writer.stringField(fields.mimetype, mimetype);
    if (fields.caption !== undefined && caption !== undefined) {
        writer.stringField(fields.caption, caption);
    }
    writer.bytesField(fields.fileSha256, fileSha256);
    if (fields.fileLength !== undefined && fileLength !== undefined) {
        writer.varintField(fields.fileLength, BigInt(fileLength));
    }
    if (fields.mediaKey !== undefined && mediaKey !== undefined) {
        writer.bytesField(fields.mediaKey, mediaKey);
    }
    if (fields.fileEncSha256 !== undefined && fileEncSha256 !== undefined) {
        writer.bytesField(fields.fileEncSha256, fileEncSha256);
    }
    // HB-1018 addendum 85: same locator domain for the
    // directPath — a relative or parent-segment path encoded
    // verbatim into a proto no downloader would fetch.
    // HB-878 addendum 33 (fix1673): that domain is the
    // server-issued one fix1508 widened the downloader to —
    // the plain predicate refused the genuine auth-query
    // locator the upload itself returned, so media the
    // downloader accepts could not be encoded. The
    // normalised form is what the proto carries; the
    // server-issued predicate keeps every anti-smuggling
    // rejection the plain one had.
    const normalizedDirectPath = directPath !== undefined ? (0, media_js_1.normalizeServerIssuedDirectPath)(directPath) : undefined;
    if (directPath !== undefined && normalizedDirectPath === undefined) {
        fail('invalid-locator', 'media.directPath must be a downloadable media direct path', { what: 'media.directPath' });
    }
    // HB-878 addendum 19: the two locators name ONE blob —
    // the upload boundary refuses a disagreeing pair
    // (addendum 9) and the inspect boundary drops one
    // (addendum 11), but this encoder wrote both verbatim,
    // so the proto steered url-first consumers to a
    // different blob than the directPath-first downloader
    // fetches. The pair must agree on the pathname (the
    // query string is the url's own), judged only where
    // the directPath is actually encoded.
    // HB-878 addendum 33 (fix1673): agreement reads the
    // normalised directPath's pathname — the raw
    // comparison could never match a query-carrying
    // directPath against a url pathname.
    if (normalizedDirectPath !== undefined && fields.directPath !== undefined) {
        let pathname;
        try {
            pathname = new URL(url).pathname;
        }
        catch {
            pathname = undefined;
        }
        const directPathname = normalizedDirectPath.includes('?')
            ? normalizedDirectPath.slice(0, normalizedDirectPath.indexOf('?'))
            : normalizedDirectPath;
        if (pathname !== directPathname) {
            fail('invalid-locator', 'media.url and media.directPath must name the same blob', { what: 'media.directPath' });
        }
    }
    if (fields.directPath !== undefined && normalizedDirectPath !== undefined) {
        writer.stringField(fields.directPath, normalizedDirectPath);
    }
    if (fields.mediaKeyTimestamp !== undefined && mediaKeyTimestamp !== undefined) {
        writer.varintField(fields.mediaKeyTimestamp, BigInt(mediaKeyTimestamp));
    }
    if (fields.jpegThumbnail !== undefined && jpegThumbnail !== undefined) {
        writer.bytesField(fields.jpegThumbnail, jpegThumbnail);
    }
    return mediaBytesSnapshot;
};
const readMediaCore = (fields, map, kind) => {
    // HB-982 addenda 106 + 107: the parse normalises the media
    // core to the domains the inspector and the encoder judge,
    // so media the tree surfaces as downloadable is media it
    // can also relay (invariant D). A locator the downloader
    // refuses reads as absent; when no usable url survives
    // but a valid directPath does, the url is derived from
    // it on the default media host — the fetch the
    // downloader itself would make. A url disagreeing with
    // the directPath loses to it, the inspector's rule.
    // HB-878 addendum 33 (fix1673): the directPath domain is
    // the server-issued one — the plain predicate dropped
    // every wire locator carrying its auth query, leaving
    // media with no locator at all or none to relay with.
    // The normalised form is what the parse carries, and
    // agreement reads its pathname.
    const rawDirectPath = map.directPath !== undefined ? fString(fields, map.directPath) : undefined;
    const directPath = rawDirectPath !== undefined ? (0, media_js_1.normalizeServerIssuedDirectPath)(rawDirectPath) : undefined;
    const rawUrl = fString(fields, map.url);
    let url = rawUrl !== undefined && (0, media_js_1.isValidMediaDownloadUrl)(rawUrl) ? rawUrl : undefined;
    if (url !== undefined && directPath !== undefined) {
        let pathname;
        try {
            pathname = new URL(url).pathname;
        }
        catch {
            pathname = undefined;
        }
        const directPathname = directPath.includes('?') ? directPath.slice(0, directPath.indexOf('?')) : directPath;
        if (pathname !== directPathname) {
            url = undefined;
        }
    }
    if (url === undefined && directPath !== undefined) {
        url = `https://${media_js_1.DEFAULT_MEDIA_HOST}${directPath}`;
    }
    const rawMimetype = fString(fields, map.mimetype);
    const parsed = {
        url: url ?? '',
        mimetype: rawMimetype !== undefined && isMediaMimetypeInDomain(rawMimetype, kind) ? rawMimetype : MEDIA_MIMETYPE_DEFAULTS[kind]
    };
    if (directPath !== undefined) {
        parsed.directPath = directPath;
    }
    // HB-982 addendum 107: the hashes and the key take the
    // 32-byte domain at parse — a wrong-length digest or key
    // reads as absent instead of riding verbatim into a
    // relay encode that refuses it, and an absent or
    // wrong-length fileSha256 fabricates no empty digest:
    // the parsed media simply carries none, and the
    // inspector surfaces it incomplete.
    const fileSha256 = fBytes(fields, map.fileSha256);
    if (fileSha256 !== undefined && trueByteLength(fileSha256) === 32) {
        parsed.fileSha256 = fileSha256;
    }
    if (map.caption !== undefined) {
        const caption = fString(fields, map.caption);
        // HB-1018 addendum 93: a caption outside the
        // encoder's display-text domain reads as absent,
        // the thumbnail discipline — the media relays,
        // the escape-bearing caption does not.
        if (caption !== undefined && mediaTextInDomain(caption)) {
            parsed.caption = caption;
        }
    }
    if (map.fileLength !== undefined) {
        const value = fNum(fields, map.fileLength);
        // HB-974 addendum 38: a fileLength outside the
        // downloadable domain reads as absent, as an
        // out-of-domain dimension does.
        if (value !== undefined && value >= 1 && value <= MAX_MEDIA_FILE_LENGTH) {
            parsed.fileLength = value;
        }
    }
    if (map.mediaKey !== undefined) {
        const value = fBytes(fields, map.mediaKey);
        if (value !== undefined && trueByteLength(value) === 32) {
            parsed.mediaKey = value;
        }
    }
    if (map.fileEncSha256 !== undefined) {
        const value = fBytes(fields, map.fileEncSha256);
        if (value !== undefined && trueByteLength(value) === 32) {
            parsed.fileEncSha256 = value;
        }
    }
    if (map.mediaKeyTimestamp !== undefined) {
        const value = fNum(fields, map.mediaKeyTimestamp);
        // HB-974 addendum 38: a timestamp past the epoch
        // ceiling reads as absent, matching the encoder.
        if (value !== undefined && value <= MAX_EPOCH_SECONDS) {
            parsed.mediaKeyTimestamp = value;
        }
    }
    if (map.jpegThumbnail !== undefined) {
        const value = fBytes(fields, map.jpegThumbnail);
        // HB-982 addendum 100: an over-cap wire thumbnail reads
        // as absent, the same out-of-domain discipline
        // fDimension/fUint32 apply. Parsing it whole left the
        // media unrelayable — the encode cap refused the
        // preview and the legitimate media failed with it.
        // HB-982 addenda 130/139: a 0-byte wire thumbnail is
        // the same out-of-domain shape at the floor — the
        // encoder refuses empty preview bytes, so keeping
        // it failed the whole relay over a preview that
        // carries nothing.
        if (value !== undefined && trueByteLength(value) > 0 && trueByteLength(value) <= MAX_JPEG_THUMBNAIL_BYTES) {
            parsed.jpegThumbnail = value;
        }
    }
    return parsed;
};
// ---- per-shape encoders ---------------------------------------------------------
const sha256Hex = (text) => (0, node_crypto_1.createHash)('sha256').update(text, 'utf8').digest('hex');
/** Structural-identity key for encoded bytes (HB-982 addendum 142): the dedup key used to be the byte list joined into a string several times the card's own size; a digest carries the same identity at fixed cost. */
const sha256BytesHex = (bytes) => (0, node_crypto_1.createHash)('sha256').update(bytes).digest('hex');
/**
 * Content kinds whose wire shape carries no ContextInfo slot
 * (D-1704-C addendum 2): a channel-status attribution on one
 * of these has nowhere recorded to encode, so it refuses by
 * name instead of dropping silently.
 */
const ATTRIBUTIONLESS_KINDS = new Set([
    'pollVote',
    'secretEncryptedMessage',
    'scheduledCallCreation',
    'scheduledCallEdit',
    'reaction',
    'pin',
    'richTagCard',
    'sharePhoneNumber',
    'requestPhoneNumber',
    'forward',
    'delete',
    'disappearingSetting',
    'limitSharing',
    'appStateSyncKeyRequest',
    'chatTheme',
    'memberLabel',
    'senderKeyDistribution'
]);
const encodeShape = (content, forwardPatch, depth = 0, allowedMediaHosts) => {
    checkDepth(depth);
    const kind = (0, exports.contentKindOf)(content);
    // HB-1004 addendum 300: every per-case slot read below
    // hits the pinned top level, never the caller's live
    // getters.
    content = pinContentForEncode(content, kind);
    // D-1704-C addendum 2: the channel-status publish surface
    // merges its attribution onto the content ROOT (beside the
    // shape key), not inside the shape input the context
    // readers below receive — read it here once and fold it
    // into the patch every context-carrying shape encodes, so
    // the publish path actually puts fields 65/49 on the wire.
    // HB-795 addenda 87/89: the group status mark rides the
    // context patch — every context-carrying shape stamps
    // field 66 on its inner context, and a plain text under
    // the patch takes the extended-text form, the recorded
    // conversation conversion inside the wrapper. Add-on
    // shapes carry no context slot and stay plain; the
    // wrapper decision itself lives in buildMessageProto.
    if (groupStatusMarkOf(content, kind)) {
        forwardPatch = { ...forwardPatch, isGroupStatus: true };
    }
    const rootAttributionRaw = content['channelStatusAttribution'];
    if (rootAttributionRaw !== undefined) {
        if (ATTRIBUTIONLESS_KINDS.has(kind)) {
            fail('invalid-status-attribution', `content of kind "${kind}" carries no context slot for a channel-status attribution`, { kind });
        }
        const attribution = validateChannelStatusAttribution(rootAttributionRaw, 'channelStatusAttribution');
        forwardPatch = {
            ...forwardPatch,
            ...(attribution.statusAttributions !== undefined ? { statusAttributions: attribution.statusAttributions } : {}),
            ...(attribution.featureEligibilities !== undefined ? { featureEligibilities: attribution.featureEligibilities } : {})
        };
    }
    const writer = new proto_js_1.ProtoWriter();
    switch (kind) {
        case 'text': {
            const text = content.text;
            if (typeof text !== 'string' || text.length === 0 || (0, safe_render_js_1.hasLoneSurrogate)(text)) {
                fail('invalid-text', 'text content must be a non-empty string');
            }
            // HB-982 addendum 142: the plain-text slot reads
            // outside reqString, so the string cap binds
            // here too — an 11 MiB text used to reach the
            // writer and refuse with a session-class error.
            if (text.length > MAX_CONTENT_STRING_LENGTH) {
                fail('invalid-text', `text content must be at most ${MAX_CONTENT_STRING_LENGTH} characters`, {
                    length: text.length
                });
            }
            if (forwardPatch !== undefined) {
                // A forwarded plain text carries its forwarding context on the
                // extended-text form, the only text form with a context field.
                const inner = new proto_js_1.ProtoWriter().stringField(1, text);
                const context = buildContextInfo(forwardPatch, depth);
                if (context !== undefined) {
                    inner.bytesField(17, context);
                }
                writer.bytesField(6, inner.finish());
                return writer.finish();
            }
            writer.stringField(1, text);
            return writer.finish();
        }
        case 'extendedText': {
            const input = content.extendedText;
            const record = reqRecord(input, 'extendedText');
            const inner = new proto_js_1.ProtoWriter().stringField(1, reqString(record['text'], 'extendedText.text'));
            const matchedText = optString(record['matchedText'], 'extendedText.matchedText');
            if (matchedText !== undefined) {
                // fix1272 (HB-1018 addendum 114): matchedText
                // takes the locator domain the preview
                // builder enforces — no whitespace or
                // control/bidi marks. A tab-bearing
                // matchedText encoded verbatim and a
                // recipient's URL parser stripped the tab,
                // landing on a different target than the
                // written bytes name.
                if (matchedText.length > media_js_1.MAX_MEDIA_LOCATOR_LENGTH || CONTROL_OR_SPACE.test(matchedText)) {
                    fail('invalid-string', 'extendedText.matchedText must be a locator without whitespace or control marks', { what: 'extendedText.matchedText' });
                }
                // HB-878 addendum 20: matchedText is the
                // previewed URL a peer renders — a URL
                // carrying userinfo published the caller's
                // credentials to every recipient. A
                // matchedText that parses as an http(s)
                // URL must carry none.
                let matchedUrl;
                try {
                    matchedUrl = new URL(matchedText);
                }
                catch {
                    matchedUrl = undefined;
                }
                if (matchedUrl !== undefined &&
                    (matchedUrl.protocol === 'http:' || matchedUrl.protocol === 'https:') &&
                    (matchedUrl.username.length > 0 || matchedUrl.password.length > 0)) {
                    fail('invalid-url', 'extendedText.matchedText must not carry URL userinfo', { what: 'extendedText.matchedText' });
                }
                inner.stringField(2, matchedText);
            }
            // fix1272 (HB-1018 addendum 114): the preview
            // title and description are display text and
            // take the media display-text domain, like a
            // caption — an ESC- or bidi-bearing preview
            // used to encode verbatim.
            const description = optMediaText(record['description'], 'extendedText.description');
            if (description !== undefined) {
                inner.stringField(5, description);
            }
            const title = optMediaText(record['title'], 'extendedText.title');
            if (title !== undefined) {
                inner.stringField(6, title);
            }
            const jpegThumbnail = optThumbnailBytes(record['jpegThumbnail'], 'extendedText.jpegThumbnail');
            if (jpegThumbnail !== undefined) {
                inner.bytesField(16, jpegThumbnail);
            }
            withContext(inner, 17, input, forwardPatch, depth);
            writer.bytesField(6, inner.finish());
            return writer.finish();
        }
        case 'image': {
            const input = content.image;
            reqRecord(input, 'image');
            const inner = new proto_js_1.ProtoWriter();
            const mediaBytesSnapshot = writeMediaCore(inner, input, { url: 1, mimetype: 2, caption: 3, fileSha256: 4, fileLength: 5, mediaKey: 8, fileEncSha256: 9, directPath: 11, mediaKeyTimestamp: 12, jpegThumbnail: 16 }, allowedMediaHosts, 'image');
            // HB-1073 addendum 23: absent dimensions stamp
            // the proven WebP canvas; stated dimensions
            // the bytes refute refuse (imageDimensionsOf).
            const { width, height } = imageDimensionsOf(input.width, input.height, mediaBytesSnapshot);
            if (height !== undefined) {
                inner.varintField(6, height);
            }
            if (width !== undefined) {
                inner.varintField(7, width);
            }
            withContext(inner, 17, input, forwardPatch, depth);
            if (optBool(input.viewOnce, 'image.viewOnce') === true) {
                inner.boolField(25, true);
            }
            writer.bytesField(3, inner.finish());
            return writer.finish();
        }
        case 'video': {
            const input = content.video;
            reqRecord(input, 'video');
            const inner = new proto_js_1.ProtoWriter();
            const mediaBytesSnapshot = writeMediaCore(inner, input, { url: 1, mimetype: 2, fileSha256: 3, fileLength: 4, mediaKey: 6, caption: 7, fileEncSha256: 11, directPath: 13, mediaKeyTimestamp: 14, jpegThumbnail: 16 }, allowedMediaHosts, 'video');
            const seconds = mediaSecondsOf(input.seconds, mediaBytesSnapshot, 'video.seconds');
            if (seconds !== undefined) {
                inner.varintField(5, seconds);
            }
            if (optBool(input.gifPlayback, 'video.gifPlayback') === true) {
                inner.boolField(8, true);
            }
            // HB-1073 addendum 8: absent dimensions stamp
            // the computed ones; stated dimensions the
            // bytes refute refuse (mediaDimensionsOf).
            const { width, height } = mediaDimensionsOf(input.width, input.height, mediaBytesSnapshot);
            if (height !== undefined) {
                inner.varintField(9, height);
            }
            if (width !== undefined) {
                inner.varintField(10, width);
            }
            withContext(inner, 17, input, forwardPatch, depth);
            if (optBool(input.viewOnce, 'video.viewOnce') === true) {
                inner.boolField(20, true);
            }
            // HB-1049 addendum 3: the motion-photo offset
            // rides VideoMessage field 29 under the
            // pairing's offset domain.
            const motionOffset = optCount(input.motionPhotoPresentationOffsetMs, 'video.motionPhotoPresentationOffsetMs');
            if (motionOffset !== undefined) {
                if (motionOffset > MAX_MOTION_PHOTO_OFFSET_MS) {
                    fail('invalid-association', 'video.motionPhotoPresentationOffsetMs must be a safe integer within the offset cap when supplied', { what: 'video.motionPhotoPresentationOffsetMs' });
                }
                inner.varintField(29, BigInt(motionOffset));
            }
            // HB-729 addendum 14: ptv was read raw — a truthy
            // non-boolean encoded as a plain video with no
            // verdict. It takes the same boolean gate as
            // every other flag.
            writer.bytesField(optBool(input.ptv, 'video.ptv') === true ? 66 : 9, inner.finish());
            return writer.finish();
        }
        case 'audio': {
            const input = content.audio;
            reqRecord(input, 'audio');
            const inner = new proto_js_1.ProtoWriter();
            const mediaBytesSnapshot = writeMediaCore(inner, input, { url: 1, mimetype: 2, fileSha256: 3, fileLength: 4, mediaKey: 7, fileEncSha256: 8, directPath: 9, mediaKeyTimestamp: 10 }, allowedMediaHosts, 'audio');
            const seconds = mediaSecondsOf(input.seconds, mediaBytesSnapshot, 'audio.seconds');
            if (seconds !== undefined) {
                inner.varintField(5, seconds);
            }
            if (optBool(input.ptt, 'audio.ptt') !== undefined) {
                inner.boolField(6, input.ptt);
            }
            withContext(inner, 17, input, forwardPatch, depth);
            const waveform = optWaveformBytes(input.waveform, 'audio.waveform');
            if (waveform !== undefined) {
                inner.bytesField(19, waveform);
            }
            writer.bytesField(8, inner.finish());
            return writer.finish();
        }
        case 'sticker': {
            const input = content.sticker;
            reqRecord(input, 'sticker');
            const inner = new proto_js_1.ProtoWriter();
            const mediaBytesSnapshot = writeMediaCore(inner, input, { url: 1, fileSha256: 2, fileEncSha256: 3, mediaKey: 4, mimetype: 5, directPath: 8, fileLength: 9, mediaKeyTimestamp: 10 }, allowedMediaHosts, 'sticker');
            // HB-1073 addendum 21: absent canvas facts
            // stamp the computed ones; stated facts
            // the WebP bytes refute refuse
            // (stickerFactsOf).
            const { width, height, isAnimated } = stickerFactsOf(input.width, input.height, input.isAnimated, mediaBytesSnapshot, 'sticker');
            if (height !== undefined) {
                inner.varintField(6, height);
            }
            if (width !== undefined) {
                inner.varintField(7, width);
            }
            if (isAnimated === true) {
                inner.boolField(13, true);
            }
            withContext(inner, 17, input, forwardPatch, depth);
            if (optBool(input.isAvatar, 'sticker.isAvatar') === true) {
                inner.boolField(19, true);
            }
            if (optBool(input.isLottie, 'sticker.isLottie') === true) {
                inner.boolField(21, true);
            }
            const emojis = optMediaText(input.emojis, 'sticker.emojis');
            if (emojis !== undefined) {
                inner.stringField(25, emojis);
            }
            writer.bytesField(26, inner.finish());
            return writer.finish();
        }
        case 'document': {
            const input = content.document;
            const record = reqRecord(input, 'document');
            const fileName = reqMediaFileName(record['fileName'], 'document.fileName');
            const inner = new proto_js_1.ProtoWriter();
            writeMediaCore(inner, input, { url: 1, mimetype: 2, fileSha256: 4, fileLength: 5, mediaKey: 7, fileEncSha256: 9, directPath: 10, mediaKeyTimestamp: 11, jpegThumbnail: 16, caption: 20 }, allowedMediaHosts, 'document');
            const title = optMediaText(record['title'], 'document.title');
            if (title !== undefined) {
                inner.stringField(3, title);
            }
            const pageCount = optUint32(input.pageCount, 'document.pageCount');
            if (pageCount !== undefined) {
                inner.varintField(6, pageCount);
            }
            inner.stringField(8, fileName);
            withContext(inner, 17, input, forwardPatch, depth);
            writer.bytesField(7, inner.finish());
            return writer.finish();
        }
        case 'event': {
            const input = content.event;
            const record = reqRecord(input, 'event');
            const inner = new proto_js_1.ProtoWriter();
            withContext(inner, 1, input, forwardPatch, depth);
            if (optBool(record['canceled'], 'event.canceled') === true) {
                inner.boolField(2, true);
            }
            inner.stringField(3, reqString(record['name'], 'event.name'));
            const description = optString(record['description'], 'event.description');
            if (description !== undefined) {
                inner.stringField(4, description);
            }
            // HB-1004 addendum 110: pin location and its name once —
            // optString validated one read and the encoder re-read
            // the field, so a changing getter could validate as a
            // string and encode as something else.
            const locationRaw = record['location'];
            if (locationRaw !== undefined) {
                const location = reqRecord(locationRaw, 'event.location');
                const locationName = optString(location['name'], 'event.location.name');
                // HB-974 addendum 9: an event location takes
                // the plain location's coordinate domain —
                // finite-only checks encoded a latitude of
                // 999 verbatim, a place that does not exist.
                const latitude = reqFinite(location['latitude'], 'event.location.latitude');
                const longitude = reqFinite(location['longitude'], 'event.location.longitude');
                if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
                    fail('invalid-location', 'event.location coordinates are out of range', { latitude, longitude });
                }
                const locationBytes = joinBytes([
                    fixed64Field(1, latitude),
                    fixed64Field(2, longitude),
                    ...(locationName !== undefined
                        ? [new proto_js_1.ProtoWriter().stringField(3, locationName).finish()]
                        : [])
                ]);
                inner.bytesField(5, locationBytes);
            }
            const joinLink = optString(record['joinLink'], 'event.joinLink');
            if (joinLink !== undefined) {
                inner.stringField(6, joinLink);
            }
            const startTime = reqTimestampMs(record['startTime'], 'event.startTime');
            inner.varintField(7, BigInt(startTime));
            const endTime = optTimestampMs(record['endTime'], 'event.endTime');
            if (endTime !== undefined) {
                // HB-974 addendum 9: an end before its start
                // is not an event window — it encoded
                // verbatim and parsed back as fact.
                if (endTime < startTime) {
                    fail('invalid-event', 'event.endTime must not precede event.startTime', { startTime, endTime });
                }
                inner.varintField(8, BigInt(endTime));
            }
            if (optBool(record['extraGuestsAllowed'], 'event.extraGuestsAllowed') === true) {
                inner.boolField(9, true);
            }
            writer.bytesField(75, inner.finish());
            return writer.finish();
        }
        case 'pollCreation': {
            const input = content.pollCreation;
            const record = reqRecord(input, 'pollCreation');
            const name = reqString(record['name'], 'pollCreation.name');
            const optionsRaw = record['options'];
            if (!isArrayValue(optionsRaw) || optionsRaw.length === 0) {
                fail('invalid-poll-options', 'pollCreation.options must be a non-empty array of option names');
            }
            if (optionsRaw.length > MAX_POLL_OPTIONS) {
                fail('invalid-poll-options', `pollCreation.options carries at most ${MAX_POLL_OPTIONS} options, got ${optionsRaw.length}`, {
                    count: optionsRaw.length
                });
            }
            const options = [];
            // HB-795 add. 10/27: a duplicated option name encoded
            // twice and its option hash collided with itself on
            // the vote side, making the two options
            // indistinguishable. Refuse the duplicate instead of
            // silently merging two stated options into one.
            const seenOptions = new Set();
            for (const entry of optionsRaw) {
                if (typeof entry !== 'string' || entry.length === 0 || (0, safe_render_js_1.hasLoneSurrogate)(entry)) {
                    fail('invalid-poll-options', 'every poll option must be a non-empty string');
                }
                if (seenOptions.has(entry)) {
                    fail('invalid-poll-options', 'pollCreation.options must not repeat an option name', { option: entry });
                }
                seenOptions.add(entry);
                options.push(entry);
            }
            const inner = new proto_js_1.ProtoWriter();
            const encKey = optBytes(record['encKey'], 'pollCreation.encKey', 32);
            if (encKey !== undefined) {
                inner.bytesField(1, encKey);
            }
            inner.stringField(2, name);
            for (const option of options) {
                const optionWriter = new proto_js_1.ProtoWriter().stringField(1, option).stringField(2, sha256Hex(option));
                inner.bytesField(3, optionWriter.finish());
            }
            const selectableCount = optCount(record['selectableCount'], 'pollCreation.selectableCount');
            if (selectableCount !== undefined) {
                if (selectableCount < 1 || selectableCount > options.length) {
                    fail('invalid-poll-options', 'pollCreation.selectableCount must be between 1 and the number of options');
                }
                inner.varintField(4, selectableCount);
            }
            withContext(inner, 5, input, forwardPatch, depth);
            writer.bytesField(64, inner.finish());
            return writer.finish();
        }
        case 'pollVote': {
            const input = content.pollVote;
            const record = reqRecord(input, 'pollVote');
            const inner = new proto_js_1.ProtoWriter().bytesField(1, buildMessageKey(record['pollKey'], 'pollVote.pollKey'));
            const vote = new proto_js_1.ProtoWriter()
                .bytesField(1, reqBytes(record['encPayload'], 'pollVote.encPayload'))
                .bytesField(2, reqBytes(record['encIv'], 'pollVote.encIv'));
            inner.bytesField(2, vote.finish());
            const senderTimestampMs = optTimestampMs(record['senderTimestampMs'], 'pollVote.senderTimestampMs');
            if (senderTimestampMs !== undefined) {
                inner.varintField(4, BigInt(senderTimestampMs));
            }
            writer.bytesField(50, inner.finish());
            return writer.finish();
        }
        case 'secretEncryptedMessage': {
            const input = content.secretEncryptedMessage;
            const record = reqRecord(input, 'secretEncryptedMessage');
            // Schema fields, exactly as recorded: 1 = target message
            // key, 2 = encrypted payload, 3 = IV, 4 = secret type
            // enum, 5 = remote key id. Absent facets stay absent, so
            // a relayed parse rebuilds the identical sub-message.
            const inner = new proto_js_1.ProtoWriter().bytesField(1, buildMessageKey(record['targetMessageKey'], 'secretEncryptedMessage.targetMessageKey'));
            const encPayload = optBytes(record['encPayload'], 'secretEncryptedMessage.encPayload');
            if (encPayload !== undefined) {
                inner.bytesField(2, encPayload);
            }
            const encIv = optBytes(record['encIv'], 'secretEncryptedMessage.encIv');
            if (encIv !== undefined) {
                inner.bytesField(3, encIv);
            }
            const secretEncType = optCount(record['secretEncType'], 'secretEncryptedMessage.secretEncType');
            if (secretEncType !== undefined) {
                inner.varintField(4, secretEncType);
            }
            const remoteKeyId = optString(record['remoteKeyId'], 'secretEncryptedMessage.remoteKeyId');
            if (remoteKeyId !== undefined) {
                inner.stringField(5, remoteKeyId);
            }
            writer.bytesField(82, inner.finish());
            return writer.finish();
        }
        case 'pollResult': {
            const input = content.pollResult;
            const record = reqRecord(input, 'pollResult');
            const votesRaw = record['votes'];
            if (!isArrayValue(votesRaw)) {
                fail('invalid-poll-result', 'pollResult.votes must be an array');
            }
            const inner = new proto_js_1.ProtoWriter().stringField(1, reqString(record['name'], 'pollResult.name'));
            // HB-795 add. 16: two vote rows for one option name
            // encoded as two results for the same option. The
            // first row for an option wins; a duplicate does
            // not spend the votes cap either.
            const seenVoteOptions = new Set();
            let voteCount = 0;
            for (const entry of votesRaw) {
                const vote = reqRecord(entry, 'pollResult.votes[]');
                const optionName = reqString(vote['optionName'], 'pollResult.votes[].optionName');
                if (seenVoteOptions.has(optionName)) {
                    continue;
                }
                seenVoteOptions.add(optionName);
                voteCount++;
                checkCollectionCap(voteCount, MAX_POLL_RESULT_VOTES, 'invalid-poll-result', 'pollResult.votes');
                const voteWriter = new proto_js_1.ProtoWriter()
                    .stringField(1, optionName)
                    .varintField(2, BigInt(reqCount(vote['count'], 'pollResult.votes[].count')));
                inner.bytesField(2, voteWriter.finish());
            }
            withContext(inner, 3, input, forwardPatch, depth);
            writer.bytesField(88, inner.finish());
            return writer.finish();
        }
        case 'scheduledCallCreation': {
            const input = content.scheduledCallCreation;
            const record = reqRecord(input, 'scheduledCallCreation');
            const inner = new proto_js_1.ProtoWriter();
            // Schema fields, exactly as recorded: 1 = scheduled
            // timestamp (ms, int64), 2 = call type enum, 3 = title.
            inner.varintField(1, BigInt(reqTimestampMs(record['scheduledTimestampMs'], 'scheduledCallCreation.scheduledTimestampMs')));
            const callType = record['callType'];
            if (callType !== undefined) {
                if (callType !== 'voice' && callType !== 'video') {
                    fail('invalid-scheduled-call', 'scheduledCallCreation.callType must be "voice" or "video" when present', {
                        callType: (0, errors_js_1.safeStringify)(callType)
                    });
                }
                inner.varintField(2, callType === 'video' ? 2 : 1);
            }
            const title = optString(record['title'], 'scheduledCallCreation.title');
            if (title !== undefined) {
                inner.stringField(3, title);
            }
            writer.bytesField(61, inner.finish());
            return writer.finish();
        }
        case 'scheduledCallEdit': {
            const input = content.scheduledCallEdit;
            const record = reqRecord(input, 'scheduledCallEdit');
            const inner = new proto_js_1.ProtoWriter().bytesField(1, buildMessageKey(record['key'], 'scheduledCallEdit.key'));
            const editType = record['editType'];
            if (editType !== undefined) {
                if (editType !== 'cancel') {
                    fail('invalid-scheduled-call', 'scheduledCallEdit.editType must be "cancel" when present (the only edit the schema names)', {
                        editType: (0, errors_js_1.safeStringify)(editType)
                    });
                }
                inner.varintField(2, 1);
            }
            writer.bytesField(65, inner.finish());
            return writer.finish();
        }
        case 'album': {
            const input = content.album;
            const record = reqRecord(input, 'album');
            let imageCount = optCount(record['expectedImageCount'], 'album.expectedImageCount');
            let videoCount = optCount(record['expectedVideoCount'], 'album.expectedVideoCount');
            const albumItems = record['items'];
            if (albumItems !== undefined) {
                if (!isArrayValue(albumItems) || albumItems.length === 0) {
                    fail('invalid-album', 'album.items must be a non-empty array when present');
                }
                let images = 0;
                let videos = 0;
                let itemCount = 0;
                // HB-795 add. 23: the same item listed twice
                // inflated the expected counts the album header
                // announces. Identical items count once (first
                // wins); the cap counts unique items. An item
                // that cannot be keyed structurally is never
                // merged with another.
                const seenAlbumItems = new Set();
                for (const item of albumItems) {
                    const itemKind = (0, exports.contentKindOf)(item);
                    if (itemKind !== 'image' && itemKind !== 'video') {
                        fail('invalid-album', `album items must be image or video content, got "${itemKind}"`);
                    }
                    let itemKey;
                    try {
                        itemKey = JSON.stringify(item, (_key, val) => (val instanceof Uint8Array ? [...val] : val));
                    }
                    catch {
                        itemKey = undefined;
                    }
                    if (itemKey !== undefined) {
                        if (seenAlbumItems.has(itemKey)) {
                            continue;
                        }
                        seenAlbumItems.add(itemKey);
                    }
                    itemCount++;
                    checkCollectionCap(itemCount, MAX_ALBUM_ITEMS, 'invalid-album', 'album.items');
                    if (itemKind === 'image') {
                        images += 1;
                    }
                    else {
                        videos += 1;
                    }
                }
                imageCount = images;
                videoCount = videos;
            }
            if (imageCount === undefined && videoCount === undefined) {
                fail('invalid-album', 'album needs expected counts or an items array');
            }
            const inner = new proto_js_1.ProtoWriter();
            if (imageCount !== undefined) {
                inner.varintField(2, imageCount);
            }
            if (videoCount !== undefined) {
                inner.varintField(3, videoCount);
            }
            withContext(inner, 17, input, forwardPatch, depth);
            writer.bytesField(83, inner.finish());
            return writer.finish();
        }
        case 'contacts': {
            const input = content.contacts;
            const record = reqRecord(input, 'contacts');
            const listRaw = record['list'];
            if (!isArrayValue(listRaw) || listRaw.length === 0) {
                fail('invalid-contacts', 'contacts.list must be a non-empty array of contact cards');
            }
            const cards = [];
            // HB-795 add. 16: the same card listed twice rode
            // the message twice. A card is its (displayName,
            // vcard) pair — keyed as a JSON tuple because both
            // parts may carry any separator character; the
            // first copy wins.
            const seenCards = new Set();
            for (const entry of listRaw) {
                const card = reqRecord(entry, 'contacts.list[]');
                const displayName = reqString(card['displayName'], 'contacts.list[].displayName');
                const vcard = reqString(card['vcard'], 'contacts.list[].vcard');
                const cardKey = JSON.stringify([displayName, vcard]);
                if (seenCards.has(cardKey)) {
                    continue;
                }
                seenCards.add(cardKey);
                checkCollectionCap(cards.length + 1, MAX_CONTACTS, 'invalid-contacts', 'contacts.list');
                cards.push({ displayName, vcard });
            }
            if (cards.length === 1) {
                const card = cards[0];
                const inner = new proto_js_1.ProtoWriter().stringField(1, card.displayName).stringField(16, card.vcard);
                withContext(inner, 17, input, forwardPatch, depth);
                writer.bytesField(4, inner.finish());
                return writer.finish();
            }
            const inner = new proto_js_1.ProtoWriter();
            const displayName = optString(record['displayName'], 'contacts.displayName');
            if (displayName !== undefined) {
                inner.stringField(1, displayName);
            }
            for (const card of cards) {
                const cardWriter = new proto_js_1.ProtoWriter().stringField(1, card.displayName).stringField(16, card.vcard);
                inner.bytesField(2, cardWriter.finish());
            }
            withContext(inner, 17, input, forwardPatch, depth);
            writer.bytesField(13, inner.finish());
            return writer.finish();
        }
        case 'location': {
            const input = content.location;
            const record = reqRecord(input, 'location');
            // HB-729 addendum 26: a foreign key inside the
            // shape record (a typo'd facet) refuses by name
            // instead of vanishing from the encode.
            rejectUnknownShapeKeys(record, LOCATION_KEYS, 'location');
            const latitude = reqFinite(record['latitude'], 'location.latitude');
            const longitude = reqFinite(record['longitude'], 'location.longitude');
            if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
                fail('invalid-location', 'location coordinates are out of range', { latitude, longitude });
            }
            const accuracy = optCount(record['accuracyInMeters'], 'location.accuracyInMeters');
            if (optBool(record['live'], 'location.live') === true) {
                // HB-729 addendum 26: the live wire shape has
                // no name/address slot — stating them used to
                // encode a location silently missing the
                // facets the caller asked for.
                if (record['name'] !== undefined) {
                    fail('invalid-location', 'location.name has no slot in a live location', { what: 'location.name' });
                }
                if (record['address'] !== undefined) {
                    fail('invalid-location', 'location.address has no slot in a live location', { what: 'location.address' });
                }
                const chunks = [fixed64Field(1, latitude), fixed64Field(2, longitude)];
                if (accuracy !== undefined) {
                    chunks.push(new proto_js_1.ProtoWriter().varintField(3, accuracy).finish());
                }
                const caption = optString(record['caption'], 'location.caption');
                if (caption !== undefined) {
                    chunks.push(new proto_js_1.ProtoWriter().stringField(6, caption).finish());
                }
                const context = buildContextInfo(contextPatchOf(input, forwardPatch), depth);
                if (context !== undefined) {
                    chunks.push(new proto_js_1.ProtoWriter().bytesField(17, context).finish());
                }
                writer.bytesField(18, joinBytes(chunks));
                return writer.finish();
            }
            // HB-729 addendum 26: the static wire shape has
            // no caption slot — stating one used to drop it
            // silently.
            if (record['caption'] !== undefined) {
                fail('invalid-location', 'location.caption has no slot in a static location', { what: 'location.caption' });
            }
            const chunks = [fixed64Field(1, latitude), fixed64Field(2, longitude)];
            const name = optString(record['name'], 'location.name');
            if (name !== undefined) {
                chunks.push(new proto_js_1.ProtoWriter().stringField(3, name).finish());
            }
            const address = optString(record['address'], 'location.address');
            if (address !== undefined) {
                chunks.push(new proto_js_1.ProtoWriter().stringField(4, address).finish());
            }
            if (accuracy !== undefined) {
                chunks.push(new proto_js_1.ProtoWriter().varintField(7, accuracy).finish());
            }
            const context = buildContextInfo(contextPatchOf(input, forwardPatch), depth);
            if (context !== undefined) {
                chunks.push(new proto_js_1.ProtoWriter().bytesField(17, context).finish());
            }
            writer.bytesField(5, joinBytes(chunks));
            return writer.finish();
        }
        case 'reaction': {
            const input = content.reaction;
            const record = reqRecord(input, 'reaction');
            const inner = new proto_js_1.ProtoWriter().bytesField(1, buildMessageKey(record['key'], 'reaction.key'));
            inner.stringField(2, reqString(record['text'], 'reaction.text'));
            const senderTimestampMs = optTimestampMs(record['senderTimestampMs'], 'reaction.senderTimestampMs');
            if (senderTimestampMs !== undefined) {
                inner.varintField(4, BigInt(senderTimestampMs));
            }
            writer.bytesField(46, inner.finish());
            return writer.finish();
        }
        case 'buttonReply': {
            const input = content.buttonReply;
            const record = reqRecord(input, 'buttonReply');
            const inner = new proto_js_1.ProtoWriter().stringField(1, reqString(record['selectedButtonId'], 'buttonReply.selectedButtonId'));
            const displayText = optString(record['displayText'], 'buttonReply.displayText');
            if (displayText !== undefined) {
                inner.stringField(2, displayText);
            }
            withContext(inner, 3, input, forwardPatch, depth);
            writer.bytesField(29, inner.finish());
            return writer.finish();
        }
        case 'listReply': {
            const input = content.listReply;
            const record = reqRecord(input, 'listReply');
            const inner = new proto_js_1.ProtoWriter();
            const title = optString(record['title'], 'listReply.title');
            if (title !== undefined) {
                inner.stringField(1, title);
            }
            inner.varintField(2, 1);
            const reply = new proto_js_1.ProtoWriter().stringField(1, reqString(record['selectedRowId'], 'listReply.selectedRowId'));
            inner.bytesField(3, reply.finish());
            withContext(inner, 4, input, forwardPatch, depth);
            const description = optString(record['description'], 'listReply.description');
            if (description !== undefined) {
                inner.stringField(5, description);
            }
            writer.bytesField(39, inner.finish());
            return writer.finish();
        }
        case 'groupInvite': {
            const input = content.groupInvite;
            const record = reqRecord(input, 'groupInvite');
            const inner = new proto_js_1.ProtoWriter()
                .stringField(1, reqGroupAddress(record['groupJid'], 'groupInvite.groupJid'))
                .stringField(2, reqString(record['inviteCode'], 'groupInvite.inviteCode'));
            const inviteExpiration = optEpochSeconds(record['inviteExpiration'], 'groupInvite.inviteExpiration');
            if (inviteExpiration !== undefined) {
                inner.varintField(3, BigInt(inviteExpiration));
            }
            const groupName = optString(record['groupName'], 'groupInvite.groupName');
            if (groupName !== undefined) {
                inner.stringField(4, groupName);
            }
            const caption = optString(record['caption'], 'groupInvite.caption');
            if (caption !== undefined) {
                inner.stringField(6, caption);
            }
            withContext(inner, 7, input, forwardPatch, depth);
            writer.bytesField(28, inner.finish());
            return writer.finish();
        }
        case 'pin': {
            const input = content.pin;
            const record = reqRecord(input, 'pin');
            const type = record['type'];
            if (type !== 'pin' && type !== 'unpin') {
                fail('invalid-pin', 'pin.type must be "pin" or "unpin"');
            }
            const inner = new proto_js_1.ProtoWriter()
                .bytesField(1, buildMessageKey(record['key'], 'pin.key'))
                .varintField(2, type === 'pin' ? 1 : 2);
            const senderTimestampMs = optTimestampMs(record['senderTimestampMs'], 'pin.senderTimestampMs');
            if (senderTimestampMs !== undefined) {
                inner.varintField(3, BigInt(senderTimestampMs));
            }
            writer.bytesField(63, inner.finish());
            return writer.finish();
        }
        case 'product': {
            const input = content.product;
            const record = reqRecord(input, 'product');
            const snapshot = new proto_js_1.ProtoWriter();
            if (record['image'] !== undefined) {
                const image = reqRecord(record['image'], 'product.image');
                const imageWriter = new proto_js_1.ProtoWriter();
                writeMediaCore(imageWriter, image, { url: 1, mimetype: 2, caption: 3, fileSha256: 4, fileLength: 5, mediaKey: 8, fileEncSha256: 9, directPath: 11, mediaKeyTimestamp: 12, jpegThumbnail: 16 }, allowedMediaHosts, 'image');
                snapshot.bytesField(1, imageWriter.finish());
            }
            snapshot.stringField(2, reqString(record['productId'], 'product.productId'));
            snapshot.stringField(3, reqString(record['title'], 'product.title'));
            const description = optString(record['description'], 'product.description');
            if (description !== undefined) {
                snapshot.stringField(4, description);
            }
            const currencyCode = optString(record['currencyCode'], 'product.currencyCode');
            if (currencyCode !== undefined) {
                snapshot.stringField(5, currencyCode);
            }
            const priceAmount1000 = optCount(record['priceAmount1000'], 'product.priceAmount1000');
            if (priceAmount1000 !== undefined) {
                snapshot.varintField(6, BigInt(priceAmount1000));
            }
            const retailerId = optString(record['retailerId'], 'product.retailerId');
            if (retailerId !== undefined) {
                snapshot.stringField(7, retailerId);
            }
            const url = optString(record['url'], 'product.url');
            if (url !== undefined) {
                snapshot.stringField(8, url);
            }
            const inner = new proto_js_1.ProtoWriter().bytesField(1, snapshot.finish());
            const businessOwnerJid = optUserAddress(record['businessOwnerJid'], 'product.businessOwnerJid');
            if (businessOwnerJid !== undefined) {
                inner.stringField(2, businessOwnerJid);
            }
            const body = optString(record['body'], 'product.body');
            if (body !== undefined) {
                inner.stringField(5, body);
            }
            const footer = optString(record['footer'], 'product.footer');
            if (footer !== undefined) {
                inner.stringField(6, footer);
            }
            withContext(inner, 17, input, forwardPatch, depth);
            writer.bytesField(30, inner.finish());
            return writer.finish();
        }
        case 'aiRichResponse': {
            const input = content.aiRichResponse;
            const record = reqRecord(input, 'aiRichResponse');
            const inner = new proto_js_1.ProtoWriter().varintField(1, 1);
            // HB-1066: a stated sub-message list is
            // authoritative (metadata included); the
            // text/additionalTexts surface is the legacy
            // spelling of a text-only list.
            const subsRaw = record['submessages'];
            if (subsRaw !== undefined) {
                if (!isArrayValue(subsRaw) || subsRaw.length === 0) {
                    fail('invalid-rich', 'aiRichResponse.submessages must be a non-empty array when present');
                }
                // Parse surfaces submessages beside the
                // derived text fields; on encode the list
                // is authoritative and a stated
                // additionalTexts must mirror the derived
                // texts exactly, never diverge from them.
                const derivedTexts = [];
                for (const entry of subsRaw) {
                    const subRecord = isRecord(entry) ? entry : undefined;
                    const subText = subRecord?.['messageText'];
                    if (typeof subText === 'string' && subText.length > 0) {
                        derivedTexts.push(subText);
                    }
                }
                const statedExtra = record['additionalTexts'];
                if (statedExtra !== undefined) {
                    const mirrors = isArrayValue(statedExtra) &&
                        statedExtra.length === Math.max(derivedTexts.length - 1, 0) &&
                        statedExtra.every((value, index) => value === derivedTexts[index + 1]);
                    if (!mirrors) {
                        fail('invalid-rich', 'aiRichResponse.additionalTexts must mirror the sub-message texts when submessages are stated');
                    }
                }
                checkCollectionCap(subsRaw.length, MAX_RICH_SUBMESSAGES, 'invalid-rich', 'aiRichResponse.submessages');
                for (const [index, entry] of subsRaw.entries()) {
                    const sub = reqRecord(entry, `aiRichResponse.submessages[${index}]`);
                    const typeRaw = sub['messageType'];
                    const textRaw = sub['messageText'];
                    if (typeRaw !== undefined && (!Number.isInteger(typeRaw) || typeRaw < 0)) {
                        fail('invalid-rich', `aiRichResponse.submessages[${index}].messageType must be a non-negative integer`, { index });
                    }
                    if (textRaw !== undefined && (typeof textRaw !== 'string' || textRaw.length === 0 || (0, safe_render_js_1.hasLoneSurrogate)(textRaw))) {
                        fail('invalid-rich', `aiRichResponse.submessages[${index}].messageText must be a non-empty string`, { index });
                    }
                    const metadata = validateRichMetadata(sub, `aiRichResponse.submessages[${index}]`);
                    if (typeRaw === undefined && textRaw === undefined && Object.keys(metadata).length === 0) {
                        fail('invalid-rich', `aiRichResponse.submessages[${index}] carries neither a type, a text, nor metadata`, { index });
                    }
                    const normalized = { messageType: typeRaw ?? 2, ...metadata };
                    if (textRaw !== undefined) {
                        normalized.messageText = textRaw;
                    }
                    inner.bytesField(2, buildRichSubmessageBytes(normalized));
                }
            }
            else {
                const texts = [record['text']];
                const extra = record['additionalTexts'];
                if (extra !== undefined) {
                    if (!isArrayValue(extra)) {
                        fail('invalid-shape', 'aiRichResponse.additionalTexts must be an array of strings when present');
                    }
                    for (const entry of extra) {
                        texts.push(entry);
                        checkCollectionCap(texts.length, MAX_RICH_SUBMESSAGES, 'invalid-rich', 'aiRichResponse');
                    }
                }
                if (texts.length > MAX_RICH_SUBMESSAGES) {
                    fail('invalid-rich', `aiRichResponse carries at most ${MAX_RICH_SUBMESSAGES} text sub-messages, got ${texts.length}`, {
                        count: texts.length
                    });
                }
                for (const [index, text] of texts.entries()) {
                    const sub = new proto_js_1.ProtoWriter()
                        .varintField(1, 2)
                        .stringField(3, reqString(text, index === 0 ? 'aiRichResponse.text' : `aiRichResponse.additionalTexts[${index - 1}]`));
                    inner.bytesField(2, sub.finish());
                }
            }
            if (record['unifiedResponse'] !== undefined) {
                inner.bytesField(3, buildUnifiedResponseBytes(validateUnifiedResponse(record['unifiedResponse'], 'aiRichResponse.unifiedResponse')));
            }
            withContext(inner, 4, input, forwardPatch, depth);
            writer.bytesField(97, inner.finish());
            return writer.finish();
        }
        case 'richTagCard': {
            const card = validateRichTagCardInput(content.richTagCard);
            const rich = new proto_js_1.ProtoWriter().varintField(1, 1);
            for (const sub of card.submessages) {
                rich.bytesField(2, buildRichSubmessageBytes(sub));
            }
            if (card.unifiedResponse !== undefined) {
                rich.bytesField(3, buildUnifiedResponseBytes(card.unifiedResponse));
            }
            // The recorded forward stamp: score 1, forwarded, the bot
            // JID, and the META_AI forward origin (enum value 4).
            const context = new proto_js_1.ProtoWriter()
                .varintField(21, 1)
                .boolField(22, true)
                .bytesField(56, new proto_js_1.ProtoWriter().stringField(2, card.botJid).finish())
                .varintField(67, 4);
            rich.bytesField(4, context.finish());
            const innerMessage = new proto_js_1.ProtoWriter().bytesField(97, rich.finish()).finish();
            writer.bytesField(104, new proto_js_1.ProtoWriter().bytesField(1, innerMessage).finish());
            return writer.finish();
        }
        case 'sharePhoneNumber': {
            const inner = new proto_js_1.ProtoWriter().varintField(2, 11);
            writer.bytesField(12, inner.finish());
            return writer.finish();
        }
        case 'requestPhoneNumber': {
            writer.bytesField(54, new proto_js_1.ProtoWriter().finish());
            return writer.finish();
        }
        case 'forward': {
            const input = content.forward;
            const record = reqRecord(input, 'forward');
            if (record['content'] === undefined) {
                fail('invalid-forward', 'forward.content is required');
            }
            const score = optCount(record['score'], 'forward.score');
            // HB-795 addendum 89: the group status mark crosses
            // the forward layer in the patch — the inner shape
            // stamps field 66 exactly as an unforwarded post
            // does, and the wrapper verdict judges the inner
            // shape through this layer.
            const patch = {
                isForwarded: true,
                ...(score !== undefined ? { forwardingScore: score } : {}),
                ...(forwardPatch?.isGroupStatus === true ? { isGroupStatus: true } : {})
            };
            return encodeShape(record['content'], patch, depth + 1, allowedMediaHosts);
        }
        case 'delete': {
            const input = content.delete;
            const record = reqRecord(input, 'delete');
            const inner = new proto_js_1.ProtoWriter().bytesField(1, buildMessageKey(record['key'], 'delete.key')).varintField(2, 0);
            writer.bytesField(12, inner.finish());
            return writer.finish();
        }
        case 'disappearingSetting': {
            const input = content.disappearingSetting;
            const record = reqRecord(input, 'disappearingSetting');
            const inner = new proto_js_1.ProtoWriter()
                .varintField(2, 3)
                .varintField(4, reqCount(record['expirationSeconds'], 'disappearingSetting.expirationSeconds'));
            const settingTimestamp = optCount(record['settingTimestamp'], 'disappearingSetting.settingTimestamp');
            if (settingTimestamp !== undefined) {
                inner.varintField(5, BigInt(settingTimestamp));
            }
            writer.bytesField(12, inner.finish());
            return writer.finish();
        }
        case 'limitSharing': {
            const input = content.limitSharing;
            const record = reqRecord(input, 'limitSharing');
            const sharingLimited = optBool(record['sharingLimited'], 'limitSharing.sharingLimited');
            if (sharingLimited === undefined) {
                fail('invalid-limit-sharing', 'limitSharing.sharingLimited is required');
            }
            const limit = new proto_js_1.ProtoWriter().boolField(1, sharingLimited);
            const trigger = optCount(record['trigger'], 'limitSharing.trigger');
            if (trigger !== undefined) {
                limit.varintField(2, trigger);
            }
            if (optBool(record['initiatedByMe'], 'limitSharing.initiatedByMe') === true) {
                limit.boolField(4, true);
            }
            const inner = new proto_js_1.ProtoWriter().varintField(2, 27).bytesField(24, limit.finish());
            writer.bytesField(12, inner.finish());
            return writer.finish();
        }
        case 'appStateSyncKeyRequest': {
            // HB-1035 addendum 26: protocol message type 7,
            // field 8 carries the request; each named key is
            // one AppStateSyncKeyId (field 1: keyId bytes).
            const input = content.appStateSyncKeyRequest;
            const record = reqRecord(input, 'appStateSyncKeyRequest');
            const keyIds = record['keyIds'];
            if (!isArrayValue(keyIds) || keyIds.length === 0 || keyIds.length > 16) {
                fail('invalid-app-state-key-request', 'appStateSyncKeyRequest.keyIds must name 1..16 keys');
            }
            const request = new proto_js_1.ProtoWriter();
            for (const keyId of keyIds) {
                const bytes = reqBytes(keyId, 'appStateSyncKeyRequest.keyIds[]');
                if (bytes.length > 1024) {
                    fail('invalid-app-state-key-request', 'appStateSyncKeyRequest.keyIds[] must be at most 1024 bytes');
                }
                request.bytesField(1, new proto_js_1.ProtoWriter().bytesField(1, bytes).finish());
            }
            const inner = new proto_js_1.ProtoWriter().varintField(2, 7).bytesField(8, request.finish());
            writer.bytesField(12, inner.finish());
            return writer.finish();
        }
        case 'chatTheme': {
            const input = content.chatTheme;
            const record = reqRecord(input, 'chatTheme');
            const inner = new proto_js_1.ProtoWriter().varintField(2, 34).bytesField(30, buildChatThemeSettingBytes(record));
            writer.bytesField(12, inner.finish());
            return writer.finish();
        }
        case 'memberLabel': {
            const input = content.memberLabel;
            const validated = validateMemberLabelInput(input, 'memberLabel');
            const inner = new proto_js_1.ProtoWriter().varintField(2, 30).bytesField(27, buildMemberLabelBytes(validated));
            writer.bytesField(12, inner.finish());
            return writer.finish();
        }
        case 'statusMention': {
            const input = content.statusMention;
            const record = reqRecord(input, 'statusMention');
            // The group flag selects stanza meta, not proto
            // bytes; it still takes the boolean verdict here.
            optBool(record['group'], 'statusMention.group');
            const inner = new proto_js_1.ProtoWriter()
                .bytesField(1, buildMessageKey(record['key'], 'statusMention.key'))
                .varintField(2, 25);
            writer.bytesField(12, inner.finish());
            return writer.finish();
        }
        case 'stickerAudio': {
            const input = content.stickerAudio;
            const record = reqRecord(input, 'stickerAudio');
            const sticker = reqRecord(record['sticker'], 'stickerAudio.sticker');
            const audio = reqRecord(record['audio'], 'stickerAudio.audio');
            const soundSha256 = optString(record['soundSha256'], 'stickerAudio.soundSha256');
            if (soundSha256 !== undefined && !/^[0-9a-f]{64}$/i.test(soundSha256)) {
                fail('invalid-sound-sticker', 'stickerAudio.soundSha256 must be 64 hex characters');
            }
            const inner = new proto_js_1.ProtoWriter();
            const stickerBytesSnapshot = writeMediaCore(inner, sticker, { url: 1, fileSha256: 2, fileEncSha256: 3, mediaKey: 4, mimetype: 5, directPath: 8, fileLength: 9, mediaKeyTimestamp: 10 }, allowedMediaHosts, 'sticker');
            // HB-1041 addendum 1: the sticker half is a
            // sticker message — its canvas and animation
            // facts encode exactly as the plain sticker
            // shape encodes them. The width/height were
            // never written and isAnimated was stamped
            // true unconditionally, so a static sound
            // sticker published as animated and
            // dimensionless whatever its bytes said.
            // HB-1073 addendum 21: the same byte
            // judgement as the plain sticker builder
            // (stickerFactsOf).
            const stickerFacts = stickerFactsOf(sticker['width'], sticker['height'], sticker['isAnimated'], stickerBytesSnapshot, 'stickerAudio.sticker');
            if (stickerFacts.height !== undefined) {
                inner.varintField(6, stickerFacts.height);
            }
            if (stickerFacts.width !== undefined) {
                inner.varintField(7, stickerFacts.width);
            }
            if (stickerFacts.isAnimated === true) {
                inner.boolField(13, true);
            }
            if (optBool(sticker['isAvatar'], 'stickerAudio.sticker.isAvatar') === true) {
                inner.boolField(19, true);
            }
            if (optBool(sticker['isLottie'], 'stickerAudio.sticker.isLottie') === true) {
                inner.boolField(21, true);
            }
            const stickerEmojis = optMediaText(sticker['emojis'], 'stickerAudio.sticker.emojis');
            if (stickerEmojis !== undefined) {
                inner.stringField(25, stickerEmojis);
            }
            const audioWriter = new proto_js_1.ProtoWriter();
            const mediaBytesSnapshot = writeMediaCore(audioWriter, audio, { url: 1, mimetype: 2, fileSha256: 3, fileLength: 4, mediaKey: 7, fileEncSha256: 8, directPath: 9, mediaKeyTimestamp: 10 }, allowedMediaHosts, 'audio');
            // HB-957 addendum 9 (fix1738): the sound link
            // is judged wherever the bytes are held. The
            // receiver ties sticker to audio through the
            // EXIF sound-sha256, so a sticker linked to
            // audio A encoded beside audio B played the
            // wrong sound (or none), and a sticker with no
            // EXIF link encoded as a sound sticker at all.
            // EXIF, claim and the audio hash must agree;
            // a parseable WebP without the link refuses.
            const audioHash = mediaBytesSnapshot === undefined ? undefined : sha256BytesHex(mediaBytesSnapshot);
            if (soundSha256 !== undefined && audioHash !== undefined && soundSha256.toLowerCase() !== audioHash) {
                fail('invalid-sound-sticker', 'stickerAudio.soundSha256 does not match the audio bytes');
            }
            if (stickerBytesSnapshot !== undefined) {
                const exifHash = (0, sticker_exif_js_1.readSoundSha256FromWebP)(stickerBytesSnapshot);
                if (exifHash === undefined) {
                    if ((0, sticker_exif_js_1.webpCanvasSize)(stickerBytesSnapshot) !== undefined) {
                        fail('invalid-sound-sticker', 'stickerAudio sticker carries no EXIF sound-sha256 link');
                    }
                }
                else {
                    if (audioHash !== undefined && exifHash.toLowerCase() !== audioHash) {
                        fail('invalid-sound-sticker', 'stickerAudio sticker EXIF sound-sha256 does not match the audio bytes');
                    }
                    if (soundSha256 !== undefined && exifHash.toLowerCase() !== soundSha256.toLowerCase()) {
                        fail('invalid-sound-sticker', 'stickerAudio.soundSha256 does not match the sticker EXIF sound-sha256');
                    }
                }
            }
            const seconds = mediaSecondsOf(audio['seconds'], mediaBytesSnapshot, 'stickerAudio.audio.seconds');
            if (seconds !== undefined) {
                audioWriter.varintField(5, seconds);
            }
            if (optBool(audio['ptt'], 'stickerAudio.audio.ptt') === true) {
                audioWriter.boolField(6, true);
            }
            const stickerAudioWaveform = optWaveformBytes(audio['waveform'], 'stickerAudio.audio.waveform');
            if (stickerAudioWaveform !== undefined) {
                audioWriter.bytesField(19, stickerAudioWaveform);
            }
            withContext(inner, 17, input, forwardPatch, depth);
            inner.bytesField(26, audioWriter.finish());
            writer.bytesField(26, inner.finish());
            return writer.finish();
        }
        case 'stickerPack': {
            const input = content.stickerPack;
            const record = reqRecord(input, 'stickerPack');
            const stickersRaw = record['stickers'];
            if (!isArrayValue(stickersRaw) || stickersRaw.length === 0) {
                fail('invalid-sticker-pack', 'stickerPack.stickers must be a non-empty array');
            }
            const inner = new proto_js_1.ProtoWriter()
                .stringField(1, reqString(record['stickerPackId'], 'stickerPack.stickerPackId'))
                .stringField(2, reqString(record['name'], 'stickerPack.name'))
                .stringField(3, reqString(record['publisher'], 'stickerPack.publisher'));
            // HB-795 add. 23: a sticker listed twice (or one
            // emoji listed twice on a sticker) encoded twice.
            // Stickers dedupe by fileName when stated, else by
            // their encoded bytes; emojis dedupe per sticker.
            // First copy wins, caps count unique entries.
            const seenStickers = new Set();
            let stickerCount = 0;
            let emojiTotal = 0;
            for (const entry of stickersRaw) {
                const sticker = reqRecord(entry, 'stickerPack.stickers[]');
                const stickerWriter = new proto_js_1.ProtoWriter();
                // HB-1018 addendum 110: a sticker file name is
                // a media file name a host may store by — it
                // takes the document plain-name domain, not a
                // bare string.
                const fileNameRaw = optString(sticker['fileName'], 'stickerPack.stickers[].fileName');
                const fileName = fileNameRaw === undefined ? undefined : reqMediaFileName(fileNameRaw, 'stickerPack.stickers[].fileName');
                if (fileName !== undefined) {
                    stickerWriter.stringField(1, fileName);
                }
                if (optBool(sticker['isAnimated'], 'stickerPack.stickers[].isAnimated') === true) {
                    stickerWriter.boolField(2, true);
                }
                const emojisRaw = sticker['emojis'];
                if (emojisRaw !== undefined) {
                    if (!isArrayValue(emojisRaw)) {
                        fail('invalid-sticker-pack', 'stickerPack.stickers[].emojis must be an array of strings');
                    }
                    const seenEmojis = new Set();
                    let emojiCount = 0;
                    for (const emoji of emojisRaw) {
                        if (typeof emoji !== 'string' || (0, safe_render_js_1.hasLoneSurrogate)(emoji)) {
                            fail('invalid-sticker-pack', 'stickerPack.stickers[].emojis entries must be strings');
                        }
                        if (seenEmojis.has(emoji)) {
                            continue;
                        }
                        seenEmojis.add(emoji);
                        emojiCount++;
                        emojiTotal++;
                        checkCollectionCap(emojiCount, MAX_STICKER_EMOJIS, 'invalid-sticker-pack', 'stickerPack.stickers[].emojis');
                        checkCollectionCap(emojiTotal, MAX_STICKER_EMOJIS_TOTAL, 'invalid-sticker-pack', 'stickerPack emojis total');
                        stickerWriter.stringField(3, emoji);
                    }
                }
                const stickerBytes = stickerWriter.finish();
                const stickerKey = fileName !== undefined ? `name:${fileName}` : `bytes:${sha256BytesHex(stickerBytes)}`;
                if (seenStickers.has(stickerKey)) {
                    continue;
                }
                seenStickers.add(stickerKey);
                stickerCount++;
                checkCollectionCap(stickerCount, MAX_STICKER_PACK_STICKERS, 'invalid-sticker-pack', 'stickerPack.stickers');
                inner.bytesField(4, stickerBytes);
            }
            const fileLength = optCount(record['fileLength'], 'stickerPack.fileLength');
            // HB-974 addendum 64: the pack fileLength names a
            // downloadable blob and takes the media core's
            // 1..1GiB domain.
            if (fileLength !== undefined && (fileLength < 1 || fileLength > MAX_MEDIA_FILE_LENGTH)) {
                fail('invalid-number', `stickerPack.fileLength must name a downloadable blob of 1 to ${MAX_MEDIA_FILE_LENGTH} bytes`, { what: 'stickerPack.fileLength' });
            }
            if (fileLength !== undefined) {
                inner.varintField(5, BigInt(fileLength));
            }
            const fileSha256 = optBytes(record['fileSha256'], 'stickerPack.fileSha256', 32);
            if (fileSha256 !== undefined) {
                inner.bytesField(6, fileSha256);
            }
            // HB-1018 addendum 110: pack caption and
            // description are media display text and take
            // the media-text domain (cap + control refusal).
            const caption = optMediaText(record['caption'], 'stickerPack.caption');
            if (caption !== undefined) {
                inner.stringField(10, caption);
            }
            withContext(inner, 11, input, forwardPatch, depth);
            const packDescription = optMediaText(record['packDescription'], 'stickerPack.packDescription');
            if (packDescription !== undefined) {
                inner.stringField(12, packDescription);
            }
            // HB-1088 allocation: the recorded upload facets
            // (fields 7-9, 13-22) a prepared pack carries —
            // the encoder used to drop them, so a builder's
            // uploaded pack could not be relayed whole.
            const fileEncSha256 = optBytes(record['fileEncSha256'], 'stickerPack.fileEncSha256', 32);
            if (fileEncSha256 !== undefined) {
                inner.bytesField(7, fileEncSha256);
            }
            const mediaKey = optBytes(record['mediaKey'], 'stickerPack.mediaKey', 32);
            if (mediaKey !== undefined) {
                inner.bytesField(8, mediaKey);
            }
            const directPath = optString(record['directPath'], 'stickerPack.directPath');
            if (directPath !== undefined) {
                inner.stringField(9, directPath);
            }
            const mediaKeyTimestamp = optEpochSeconds(record['mediaKeyTimestamp'], 'stickerPack.mediaKeyTimestamp');
            if (mediaKeyTimestamp !== undefined) {
                inner.varintField(13, BigInt(mediaKeyTimestamp));
            }
            const trayIconFileName = optString(record['trayIconFileName'], 'stickerPack.trayIconFileName');
            if (trayIconFileName !== undefined) {
                inner.stringField(14, reqMediaFileName(trayIconFileName, 'stickerPack.trayIconFileName'));
            }
            const thumbnailDirectPath = optString(record['thumbnailDirectPath'], 'stickerPack.thumbnailDirectPath');
            if (thumbnailDirectPath !== undefined) {
                inner.stringField(15, thumbnailDirectPath);
            }
            const thumbnailSha256 = optBytes(record['thumbnailSha256'], 'stickerPack.thumbnailSha256', 32);
            if (thumbnailSha256 !== undefined) {
                inner.bytesField(16, thumbnailSha256);
            }
            const thumbnailEncSha256 = optBytes(record['thumbnailEncSha256'], 'stickerPack.thumbnailEncSha256', 32);
            if (thumbnailEncSha256 !== undefined) {
                inner.bytesField(17, thumbnailEncSha256);
            }
            const thumbnailHeight = optCount(record['thumbnailHeight'], 'stickerPack.thumbnailHeight');
            if (thumbnailHeight !== undefined) {
                inner.varintField(18, BigInt(thumbnailHeight));
            }
            const thumbnailWidth = optCount(record['thumbnailWidth'], 'stickerPack.thumbnailWidth');
            if (thumbnailWidth !== undefined) {
                inner.varintField(19, BigInt(thumbnailWidth));
            }
            const imageDataHash = optString(record['imageDataHash'], 'stickerPack.imageDataHash');
            if (imageDataHash !== undefined) {
                inner.stringField(20, imageDataHash);
            }
            const stickerPackSize = optCount(record['stickerPackSize'], 'stickerPack.stickerPackSize');
            if (stickerPackSize !== undefined) {
                inner.varintField(21, BigInt(stickerPackSize));
            }
            const stickerPackOrigin = optCount(record['stickerPackOrigin'], 'stickerPack.stickerPackOrigin');
            if (stickerPackOrigin !== undefined) {
                inner.varintField(22, BigInt(stickerPackOrigin));
            }
            writer.bytesField(86, inner.finish());
            return writer.finish();
        }
        case 'splitPaymentUpdate': {
            const input = content.splitPaymentUpdate;
            const record = reqRecord(input, 'splitPaymentUpdate');
            const inner = new proto_js_1.ProtoWriter().stringField(1, reqString(record['splitId'], 'splitPaymentUpdate.splitId'));
            const participantJid = optString(record['participantJid'], 'splitPaymentUpdate.participantJid');
            if (participantJid !== undefined) {
                // HB-953 addendum 11 (fix1712): the
                // participant is a user address like
                // every other participant field — a
                // group or ghost participant encoded
                // verbatim and committed as a success
                // no peer could resolve.
                if (!isDigitAuthorAddress(participantJid)) {
                    fail('invalid-message-key', 'splitPaymentUpdate.participantJid must be a user address', {
                        what: 'splitPaymentUpdate.participantJid'
                    });
                }
                inner.stringField(2, participantJid);
            }
            writer.bytesField(128, inner.finish());
            return writer.finish();
        }
        case 'music': {
            const input = content.music;
            const record = reqRecord(input, 'music');
            const inner = new proto_js_1.ProtoWriter();
            if (record['embeddedMusic'] !== undefined) {
                const embedded = reqRecord(record['embeddedMusic'], 'music.embeddedMusic');
                const embeddedWriter = new proto_js_1.ProtoWriter();
                const embeddedStrings = [
                    [1, 'musicContentMediaId'],
                    [2, 'songId'],
                    [3, 'author'],
                    [4, 'title'],
                    [5, 'artworkDirectPath'],
                    [8, 'artistAttribution']
                ];
                for (const [field, key] of embeddedStrings) {
                    const value = optString(embedded[key], `music.embeddedMusic.${key}`);
                    if (value !== undefined) {
                        embeddedWriter.stringField(field, value);
                    }
                }
                const artworkSha256 = optBytes(embedded['artworkSha256'], 'music.embeddedMusic.artworkSha256', 32);
                if (artworkSha256 !== undefined) {
                    embeddedWriter.bytesField(6, artworkSha256);
                }
                const artworkEncSha256 = optBytes(embedded['artworkEncSha256'], 'music.embeddedMusic.artworkEncSha256', 32);
                if (artworkEncSha256 !== undefined) {
                    embeddedWriter.bytesField(7, artworkEncSha256);
                }
                const countryBlocklist = optBytes(embedded['countryBlocklist'], 'music.embeddedMusic.countryBlocklist');
                if (countryBlocklist !== undefined) {
                    embeddedWriter.bytesField(9, countryBlocklist);
                }
                if (optBool(embedded['isExplicit'], 'music.embeddedMusic.isExplicit') === true) {
                    embeddedWriter.boolField(10, true);
                }
                const artworkMediaKey = optBytes(embedded['artworkMediaKey'], 'music.embeddedMusic.artworkMediaKey', 32);
                if (artworkMediaKey !== undefined) {
                    embeddedWriter.bytesField(11, artworkMediaKey);
                }
                const songStart = optCount(embedded['musicSongStartTimeInMs'], 'music.embeddedMusic.musicSongStartTimeInMs');
                if (songStart !== undefined) {
                    embeddedWriter.varintField(12, BigInt(songStart));
                }
                const derivedStart = optCount(embedded['derivedContentStartTimeInMs'], 'music.embeddedMusic.derivedContentStartTimeInMs');
                if (derivedStart !== undefined) {
                    embeddedWriter.varintField(13, BigInt(derivedStart));
                }
                inner.bytesField(1, embeddedWriter.finish());
            }
            const songUri = optString(record['songUri'], 'music.songUri');
            if (songUri !== undefined) {
                inner.stringField(2, songUri);
            }
            const artworkUri = optString(record['artworkUri'], 'music.artworkUri');
            if (artworkUri !== undefined) {
                inner.stringField(3, artworkUri);
            }
            const style = optCount(record['style'], 'music.style');
            if (style !== undefined) {
                inner.varintField(4, BigInt(style));
            }
            withContext(inner, 5, input, forwardPatch, depth);
            if (record['lyrics'] !== undefined) {
                const lyrics = reqRecord(record['lyrics'], 'music.lyrics');
                const linesRaw = lyrics['lines'];
                if (!isArrayValue(linesRaw)) {
                    fail('invalid-music', 'music.lyrics.lines must be an array');
                }
                checkCollectionCap(linesRaw.length, MAX_MUSIC_LYRIC_LINES, 'invalid-music', 'music.lyrics.lines');
                const lyricsWriter = new proto_js_1.ProtoWriter();
                for (const entry of linesRaw) {
                    const line = reqRecord(entry, 'music.lyrics.lines[]');
                    const lineWriter = new proto_js_1.ProtoWriter();
                    const startTime = optCount(line['startTimeInMs'], 'music.lyrics.lines[].startTimeInMs');
                    if (startTime !== undefined) {
                        lineWriter.varintField(1, BigInt(startTime));
                    }
                    const endTime = optCount(line['endTimeInMs'], 'music.lyrics.lines[].endTimeInMs');
                    if (endTime !== undefined) {
                        lineWriter.varintField(2, BigInt(endTime));
                    }
                    const text = optString(line['text'], 'music.lyrics.lines[].text');
                    if (text !== undefined) {
                        lineWriter.stringField(3, text);
                    }
                    const offsetsRaw = line['wordOffsets'];
                    if (offsetsRaw !== undefined) {
                        if (!isArrayValue(offsetsRaw)) {
                            fail('invalid-music', 'music.lyrics.lines[].wordOffsets must be an array');
                        }
                        checkCollectionCap(offsetsRaw.length, MAX_MUSIC_WORD_OFFSETS, 'invalid-music', 'music.lyrics.lines[].wordOffsets');
                        for (const offsetEntry of offsetsRaw) {
                            const offset = reqRecord(offsetEntry, 'music.lyrics.lines[].wordOffsets[]');
                            const offsetWriter = new proto_js_1.ProtoWriter();
                            const startIndex = optCount(offset['startIndex'], 'music.lyrics.lines[].wordOffsets[].startIndex');
                            if (startIndex !== undefined) {
                                offsetWriter.varintField(1, BigInt(startIndex));
                            }
                            const endIndex = optCount(offset['endIndex'], 'music.lyrics.lines[].wordOffsets[].endIndex');
                            if (endIndex !== undefined) {
                                offsetWriter.varintField(2, BigInt(endIndex));
                            }
                            const startOffsetMs = optCount(offset['startOffsetMs'], 'music.lyrics.lines[].wordOffsets[].startOffsetMs');
                            if (startOffsetMs !== undefined) {
                                offsetWriter.varintField(3, BigInt(startOffsetMs));
                            }
                            const endOffsetMs = optCount(offset['endOffsetMs'], 'music.lyrics.lines[].wordOffsets[].endOffsetMs');
                            if (endOffsetMs !== undefined) {
                                offsetWriter.varintField(4, BigInt(endOffsetMs));
                            }
                            lineWriter.bytesField(4, offsetWriter.finish());
                        }
                    }
                    lyricsWriter.bytesField(1, lineWriter.finish());
                }
                inner.bytesField(6, lyricsWriter.finish());
            }
            writer.bytesField(129, inner.finish());
            return writer.finish();
        }
        case 'statusLinkPreview': {
            const input = content.statusLinkPreview;
            const record = reqRecord(input, 'statusLinkPreview');
            const style = optCount(record['style'], 'statusLinkPreview.style');
            if (style === undefined || style > 3) {
                return fail('invalid-status-link-preview', 'statusLinkPreview.style must be a recorded style value (0..3)');
            }
            const inner = new proto_js_1.ProtoWriter().varintField(1, BigInt(style));
            writer.bytesField(130, inner.finish());
            return writer.finish();
        }
        case 'botPlatformRegistrationSuccess': {
            const input = content.botPlatformRegistrationSuccess;
            const record = reqRecord(input, 'botPlatformRegistrationSuccess');
            const messageRaw = record['message'];
            if (messageRaw === undefined) {
                fail('invalid-bot-registration', 'botPlatformRegistrationSuccess.message is required');
            }
            const inner = new proto_js_1.ProtoWriter().bytesField(1, encodeShape(messageRaw, forwardPatch, depth + 1, allowedMediaHosts));
            writer.bytesField(131, inner.finish());
            return writer.finish();
        }
        case 'botForwarded': {
            const input = content.botForwarded;
            const record = reqRecord(input, 'botForwarded');
            const messageRaw = record['message'];
            if (messageRaw === undefined) {
                fail('invalid-bot-forwarded', 'botForwarded.message is required');
            }
            const inner = new proto_js_1.ProtoWriter().bytesField(1, encodeShape(messageRaw, forwardPatch, depth + 1, allowedMediaHosts));
            writer.bytesField(104, inner.finish());
            return writer.finish();
        }
        case 'newsletterFollowerInvite': {
            const input = content.newsletterFollowerInvite;
            const record = reqRecord(input, 'newsletterFollowerInvite');
            const inner = new proto_js_1.ProtoWriter().stringField(1, reqNewsletterAddress(record['newsletterJid'], 'newsletterFollowerInvite.newsletterJid'));
            const newsletterName = optString(record['newsletterName'], 'newsletterFollowerInvite.newsletterName');
            if (newsletterName !== undefined) {
                inner.stringField(2, newsletterName);
            }
            const jpegThumbnail = optThumbnailBytes(record['jpegThumbnail'], 'newsletterFollowerInvite.jpegThumbnail');
            if (jpegThumbnail !== undefined) {
                inner.bytesField(3, jpegThumbnail);
            }
            const caption = optString(record['caption'], 'newsletterFollowerInvite.caption');
            if (caption !== undefined) {
                inner.stringField(4, caption);
            }
            withContext(inner, 5, input, forwardPatch, depth);
            writer.bytesField(113, inner.finish());
            return writer.finish();
        }
        case 'newsletterAdminInvite': {
            const input = content.newsletterAdminInvite;
            const record = reqRecord(input, 'newsletterAdminInvite');
            const inner = new proto_js_1.ProtoWriter().stringField(1, reqNewsletterAddress(record['newsletterJid'], 'newsletterAdminInvite.newsletterJid'));
            const newsletterName = optString(record['newsletterName'], 'newsletterAdminInvite.newsletterName');
            if (newsletterName !== undefined) {
                inner.stringField(2, newsletterName);
            }
            const jpegThumbnail = optThumbnailBytes(record['jpegThumbnail'], 'newsletterAdminInvite.jpegThumbnail');
            if (jpegThumbnail !== undefined) {
                inner.bytesField(3, jpegThumbnail);
            }
            const caption = optString(record['caption'], 'newsletterAdminInvite.caption');
            if (caption !== undefined) {
                inner.stringField(4, caption);
            }
            const inviteExpiration = optEpochSeconds(record['inviteExpiration'], 'newsletterAdminInvite.inviteExpiration');
            if (inviteExpiration !== undefined) {
                inner.varintField(5, BigInt(inviteExpiration));
            }
            withContext(inner, 6, input, forwardPatch, depth);
            writer.bytesField(78, inner.finish());
            return writer.finish();
        }
        case 'statusNotification': {
            const input = content.statusNotification;
            const record = reqRecord(input, 'statusNotification');
            const inner = new proto_js_1.ProtoWriter();
            if (record['responseMessageKey'] !== undefined) {
                inner.bytesField(1, buildMessageKey(record['responseMessageKey'], 'statusNotification.responseMessageKey'));
            }
            if (record['originalMessageKey'] !== undefined) {
                inner.bytesField(2, buildMessageKey(record['originalMessageKey'], 'statusNotification.originalMessageKey'));
            }
            const type = optCount(record['type'], 'statusNotification.type');
            if (type !== undefined) {
                if (type > 4) {
                    fail('invalid-status-notification', 'statusNotification.type must be a recorded type value (0..4)');
                }
                inner.varintField(3, BigInt(type));
            }
            writer.bytesField(98, inner.finish());
            return writer.finish();
        }
        case 'statusQuoted': {
            const input = content.statusQuoted;
            const record = reqRecord(input, 'statusQuoted');
            const inner = new proto_js_1.ProtoWriter();
            const type = optCount(record['type'], 'statusQuoted.type');
            if (type !== undefined) {
                if (type !== 1) {
                    fail('invalid-status-quoted', 'statusQuoted.type must be the recorded QUESTION_ANSWER value (1)');
                }
                inner.varintField(1, BigInt(type));
            }
            const text = optString(record['text'], 'statusQuoted.text');
            if (text !== undefined) {
                inner.stringField(2, text);
            }
            const thumbnail = optThumbnailBytes(record['thumbnail'], 'statusQuoted.thumbnail');
            if (thumbnail !== undefined) {
                inner.bytesField(3, thumbnail);
            }
            if (record['originalStatusId'] !== undefined) {
                inner.bytesField(4, buildMessageKey(record['originalStatusId'], 'statusQuoted.originalStatusId'));
            }
            writer.bytesField(109, inner.finish());
            return writer.finish();
        }
        case 'statusStickerInteraction': {
            const input = content.statusStickerInteraction;
            const record = reqRecord(input, 'statusStickerInteraction');
            const inner = new proto_js_1.ProtoWriter();
            if (record['key'] !== undefined) {
                inner.bytesField(1, buildMessageKey(record['key'], 'statusStickerInteraction.key'));
            }
            const stickerKey = optString(record['stickerKey'], 'statusStickerInteraction.stickerKey');
            if (stickerKey !== undefined) {
                inner.stringField(2, stickerKey);
            }
            const type = optCount(record['type'], 'statusStickerInteraction.type');
            if (type !== undefined) {
                if (type > 1) {
                    fail('invalid-status-sticker-interaction', 'statusStickerInteraction.type must be a recorded type value (0..1)');
                }
                inner.varintField(3, BigInt(type));
            }
            writer.bytesField(110, inner.finish());
            return writer.finish();
        }
        case 'interactive': {
            const input = content.interactive;
            writer.bytesField(45, encodeInteractive(input, forwardPatch, true, depth));
            return writer.finish();
        }
        case 'buttons': {
            const input = content.buttons;
            const record = reqRecord(input, 'buttons');
            const buttonsRaw = record['buttons'];
            if (!isArrayValue(buttonsRaw) || buttonsRaw.length === 0) {
                fail('invalid-interactive', 'buttons.buttons must be a non-empty array');
            }
            const inner = new proto_js_1.ProtoWriter().stringField(6, reqString(record['contentText'], 'buttons.contentText'));
            const footerText = optString(record['footerText'], 'buttons.footerText');
            if (footerText !== undefined) {
                inner.stringField(7, footerText);
            }
            withContext(inner, 8, input, forwardPatch, depth);
            // HB-795 add. 16: two buttons sharing one buttonId
            // made a tap on either report the same id. The
            // first button for an id wins; a duplicate does
            // not spend the buttons cap either.
            const seenButtonIds = new Set();
            let buttonCount = 0;
            for (const entry of buttonsRaw) {
                const button = reqRecord(entry, 'buttons.buttons[]');
                const buttonId = reqString(button['buttonId'], 'buttons.buttons[].buttonId');
                if (seenButtonIds.has(buttonId)) {
                    continue;
                }
                seenButtonIds.add(buttonId);
                buttonCount++;
                checkCollectionCap(buttonCount, MAX_BUTTONS, 'invalid-interactive', 'buttons.buttons');
                const textWriter = new proto_js_1.ProtoWriter().stringField(1, reqString(button['displayText'], 'buttons.buttons[].displayText'));
                const buttonWriter = new proto_js_1.ProtoWriter()
                    .stringField(1, buttonId)
                    .bytesField(2, textWriter.finish())
                    .varintField(3, 1);
                inner.bytesField(9, buttonWriter.finish());
            }
            inner.varintField(10, 2);
            writer.bytesField(42, inner.finish());
            return writer.finish();
        }
        case 'list': {
            const input = content.list;
            const record = reqRecord(input, 'list');
            const sectionsRaw = record['sections'];
            if (!isArrayValue(sectionsRaw) || sectionsRaw.length === 0) {
                fail('invalid-interactive', 'list.sections must be a non-empty array');
            }
            const inner = new proto_js_1.ProtoWriter()
                .stringField(1, reqString(record['title'], 'list.title'))
                .stringField(3, reqString(record['buttonText'], 'list.buttonText'))
                .varintField(4, 1);
            const description = optString(record['description'], 'list.description');
            if (description !== undefined) {
                inner.stringField(2, description);
            }
            // HB-795 add. 16: a rowId repeated (in one section
            // or across sections) made a tap report an id two
            // rows claim, and a section listed twice rendered
            // twice. Row ids dedupe across the whole list
            // (the tap namespace), sections dedupe by their
            // stated content; first copy wins and caps count
            // unique entries. A section whose rows all dedupe
            // away is not emitted empty.
            const seenRowIds = new Set();
            const seenSections = new Set();
            let sectionCount = 0;
            let rowTotal = 0;
            for (const entry of sectionsRaw) {
                const section = reqRecord(entry, 'list.sections[]');
                const rowsRaw = section['rows'];
                if (!isArrayValue(rowsRaw) || rowsRaw.length === 0) {
                    fail('invalid-interactive', 'list.sections[].rows must be a non-empty array');
                }
                const sectionWriter = new proto_js_1.ProtoWriter();
                const sectionTitle = optString(section['title'], 'list.sections[].title');
                if (sectionTitle !== undefined) {
                    sectionWriter.stringField(1, sectionTitle);
                }
                const rowKeys = [];
                let rowCount = 0;
                for (const rowEntry of rowsRaw) {
                    const row = reqRecord(rowEntry, 'list.sections[].rows[]');
                    const rowId = reqString(row['rowId'], 'list.sections[].rows[].rowId');
                    const rowTitle = reqString(row['title'], 'list.sections[].rows[].title');
                    const rowDescription = optString(row['description'], 'list.sections[].rows[].description');
                    if (seenRowIds.has(rowId)) {
                        continue;
                    }
                    seenRowIds.add(rowId);
                    rowCount++;
                    rowTotal++;
                    checkCollectionCap(rowCount, MAX_LIST_ROWS_PER_SECTION, 'invalid-interactive', 'list.sections[].rows');
                    checkCollectionCap(rowTotal, MAX_LIST_ROWS_TOTAL, 'invalid-interactive', 'list rows total');
                    rowKeys.push(JSON.stringify([rowId, rowTitle, rowDescription ?? '']));
                    const rowWriter = new proto_js_1.ProtoWriter().stringField(1, rowTitle);
                    if (rowDescription !== undefined) {
                        rowWriter.stringField(2, rowDescription);
                    }
                    rowWriter.stringField(3, rowId);
                    sectionWriter.bytesField(2, rowWriter.finish());
                }
                if (rowCount === 0) {
                    continue;
                }
                const sectionKey = JSON.stringify([sectionTitle ?? '', rowKeys]);
                if (seenSections.has(sectionKey)) {
                    continue;
                }
                seenSections.add(sectionKey);
                sectionCount++;
                checkCollectionCap(sectionCount, MAX_LIST_SECTIONS, 'invalid-interactive', 'list.sections');
                inner.bytesField(5, sectionWriter.finish());
            }
            if (sectionCount === 0) {
                fail('invalid-interactive', 'list.sections must carry at least one row');
            }
            const footerText = optString(record['footerText'], 'list.footerText');
            if (footerText !== undefined) {
                inner.stringField(7, footerText);
            }
            withContext(inner, 8, input, forwardPatch, depth);
            writer.bytesField(36, inner.finish());
            return writer.finish();
        }
        case 'a2ui': {
            const input = content.a2ui;
            const record = reqRecord(input, 'a2ui');
            const data = reqString(record['data'], 'a2ui.data');
            const inner = new proto_js_1.ProtoWriter();
            const text = optString(record['text'], 'a2ui.text');
            if (text !== undefined) {
                inner.bytesField(2, new proto_js_1.ProtoWriter().stringField(1, text).finish());
            }
            const widget = new proto_js_1.ProtoWriter();
            const uuid = optString(record['uuid'], 'a2ui.uuid');
            if (uuid !== undefined) {
                widget.stringField(1, uuid);
            }
            widget.stringField(2, data);
            const type = optString(record['type'], 'a2ui.type');
            if (type !== undefined) {
                widget.stringField(3, type);
            }
            const fallback = optString(record['fallback'], 'a2ui.fallback');
            if (fallback !== undefined) {
                widget.stringField(4, fallback);
            }
            inner.bytesField(8, widget.finish());
            withContext(inner, 15, input, forwardPatch, depth);
            writer.bytesField(45, inner.finish());
            return writer.finish();
        }
        case 'senderKeyDistribution': {
            const input = content.senderKeyDistribution;
            const record = reqRecord(input, 'senderKeyDistribution');
            const inner = new proto_js_1.ProtoWriter()
                .stringField(1, reqGroupAddress(record['groupId'], 'senderKeyDistribution.groupId'))
                .bytesField(2, reqBytes(record['distribution'], 'senderKeyDistribution.distribution'));
            writer.bytesField(2, inner.finish());
            return writer.finish();
        }
        default:
            return fail('unknown-shape', `no encoder for content kind "${kind}"`);
    }
};
const encodeInteractive = (input, forwardPatch, topLevel = false, depth = 0) => {
    checkDepth(depth);
    const record = reqRecord(input, 'interactive');
    // HB-1004 addendum 338: pin every field read below in
    // one guarded pass — the buttons/cards reads and the
    // subtitle/footer/params reads used to run bare, so a
    // throwing getter escaped this public encoder as a raw
    // Error while the pinned bodyText/headerTitle reads
    // (addendum 110) refused structured.
    let buttonsRaw;
    let cardsRaw;
    let headerSubtitleRaw;
    let footerTextRaw;
    let messageParamsJsonRaw;
    try {
        buttonsRaw = record['buttons'];
        cardsRaw = record['cards'];
        headerSubtitleRaw = record['headerSubtitle'];
        footerTextRaw = record['footerText'];
        messageParamsJsonRaw = record['messageParamsJson'];
    }
    catch {
        fail('invalid-interactive', 'interactive buttons/cards could not be read');
    }
    // A present-but-malformed field used to be dropped silently: a string
    // `buttons` or a numeric `headerTitle` encoded as if absent, shipping
    // a different message than the one the host asked for. Fail structured
    // instead — the same rule the legacy buttons/list encoders already apply.
    if (buttonsRaw !== undefined && (!isArrayValue(buttonsRaw) || buttonsRaw.length === 0)) {
        fail('invalid-interactive', 'interactive.buttons must be a non-empty array when present');
    }
    if (cardsRaw !== undefined && (!isArrayValue(cardsRaw) || cardsRaw.length === 0)) {
        fail('invalid-interactive', 'interactive.cards must be a non-empty array when present');
    }
    // HB-1004 addendum 110: pin bodyText/headerTitle exactly once —
    // the check, the hasBody/hasHeader verdict and the encode used
    // to read each field up to five times, so a changing getter
    // could validate as one string and encode (or throw) as
    // another. A getter that throws on the pinned read is a
    // structured verdict, never a raw escape.
    let bodyTextRaw;
    let headerTitleRaw;
    try {
        bodyTextRaw = record['bodyText'];
        headerTitleRaw = record['headerTitle'];
    }
    catch {
        fail('invalid-interactive', 'interactive bodyText/headerTitle could not be read');
    }
    if (bodyTextRaw !== undefined && (typeof bodyTextRaw !== 'string' || (0, safe_render_js_1.hasLoneSurrogate)(bodyTextRaw))) {
        fail('invalid-interactive', 'interactive.bodyText must be a string when present');
    }
    if (headerTitleRaw !== undefined && (typeof headerTitleRaw !== 'string' || (0, safe_render_js_1.hasLoneSurrogate)(headerTitleRaw))) {
        fail('invalid-interactive', 'interactive.headerTitle must be a string when present');
    }
    // HB-982 addendum 192 (fix1585): the pinned reads above
    // judged type and well-formedness only, skipping the
    // per-string cap their reqString/optString siblings
    // enforce — a 300000-character bodyText encoded whole
    // while an extendedText of the same size refused. Both
    // fields take the same cap and verdict.
    if (typeof bodyTextRaw === 'string' && bodyTextRaw.length > MAX_CONTENT_STRING_LENGTH) {
        fail('invalid-string', `interactive.bodyText must be at most ${MAX_CONTENT_STRING_LENGTH} characters`, {
            what: 'interactive.bodyText',
            length: bodyTextRaw.length
        });
    }
    if (typeof headerTitleRaw === 'string' && headerTitleRaw.length > MAX_CONTENT_STRING_LENGTH) {
        fail('invalid-string', `interactive.headerTitle must be at most ${MAX_CONTENT_STRING_LENGTH} characters`, {
            what: 'interactive.headerTitle',
            length: headerTitleRaw.length
        });
    }
    const hasBody = typeof bodyTextRaw === 'string' && bodyTextRaw.length > 0;
    const hasHeader = typeof headerTitleRaw === 'string' && headerTitleRaw.length > 0;
    const hasButtons = isArrayValue(buttonsRaw) && buttonsRaw.length > 0;
    const hasCards = isArrayValue(cardsRaw) && cardsRaw.length > 0;
    if (!hasBody && !hasHeader && !hasButtons && !hasCards) {
        fail('invalid-interactive', 'an interactive card must carry a header, a body, buttons or cards; an empty card is rejected');
    }
    const inner = new proto_js_1.ProtoWriter();
    if (hasHeader || headerSubtitleRaw !== undefined) {
        const header = new proto_js_1.ProtoWriter();
        if (hasHeader) {
            header.stringField(1, headerTitleRaw);
        }
        const subtitle = optString(headerSubtitleRaw, 'interactive.headerSubtitle');
        if (subtitle !== undefined) {
            header.stringField(2, subtitle);
        }
        inner.bytesField(1, header.finish());
    }
    if (hasBody) {
        inner.bytesField(2, new proto_js_1.ProtoWriter().stringField(1, bodyTextRaw).finish());
    }
    const footerText = optString(footerTextRaw, 'interactive.footerText');
    if (footerText !== undefined) {
        inner.bytesField(3, new proto_js_1.ProtoWriter().stringField(1, footerText).finish());
    }
    if (hasButtons || messageParamsJsonRaw !== undefined) {
        const flow = new proto_js_1.ProtoWriter();
        if (hasButtons) {
            // HB-795 add. 10: two buttons carrying the same id
            // (the id inside paramsJson, e.g. a cta button)
            // made a tap report an id two buttons claim. The
            // first button for an id wins; a button whose
            // params carry no readable id keys on its whole
            // (name, paramsJson) pair. Caps count unique
            // buttons.
            const seenButtonKeys = new Set();
            let buttonCount = 0;
            for (const entry of buttonsRaw) {
                const button = reqRecord(entry, 'interactive.buttons[]');
                const name = reqString(button['name'], 'interactive.buttons[].name');
                const paramsJson = reqString(button['paramsJson'], 'interactive.buttons[].paramsJson');
                let buttonKey = JSON.stringify([name, paramsJson]);
                try {
                    const params = JSON.parse(paramsJson);
                    if (params !== null && typeof params === 'object' && typeof params['id'] === 'string') {
                        buttonKey = JSON.stringify([name, params['id']]);
                    }
                }
                catch {
                    // Unparseable params keep the pair key above.
                }
                if (seenButtonKeys.has(buttonKey)) {
                    continue;
                }
                seenButtonKeys.add(buttonKey);
                buttonCount++;
                checkCollectionCap(buttonCount, MAX_INTERACTIVE_BUTTONS, 'invalid-interactive', 'interactive.buttons');
                const buttonWriter = new proto_js_1.ProtoWriter()
                    .stringField(1, name)
                    .stringField(2, paramsJson);
                flow.bytesField(1, buttonWriter.finish());
            }
        }
        const messageParamsJson = optString(messageParamsJsonRaw, 'interactive.messageParamsJson');
        if (messageParamsJson !== undefined) {
            flow.stringField(2, messageParamsJson);
        }
        flow.varintField(3, 1);
        inner.bytesField(6, flow.finish());
    }
    if (hasCards) {
        if (!topLevel) {
            fail('invalid-interactive', 'carousel cards cannot nest a further carousel');
        }
        const carousel = new proto_js_1.ProtoWriter();
        // HB-795 add. 23: the same card listed twice rendered
        // twice in the carousel. Cards dedupe by their
        // encoded bytes — structural identity, no field
        // guessing; first copy wins.
        const seenCards = new Set();
        let cardCount = 0;
        // HB-982 addendum 142: the cards' running total is
        // capped as they encode — the per-dimension count
        // cap alone let 256 cards of large text materialise
        // a multi-MiB proto before any refusal.
        let cardsBytesTotal = 0;
        for (const card of cardsRaw) {
            const cardBytes = encodeInteractive(card, undefined, false, depth + 1);
            const cardKey = sha256BytesHex(cardBytes);
            if (seenCards.has(cardKey)) {
                continue;
            }
            seenCards.add(cardKey);
            cardCount++;
            checkCollectionCap(cardCount, MAX_CAROUSEL_CARDS, 'invalid-interactive', 'interactive.cards');
            cardsBytesTotal += cardBytes.length;
            if (cardsBytesTotal > exports.MAX_MESSAGE_PROTO_BYTES) {
                fail('message-too-large', `interactive.cards exceed the ${exports.MAX_MESSAGE_PROTO_BYTES}-byte message cap`, {
                    what: 'interactive.cards',
                    length: cardsBytesTotal
                });
            }
            carousel.bytesField(1, cardBytes);
        }
        carousel.varintField(2, 1);
        carousel.varintField(3, 1);
        inner.bytesField(7, carousel.finish());
    }
    withContext(inner, 15, input, forwardPatch, depth);
    return inner.finish();
};
// ---- quoted stub previews (HB-1055) ---------------------------------------------------
/**
 * A quoted stub is a preview of the quoted message, never the
 * message itself: it is stored on the quoting record and
 * re-sent to whoever the quote is addressed to. Carrying the
 * quoted message's media credentials (url, directPath,
 * mediaKey, digests) in that preview handed the decryption
 * key and locator of a 1:1 media message to every member of
 * a group it was later quoted into, and carrying its
 * interactive actions re-armed buttons and rows in a context
 * the sender never addressed. The stub therefore crosses
 * both boundaries — parse and build — as a sanitised
 * preview: media keeps its display facts (mimetype, caption,
 * thumbnail, dimensions, file name), interactive shapes keep
 * their text surface, and key-bearing plumbing kinds
 * (sender-key distributions, secret-encrypted payloads,
 * poll votes, history/app-state carriers) drop the stub
 * whole, because no part of them is a preview.
 */
const STUB_DROPPED_KINDS = new Set([
    'statusMention',
    'senderKeyDistribution',
    'historySyncNotification',
    'appStateSyncKeyShare',
    'appStateSyncKeyRequest',
    'secretEncryptedMessage',
    'pollVote'
]);
const MEDIA_CREDENTIAL_KEYS = ['mediaKey', 'directPath', 'fileSha256', 'fileEncSha256', 'mediaKeyTimestamp'];
const cloneStubRecord = (value, what) => {
    const record = reqRecord(value, what);
    const clone = {};
    for (const key of Object.keys(record)) {
        clone[key] = record[key];
    }
    return clone;
};
/** Sanitise the nested quoted reference a stub content itself carries, in place on its clone. */
const sanitizeStubNestedQuoted = (clone, depth) => {
    const quoted = clone['quoted'];
    if (quoted === undefined) {
        return;
    }
    const quotedClone = cloneStubRecord(quoted, 'quoted');
    const nested = quotedClone['stub'];
    if (nested !== undefined) {
        const sanitized = sanitizeQuotedStub(nested, depth + 1);
        if (sanitized === undefined) {
            delete quotedClone['stub'];
        }
        else {
            quotedClone['stub'] = sanitized;
        }
    }
    clone['quoted'] = quotedClone;
};
const sanitizeMediaPreview = (media, what, depth) => {
    const clone = cloneStubRecord(media, what);
    clone['url'] = '';
    for (const key of MEDIA_CREDENTIAL_KEYS) {
        delete clone[key];
    }
    sanitizeStubNestedQuoted(clone, depth);
    return clone;
};
const sanitizeInteractivePreview = (input, depth) => {
    checkDepth(depth);
    const clone = cloneStubRecord(input, 'interactive');
    delete clone['buttons'];
    delete clone['messageParamsJson'];
    const cards = clone['cards'];
    if (cards !== undefined) {
        if (!isArrayValue(cards)) {
            fail('invalid-interactive', 'interactive.cards must be an array when present');
        }
        const previewCards = [];
        for (const card of cards) {
            const previewCard = sanitizeInteractivePreview(card, depth + 1);
            // A card whose only surface was its buttons is
            // no preview at all once the actions are gone.
            if (previewCard['headerTitle'] !== undefined || previewCard['bodyText'] !== undefined || previewCard['cards'] !== undefined) {
                previewCards.push(previewCard);
            }
        }
        if (previewCards.length > 0) {
            clone['cards'] = previewCards;
        }
        else {
            delete clone['cards'];
        }
    }
    sanitizeStubNestedQuoted(clone, depth);
    return clone;
};
const sanitizeQuotedStub = (content, depth = 0) => {
    checkDepth(depth);
    const kind = (0, exports.contentKindOf)(content);
    if (STUB_DROPPED_KINDS.has(kind)) {
        return undefined;
    }
    const value = content[kind];
    switch (kind) {
        case 'image':
        case 'video':
        case 'audio':
        case 'sticker':
        case 'document':
            return { [kind]: sanitizeMediaPreview(value, kind, depth) };
        case 'product': {
            const clone = cloneStubRecord(value, 'product');
            if (clone['image'] !== undefined) {
                clone['image'] = sanitizeMediaPreview(clone['image'], 'product.image', depth);
            }
            sanitizeStubNestedQuoted(clone, depth);
            return { product: clone };
        }
        case 'stickerAudio': {
            const clone = cloneStubRecord(value, 'stickerAudio');
            clone['sticker'] = sanitizeMediaPreview(clone['sticker'], 'stickerAudio.sticker', depth);
            clone['audio'] = sanitizeMediaPreview(clone['audio'], 'stickerAudio.audio', depth);
            delete clone['soundSha256'];
            sanitizeStubNestedQuoted(clone, depth);
            return { stickerAudio: clone };
        }
        case 'stickerPack': {
            const clone = cloneStubRecord(value, 'stickerPack');
            delete clone['fileSha256'];
            sanitizeStubNestedQuoted(clone, depth);
            return { stickerPack: clone };
        }
        case 'pollCreation': {
            const clone = cloneStubRecord(value, 'pollCreation');
            delete clone['encKey'];
            sanitizeStubNestedQuoted(clone, depth);
            return { pollCreation: clone };
        }
        case 'album': {
            const clone = cloneStubRecord(value, 'album');
            const items = clone['items'];
            if (items !== undefined) {
                if (!isArrayValue(items)) {
                    fail('invalid-album', 'album.items must be an array when present');
                }
                // Album items never encode as bytes — the
                // header carries only their counts — so the
                // preview is the counts, and the items (with
                // their media credentials) do not ride along.
                let images = 0;
                let videos = 0;
                for (const item of items) {
                    const itemKind = (0, exports.contentKindOf)(item);
                    if (itemKind === 'image') {
                        images++;
                    }
                    else if (itemKind === 'video') {
                        videos++;
                    }
                }
                if (images > 0) {
                    clone['expectedImageCount'] = images;
                }
                if (videos > 0) {
                    clone['expectedVideoCount'] = videos;
                }
                delete clone['items'];
            }
            sanitizeStubNestedQuoted(clone, depth);
            return { album: clone };
        }
        case 'interactive':
            return { interactive: sanitizeInteractivePreview(value, depth) };
        case 'buttons': {
            const clone = cloneStubRecord(value, 'buttons');
            clone['buttons'] = [];
            sanitizeStubNestedQuoted(clone, depth);
            return { buttons: clone };
        }
        case 'list': {
            const clone = cloneStubRecord(value, 'list');
            clone['sections'] = [];
            sanitizeStubNestedQuoted(clone, depth);
            return { list: clone };
        }
        case 'a2ui': {
            const clone = cloneStubRecord(value, 'a2ui');
            clone['data'] = '';
            sanitizeStubNestedQuoted(clone, depth);
            return { a2ui: clone };
        }
        case 'chatTheme': {
            const clone = cloneStubRecord(value, 'chatTheme');
            const wallpaper = clone['wallpaper'];
            if (wallpaper !== undefined) {
                const wallpaperClone = cloneStubRecord(wallpaper, 'chatTheme.wallpaper');
                for (const key of MEDIA_CREDENTIAL_KEYS) {
                    delete wallpaperClone[key];
                }
                clone['wallpaper'] = wallpaperClone;
            }
            return { chatTheme: clone };
        }
        case 'forward': {
            const clone = cloneStubRecord(value, 'forward');
            const inner = clone['content'];
            if (inner === undefined) {
                fail('invalid-forward', 'forward.content is required');
            }
            const sanitizedInner = sanitizeQuotedStub(inner, depth + 1);
            if (sanitizedInner === undefined) {
                return undefined;
            }
            clone['content'] = sanitizedInner;
            return { forward: clone };
        }
        default: {
            if (kind === 'text' || kind === 'sharePhoneNumber' || kind === 'requestPhoneNumber') {
                return content;
            }
            const clone = cloneStubRecord(value, kind);
            sanitizeStubNestedQuoted(clone, depth);
            return { [kind]: clone };
        }
    }
};
/**
 * The preview twin of writeMediaCore: the display facts a
 * quoted preview renders (mimetype, caption, thumbnail,
 * file length), validated by the same helpers, and none of
 * the locator/key/digest fields a full media message
 * carries. A preview media sub-message without those fields
 * is well-formed wire; it simply names no downloadable
 * blob, which is exactly the preview's contract.
 */
const writeMediaPreviewCore = (writer, media, fields, kind) => {
    const mimetype = reqMediaMimetype(media.mimetype, kind);
    writer.stringField(fields.mimetype, mimetype);
    const caption = optMediaText(media.caption, 'media.caption');
    if (caption !== undefined && fields.caption !== undefined) {
        writer.stringField(fields.caption, caption);
    }
    // HB-1004 addendum 333: the preview builder takes
    // the same single snapshot the full builder does —
    // mediaBytes is read once here and returned, so
    // the fileLength judgement below and the seconds
    // and dimensions readers all judge one copy. A
    // flipping getter used to verify the length
    // against one blob and stamp another's facts.
    const mediaBytesSnapshot = mediaBytesOf(media);
    // HB-957 addendum 8 (fix1699): the preview stamps
    // the same mimetype claim the full core judges —
    // a container the held bytes prove refutes it here
    // too, so a relayed preview never restates it.
    verifyMediaMimetypeAgreement(mediaBytesSnapshot, kind, mimetype);
    const fileLength = optCount(media.fileLength, 'media.fileLength');
    if (fileLength !== undefined) {
        if (fileLength < 1 || fileLength > MAX_MEDIA_FILE_LENGTH) {
            fail('invalid-number', `media.fileLength must name a downloadable blob of 1 to ${MAX_MEDIA_FILE_LENGTH} bytes`, { what: 'media.fileLength' });
        }
        // HB-957 addendum 6: the preview core carries
        // no hashes, but its fileLength is the same
        // claim the full core judges — a length the
        // held bytes refute refuses here too, so a
        // relayed preview never restates it.
        verifyMediaBytesClaims(mediaBytesSnapshot, kind, { fileLength });
        if (fields.fileLength !== undefined) {
            writer.varintField(fields.fileLength, BigInt(fileLength));
        }
    }
    const jpegThumbnail = optThumbnailBytes(media.jpegThumbnail, 'media.jpegThumbnail');
    if (jpegThumbnail !== undefined && fields.jpegThumbnail !== undefined) {
        writer.bytesField(fields.jpegThumbnail, jpegThumbnail);
    }
    return mediaBytesSnapshot;
};
const encodePreviewShape = (content, forwardPatch, depth) => {
    checkDepth(depth);
    const kind = (0, exports.contentKindOf)(content);
    // HB-1004 addendum 300: the preview encoder's slot
    // reads take the same pinned top level as encodeShape.
    content = pinContentForEncode(content, kind);
    const writer = new proto_js_1.ProtoWriter();
    switch (kind) {
        case 'image': {
            const input = content.image;
            reqRecord(input, 'image');
            const inner = new proto_js_1.ProtoWriter();
            const mediaBytesSnapshot = writeMediaPreviewCore(inner, input, { mimetype: 2, caption: 3, fileLength: 5, jpegThumbnail: 16 }, 'image');
            // HB-1073 addendum 23: the preview builder
            // takes the same canvas judgement as the
            // full builder (imageDimensionsOf).
            const { width, height } = imageDimensionsOf(input.width, input.height, mediaBytesSnapshot);
            if (height !== undefined) {
                inner.varintField(6, height);
            }
            if (width !== undefined) {
                inner.varintField(7, width);
            }
            withContext(inner, 17, input, forwardPatch, depth);
            if (optBool(input.viewOnce, 'image.viewOnce') === true) {
                inner.boolField(25, true);
            }
            writer.bytesField(3, inner.finish());
            return writer.finish();
        }
        case 'video': {
            const input = content.video;
            reqRecord(input, 'video');
            const inner = new proto_js_1.ProtoWriter();
            const mediaBytesSnapshot = writeMediaPreviewCore(inner, input, { mimetype: 2, fileLength: 4, caption: 7, jpegThumbnail: 16 }, 'video');
            const seconds = mediaSecondsOf(input.seconds, mediaBytesSnapshot, 'video.seconds');
            if (seconds !== undefined) {
                inner.varintField(5, seconds);
            }
            if (optBool(input.gifPlayback, 'video.gifPlayback') === true) {
                inner.boolField(8, true);
            }
            // HB-1073 addendum 8: absent dimensions stamp
            // the computed ones; stated dimensions the
            // bytes refute refuse (mediaDimensionsOf).
            const { width, height } = mediaDimensionsOf(input.width, input.height, mediaBytesSnapshot);
            if (height !== undefined) {
                inner.varintField(9, height);
            }
            if (width !== undefined) {
                inner.varintField(10, width);
            }
            withContext(inner, 17, input, forwardPatch, depth);
            if (optBool(input.viewOnce, 'video.viewOnce') === true) {
                inner.boolField(20, true);
            }
            const motionOffset = optCount(input.motionPhotoPresentationOffsetMs, 'video.motionPhotoPresentationOffsetMs');
            if (motionOffset !== undefined) {
                if (motionOffset > MAX_MOTION_PHOTO_OFFSET_MS) {
                    fail('invalid-association', 'video.motionPhotoPresentationOffsetMs must be a safe integer within the offset cap when supplied', { what: 'video.motionPhotoPresentationOffsetMs' });
                }
                inner.varintField(29, BigInt(motionOffset));
            }
            writer.bytesField(optBool(input.ptv, 'video.ptv') === true ? 66 : 9, inner.finish());
            return writer.finish();
        }
        case 'audio': {
            const input = content.audio;
            reqRecord(input, 'audio');
            const inner = new proto_js_1.ProtoWriter();
            const mediaBytesSnapshot = writeMediaPreviewCore(inner, input, { mimetype: 2, fileLength: 4 }, 'audio');
            const seconds = mediaSecondsOf(input.seconds, mediaBytesSnapshot, 'audio.seconds');
            if (seconds !== undefined) {
                inner.varintField(5, seconds);
            }
            if (optBool(input.ptt, 'audio.ptt') !== undefined) {
                inner.boolField(6, input.ptt);
            }
            withContext(inner, 17, input, forwardPatch, depth);
            const waveform = optWaveformBytes(input.waveform, 'audio.waveform');
            if (waveform !== undefined) {
                inner.bytesField(19, waveform);
            }
            writer.bytesField(8, inner.finish());
            return writer.finish();
        }
        case 'sticker': {
            const input = content.sticker;
            reqRecord(input, 'sticker');
            const inner = new proto_js_1.ProtoWriter();
            const mediaBytesSnapshot = writeMediaPreviewCore(inner, input, { mimetype: 5, fileLength: 9 }, 'sticker');
            // HB-1073 addendum 21: the preview builder
            // takes the same canvas judgement as the
            // full builder (stickerFactsOf).
            const { width, height, isAnimated } = stickerFactsOf(input.width, input.height, input.isAnimated, mediaBytesSnapshot, 'sticker');
            if (height !== undefined) {
                inner.varintField(6, height);
            }
            if (width !== undefined) {
                inner.varintField(7, width);
            }
            if (isAnimated === true) {
                inner.boolField(13, true);
            }
            withContext(inner, 17, input, forwardPatch, depth);
            if (optBool(input.isAvatar, 'sticker.isAvatar') === true) {
                inner.boolField(19, true);
            }
            if (optBool(input.isLottie, 'sticker.isLottie') === true) {
                inner.boolField(21, true);
            }
            const emojis = optMediaText(input.emojis, 'sticker.emojis');
            if (emojis !== undefined) {
                inner.stringField(25, emojis);
            }
            writer.bytesField(26, inner.finish());
            return writer.finish();
        }
        case 'document': {
            const input = content.document;
            const record = reqRecord(input, 'document');
            const fileName = reqMediaFileName(record['fileName'], 'document.fileName');
            const inner = new proto_js_1.ProtoWriter();
            writeMediaPreviewCore(inner, input, { mimetype: 2, fileLength: 5, jpegThumbnail: 16, caption: 20 }, 'document');
            const title = optMediaText(record['title'], 'document.title');
            if (title !== undefined) {
                inner.stringField(3, title);
            }
            const pageCount = optUint32(input.pageCount, 'document.pageCount');
            if (pageCount !== undefined) {
                inner.varintField(6, pageCount);
            }
            inner.stringField(8, fileName);
            withContext(inner, 17, input, forwardPatch, depth);
            writer.bytesField(7, inner.finish());
            return writer.finish();
        }
        case 'product': {
            const input = content.product;
            const record = reqRecord(input, 'product');
            const snapshot = new proto_js_1.ProtoWriter();
            if (record['image'] !== undefined) {
                const image = reqRecord(record['image'], 'product.image');
                const imageWriter = new proto_js_1.ProtoWriter();
                writeMediaPreviewCore(imageWriter, image, { mimetype: 2, caption: 3, fileLength: 5, jpegThumbnail: 16 }, 'image');
                snapshot.bytesField(1, imageWriter.finish());
            }
            snapshot.stringField(2, reqString(record['productId'], 'product.productId'));
            snapshot.stringField(3, reqString(record['title'], 'product.title'));
            const description = optString(record['description'], 'product.description');
            if (description !== undefined) {
                snapshot.stringField(4, description);
            }
            const currencyCode = optString(record['currencyCode'], 'product.currencyCode');
            if (currencyCode !== undefined) {
                snapshot.stringField(5, currencyCode);
            }
            const priceAmount1000 = optCount(record['priceAmount1000'], 'product.priceAmount1000');
            if (priceAmount1000 !== undefined) {
                snapshot.varintField(6, BigInt(priceAmount1000));
            }
            const retailerId = optString(record['retailerId'], 'product.retailerId');
            if (retailerId !== undefined) {
                snapshot.stringField(7, retailerId);
            }
            const url = optString(record['url'], 'product.url');
            if (url !== undefined) {
                snapshot.stringField(8, url);
            }
            const inner = new proto_js_1.ProtoWriter().bytesField(1, snapshot.finish());
            const businessOwnerJid = optUserAddress(record['businessOwnerJid'], 'product.businessOwnerJid');
            if (businessOwnerJid !== undefined) {
                inner.stringField(2, businessOwnerJid);
            }
            const body = optString(record['body'], 'product.body');
            if (body !== undefined) {
                inner.stringField(5, body);
            }
            const footer = optString(record['footer'], 'product.footer');
            if (footer !== undefined) {
                inner.stringField(6, footer);
            }
            withContext(inner, 17, input, forwardPatch, depth);
            writer.bytesField(30, inner.finish());
            return writer.finish();
        }
        case 'stickerAudio': {
            const input = content.stickerAudio;
            const record = reqRecord(input, 'stickerAudio');
            const sticker = reqRecord(record['sticker'], 'stickerAudio.sticker');
            const audio = reqRecord(record['audio'], 'stickerAudio.audio');
            const inner = new proto_js_1.ProtoWriter();
            const stickerBytesSnapshot = writeMediaPreviewCore(inner, sticker, { mimetype: 5, fileLength: 9 }, 'sticker');
            // HB-1073 addendum 21: same canvas judgement
            // as the full builder (stickerFactsOf).
            const stickerFacts = stickerFactsOf(sticker['width'], sticker['height'], sticker['isAnimated'], stickerBytesSnapshot, 'stickerAudio.sticker');
            if (stickerFacts.height !== undefined) {
                inner.varintField(6, stickerFacts.height);
            }
            if (stickerFacts.width !== undefined) {
                inner.varintField(7, stickerFacts.width);
            }
            if (stickerFacts.isAnimated === true) {
                inner.boolField(13, true);
            }
            if (optBool(sticker['isAvatar'], 'stickerAudio.sticker.isAvatar') === true) {
                inner.boolField(19, true);
            }
            if (optBool(sticker['isLottie'], 'stickerAudio.sticker.isLottie') === true) {
                inner.boolField(21, true);
            }
            const stickerEmojis = optMediaText(sticker['emojis'], 'stickerAudio.sticker.emojis');
            if (stickerEmojis !== undefined) {
                inner.stringField(25, stickerEmojis);
            }
            const audioWriter = new proto_js_1.ProtoWriter();
            const mediaBytesSnapshot = writeMediaPreviewCore(audioWriter, audio, { mimetype: 2, fileLength: 4 }, 'audio');
            const seconds = mediaSecondsOf(audio['seconds'], mediaBytesSnapshot, 'stickerAudio.audio.seconds');
            if (seconds !== undefined) {
                audioWriter.varintField(5, seconds);
            }
            if (optBool(audio['ptt'], 'stickerAudio.audio.ptt') === true) {
                audioWriter.boolField(6, true);
            }
            const stickerAudioWaveform = optWaveformBytes(audio['waveform'], 'stickerAudio.audio.waveform');
            if (stickerAudioWaveform !== undefined) {
                audioWriter.bytesField(19, stickerAudioWaveform);
            }
            withContext(inner, 17, input, forwardPatch, depth);
            inner.bytesField(26, audioWriter.finish());
            writer.bytesField(26, inner.finish());
            return writer.finish();
        }
        case 'buttons': {
            const input = content.buttons;
            const record = reqRecord(input, 'buttons');
            const inner = new proto_js_1.ProtoWriter().stringField(6, reqString(record['contentText'], 'buttons.contentText'));
            const footerText = optString(record['footerText'], 'buttons.footerText');
            if (footerText !== undefined) {
                inner.stringField(7, footerText);
            }
            withContext(inner, 8, input, forwardPatch, depth);
            inner.varintField(10, 2);
            writer.bytesField(42, inner.finish());
            return writer.finish();
        }
        case 'list': {
            const input = content.list;
            const record = reqRecord(input, 'list');
            const inner = new proto_js_1.ProtoWriter()
                .stringField(1, reqString(record['title'], 'list.title'))
                .stringField(3, reqString(record['buttonText'], 'list.buttonText'))
                .varintField(4, 1);
            const description = optString(record['description'], 'list.description');
            if (description !== undefined) {
                inner.stringField(2, description);
            }
            const footerText = optString(record['footerText'], 'list.footerText');
            if (footerText !== undefined) {
                inner.stringField(7, footerText);
            }
            withContext(inner, 8, input, forwardPatch, depth);
            writer.bytesField(36, inner.finish());
            return writer.finish();
        }
        case 'interactive': {
            const input = content.interactive;
            const record = reqRecord(input, 'interactive');
            const hasSurface = (typeof record['headerTitle'] === 'string' && record['headerTitle'].length > 0) ||
                (typeof record['bodyText'] === 'string' && record['bodyText'].length > 0) ||
                (isArrayValue(record['cards']) && record['cards'].length > 0);
            if (hasSurface) {
                writer.bytesField(45, encodeInteractive(input, forwardPatch, true, depth));
                return writer.finish();
            }
            const inner = new proto_js_1.ProtoWriter();
            withContext(inner, 15, input, forwardPatch, depth);
            writer.bytesField(45, inner.finish());
            return writer.finish();
        }
        case 'a2ui': {
            const input = content.a2ui;
            const record = reqRecord(input, 'a2ui');
            const inner = new proto_js_1.ProtoWriter();
            const text = optString(record['text'], 'a2ui.text');
            if (text !== undefined) {
                inner.bytesField(2, new proto_js_1.ProtoWriter().stringField(1, text).finish());
            }
            const widget = new proto_js_1.ProtoWriter();
            const uuid = optString(record['uuid'], 'a2ui.uuid');
            if (uuid !== undefined) {
                widget.stringField(1, uuid);
            }
            const type = optString(record['type'], 'a2ui.type');
            if (type !== undefined) {
                widget.stringField(3, type);
            }
            const fallback = optString(record['fallback'], 'a2ui.fallback');
            if (fallback !== undefined) {
                widget.stringField(4, fallback);
            }
            inner.bytesField(8, widget.finish());
            withContext(inner, 15, input, forwardPatch, depth);
            writer.bytesField(45, inner.finish());
            return writer.finish();
        }
        case 'chatTheme': {
            const input = content.chatTheme;
            const record = reqRecord(input, 'chatTheme');
            const wallpaper = record['wallpaper'];
            // A custom-image wallpaper preview keeps the
            // theme facts and drops the wallpaper arm: the
            // arm's only content is the uploaded media
            // reference the sanitiser stripped.
            const settingRecord = isRecord(wallpaper) && wallpaper['kind'] === 'customImage'
                ? { ...record, wallpaper: undefined }
                : record;
            if (settingRecord !== record) {
                delete settingRecord['wallpaper'];
            }
            const inner = new proto_js_1.ProtoWriter().varintField(2, 34).bytesField(30, buildChatThemeSettingBytes(settingRecord));
            writer.bytesField(12, inner.finish());
            return writer.finish();
        }
        case 'forward': {
            const input = content.forward;
            const record = reqRecord(input, 'forward');
            if (record['content'] === undefined) {
                fail('invalid-forward', 'forward.content is required');
            }
            const score = optCount(record['score'], 'forward.score');
            const patch = { isForwarded: true, ...(score !== undefined ? { forwardingScore: score } : {}) };
            return encodePreviewShape(record['content'], patch, depth + 1);
        }
        default:
            return encodeShape(content, forwardPatch, depth);
    }
};
const buildQuotedStubProto = (stub, depth) => {
    const sanitized = sanitizeQuotedStub(stub, depth);
    if (sanitized === undefined) {
        return undefined;
    }
    return encodePreviewShape(sanitized, undefined, depth);
};
const VIEW_ONCE_FIELD = { v1: 37, v2: 55, v2ext: 59 };
/** Schema field of the ephemeral wrapper message; its field 1 carries the wrapped message (HB-697). */
const EPHEMERAL_FIELD = 40;
// HB-1057: the own-device copy envelope (deviceSentMessage),
// schema field 31 of the maintained message schema this layer
// records its field numbers from; its sub-message carries the
// destination chat JID at field 1 and the wrapped message at
// field 2. The envelope name is recorded at the record level
// (MESSAGE_ENVELOPE_KEYS); no golden vector for this envelope
// exists in spec yet, so the byte layout follows the schema
// fact alone and live-server acceptance stays unverified.
const DEVICE_SENT_FIELD = 31;
/**
 * Envelope keys of a decoded message RECORD (the object shape a
 * generic proto decode produces), outermost first in traversal
 * order. The first eight mirror the byte-level wrappers this layer
 * already unwraps; the last four are recorded envelope shapes whose
 * byte field numbers are recorded nowhere in this tree's sources
 * (F1) — they are therefore unwrapped at the record level only,
 * exactly like the object-level spoiler facet (D-1506-A), and no
 * field number is invented for them.
 */
// Frozen (HB-988 add. 6): unwrapMessageRecord iterates this list
// live; splicing the export must not stop envelope unwrapping.
exports.MESSAGE_ENVELOPE_KEYS = Object.freeze([
    'deviceSentMessage',
    'ephemeralMessage',
    'documentWithCaptionMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'editedMessage',
    'associatedChildMessage',
    'lottieStickerMessage',
    'audioStickerMessage',
    'groupMentionedMessage',
    'spoilerMessage'
]);
/**
 * Unwrap the envelope chain of a decoded message record (F1): each
 * envelope carries its inner message either under its `message`
 * slot or as the envelope value itself — the same two shapes the
 * media classifier descends. The walk is depth-bounded and
 * cycle-guarded; a malformed envelope value stops the descent and
 * the record reached so far is returned, never a throw on wire
 * data. Before this helper existed, a record wrapped in
 * `lottieStickerMessage` / `audioStickerMessage` /
 * `groupMentionedMessage` / `spoilerMessage` classified as unknown
 * and was dropped by object-level consumers.
 */
const unwrapMessageRecord = (input) => {
    const envelopes = [];
    const visited = new Set();
    let current = input;
    while (isRecord(current) && !visited.has(current) && envelopes.length <= MAX_CONTENT_DEPTH) {
        // fix2429: a record layer carrying the definitive
        // failure fields unwraps to the empty record, never
        // to the content beside the fields.
        if (hasDefinitiveFailureFields(current)) {
            return { record: {}, envelopes };
        }
        visited.add(current);
        let descended = false;
        for (const envelopeKey of exports.MESSAGE_ENVELOPE_KEYS) {
            const value = current[envelopeKey];
            if (isRecord(value)) {
                // fix2429: an envelope value carrying the
                // definitive failure fields is not descended
                // into — the empty record stands, with the
                // envelopes traversed before it.
                if (hasDefinitiveFailureFields(value)) {
                    return { record: {}, envelopes };
                }
                envelopes.push(envelopeKey);
                current = isRecord(value['message']) ? value['message'] : value;
                descended = true;
                break;
            }
        }
        if (!descended) {
            break;
        }
    }
    return { record: isRecord(current) ? current : {}, envelopes };
};
exports.unwrapMessageRecord = unwrapMessageRecord;
const buildMessageProto = (content, options = {}, depth = 0) => {
    // The `= {}` default only covers undefined: a null (or otherwise
    // non-object) options value from a JS host would dereference
    // into a raw TypeError below (sweep fix, message/rich).
    if (!options || typeof options !== 'object' || isArrayValue(options)) {
        fail('invalid-options', 'buildMessageProto options must be an object when supplied', {
            received: options === null ? 'null' : isArrayValue(options) ? 'array' : typeof options
        });
    }
    if (options.groupStatus !== undefined && typeof options.groupStatus !== 'boolean') {
        fail('invalid-options', 'buildMessageProto groupStatus must be a boolean when supplied', { what: 'groupStatus' });
    }
    checkDepth(depth);
    // HB-1004 addendum 300: pin the content top level once
    // at this public boundary — the association validation,
    // the encoder and the richTagCard read below all judge
    // the same pinned values, and a throwing slot/ownKeys
    // accessor refuses here with a content/* code instead
    // of escaping raw from whichever read came first.
    content = pinContentForEncode(content, (0, exports.contentKindOf)(content));
    // HB-1049 addendum 3: the association's field numbers
    // are recorded (MessageContextInfo field 10;
    // MessageAssociation fields 1/2/3 — spec/content-
    // catalog.md), so the validated association encodes
    // into the message context below instead of refusing
    // as wire-unrecorded.
    const association = options.association === undefined ? undefined : (0, exports.validateMessageAssociation)(options.association, content);
    // HB-878 addendum 10: snapshot the caller's extra media
    // hosts once — hostname-shaped strings only, capped.
    // HB-1004 addendum 370 (fix1582): the cap is judged
    // during a guarded walk, not from .length — a
    // length-lying iterator walked past the cap without
    // bound, and a throwing iterator or element getter
    // escaped raw instead of taking the invalid-options
    // verdict.
    let allowedMediaHosts;
    let rawAllowedMediaHosts;
    try {
        rawAllowedMediaHosts = options.allowedMediaHosts;
    }
    catch {
        fail('invalid-options', 'buildMessageProto allowedMediaHosts must be an array of at most 64 hostnames', {});
    }
    if (rawAllowedMediaHosts !== undefined) {
        if (!isArrayValue(rawAllowedMediaHosts)) {
            fail('invalid-options', 'buildMessageProto allowedMediaHosts must be an array of at most 64 hostnames', {});
        }
        const hosts = new Set();
        let examinedHosts = 0;
        try {
            for (const host of rawAllowedMediaHosts) {
                examinedHosts += 1;
                if (examinedHosts > 64) {
                    fail('invalid-options', 'buildMessageProto allowedMediaHosts must be an array of at most 64 hostnames', {});
                }
                if (typeof host !== 'string' || !/^[a-z0-9.-]+$/i.test(host) || host.length > 253) {
                    fail('invalid-options', 'buildMessageProto allowedMediaHosts must be an array of at most 64 hostnames', {});
                }
                hosts.add(host.toLowerCase());
            }
        }
        catch (err) {
            if (isKernelErrorValue(err)) {
                throw err;
            }
            fail('invalid-options', 'buildMessageProto allowedMediaHosts must be an array of at most 64 hostnames', {});
        }
        allowedMediaHosts = hosts;
    }
    // HB-795 addenda 87/89: resolve the group status mark
    // once — the option or the content-level mark at any
    // forward layer. An option-only mark is stamped onto a
    // shallow copy of the pinned content so the encoder's
    // context patch stamps field 66 exactly as a
    // content-marked value does; the caller's record is
    // never mutated.
    const groupStatusShape = groupStatusShapeOf(content);
    const groupStatus = options.groupStatus === true || groupStatusShape.marked;
    if (options.groupStatus === true && !groupStatusShape.marked) {
        const kind = (0, exports.contentKindOf)(content);
        const record = content;
        const slot = record[kind];
        content = (typeof slot === 'string'
            ? { [kind]: slot, groupStatus: true }
            : { [kind]: { ...slot, groupStatus: true } });
    }
    let bytes = encodeShape(content, undefined, depth, allowedMediaHosts);
    if (groupStatus && !GROUP_STATUS_ADDON_KINDS.has(groupStatusShape.kind)) {
        // The wrapper carries the inner message alone: the
        // message context info appended below stays outside
        // it (HB-795 addendum 89).
        const wrapped = new proto_js_1.ProtoWriter().bytesField(1, bytes).finish();
        bytes = new proto_js_1.ProtoWriter().bytesField(exports.GROUP_STATUS_WRAPPER_FIELD, wrapped).finish();
    }
    // HB-982 addendum 142: the built proto's total size is
    // capped at this boundary with the content verdict —
    // per-dimension collection caps and per-string caps
    // bound the parts, this bounds their sum.
    if (bytes.length > exports.MAX_MESSAGE_PROTO_BYTES) {
        fail('message-too-large', `the built message exceeds the ${exports.MAX_MESSAGE_PROTO_BYTES}-byte message cap`, {
            length: bytes.length
        });
    }
    // The validated copy is the one stamped (HB-1004 addendum 71):
    // validating the caller's array and then encoding it let a
    // shadowed length write the stamp's length prefix.
    const secret = options.messageSecret === undefined ? undefined : reqBytes(options.messageSecret, 'messageSecret', 32);
    const richTagCard = content.richTagCard;
    if (secret !== undefined || options.aiLabel === true || richTagCard !== undefined || association !== undefined) {
        const contextInfo = new proto_js_1.ProtoWriter();
        if (secret !== undefined) {
            contextInfo.bytesField(3, secret);
        }
        if (association !== undefined) {
            contextInfo.bytesField(10, buildMessageAssociationBytes(association));
        }
        if (richTagCard !== undefined) {
            // The card's envelope always carries its bot metadata at
            // field 7 — the real tag, not the label's empty marker.
            contextInfo.bytesField(7, buildBotMetadataBytes(validateRichTagCardInput(richTagCard)));
        }
        else if (options.aiLabel === true) {
            // An empty bot-metadata sub-message is the label's presence marker.
            contextInfo.bytesField(7, new proto_js_1.ProtoWriter().finish());
        }
        bytes = joinBytes([bytes, new proto_js_1.ProtoWriter().bytesField(35, contextInfo.finish()).finish()]);
    }
    if (options.viewOnce !== undefined) {
        // HB-676 addendum 97: the version enum is validated
        // at this boundary — an unknown version indexed the
        // field map to undefined and leaked the writer's
        // session-class field-number error.
        const field = VIEW_ONCE_FIELD[options.viewOnce];
        if (field === undefined) {
            fail('invalid-options', 'buildMessageProto viewOnce must be a recorded view-once version', { what: 'viewOnce' });
        }
        const wrapped = new proto_js_1.ProtoWriter().bytesField(1, bytes).finish();
        bytes = new proto_js_1.ProtoWriter().bytesField(field, wrapped).finish();
    }
    if (options.ephemeral === true) {
        // The ephemeral wrapper is the outermost one: a disappearing
        // view-once message arrives as ephemeral(viewOnce(content)).
        const wrapped = new proto_js_1.ProtoWriter().bytesField(1, bytes).finish();
        bytes = new proto_js_1.ProtoWriter().bytesField(EPHEMERAL_FIELD, wrapped).finish();
    }
    // HB-982 addendum 142: the wrappers above add their own
    // bytes, so the total cap is judged on the final form.
    if (bytes.length > exports.MAX_MESSAGE_PROTO_BYTES) {
        fail('message-too-large', `the built message exceeds the ${exports.MAX_MESSAGE_PROTO_BYTES}-byte message cap`, {
            length: bytes.length
        });
    }
    return bytes;
};
exports.buildMessageProto = buildMessageProto;
/** Standalone encoder for the group sender-key distribution shape (message field 2). */
const buildSenderKeyDistributionProto = (groupId, distribution) => {
    return (0, exports.buildMessageProto)({ senderKeyDistribution: { groupId, distribution } });
};
exports.buildSenderKeyDistributionProto = buildSenderKeyDistributionProto;
/**
 * Wrap built message bytes in the own-device copy envelope
 * (HB-1057): field 31 carrying the destination chat JID and
 * the wrapped message, so a companion device receiving the
 * copy files it under the destination chat as our own sent
 * message instead of as an inbound message from ourselves.
 */
const wrapDeviceSentMessageBytes = (protoBytes, destinationJid) => {
    // fix2503 (HB-1057 addendum 13): lawful proto bytes
    // carrying the definitive failure fields are a read
    // marked failed, not a copy to wrap.
    if (!isBytesValue(protoBytes) || trueByteLength(protoBytes) <= 0 || hasDefinitiveFailureFields(protoBytes)) {
        fail('invalid-bytes', 'a device-sent copy needs non-empty message proto bytes', { what: 'deviceSentMessage.message' });
    }
    if (!isDigitChatAddress(destinationJid)) {
        fail('invalid-address', 'a device-sent copy must name a recorded chat address as its destination', { what: 'deviceSentMessage.destinationJid' });
    }
    const inner = new proto_js_1.ProtoWriter().stringField(1, destinationJid).bytesField(2, new Uint8Array(protoBytes)).finish();
    return new proto_js_1.ProtoWriter().bytesField(DEVICE_SENT_FIELD, inner).finish();
};
exports.wrapDeviceSentMessageBytes = wrapDeviceSentMessageBytes;
const parseInteractive = (bytes, depth = 0) => {
    checkDepth(depth);
    const fields = (0, proto_js_1.readProtoFields)(bytes);
    const input = {};
    const headerBytes = fBytes(fields, 1);
    if (headerBytes !== undefined) {
        const header = (0, proto_js_1.readProtoFields)(headerBytes);
        const title = fString(header, 1);
        if (title !== undefined && title.length > 0) {
            input.headerTitle = title;
        }
        const subtitle = fString(header, 2);
        if (subtitle !== undefined && subtitle.length > 0) {
            input.headerSubtitle = subtitle;
        }
    }
    const bodyBytes = fBytes(fields, 2);
    if (bodyBytes !== undefined) {
        const text = fString((0, proto_js_1.readProtoFields)(bodyBytes), 1);
        if (text !== undefined && text.length > 0) {
            input.bodyText = text;
        }
    }
    const footerBytes = fBytes(fields, 3);
    if (footerBytes !== undefined) {
        const text = fString((0, proto_js_1.readProtoFields)(footerBytes), 1);
        if (text !== undefined && text.length > 0) {
            input.footerText = text;
        }
    }
    const flowBytes = fBytes(fields, 6);
    if (flowBytes !== undefined) {
        const flow = (0, proto_js_1.readProtoFields)(flowBytes);
        // HB-609 addendum 78: a button with an empty name or
        // empty params is a ghost the encoder refuses
        // (reqString on both) — it drops like a ghost
        // mention, and a repeated button keys once, exactly
        // as the encoder dedupes it, so neither commits a
        // shape the relay would refuse or rewrite.
        const buttons = [];
        const seenButtonKeys = new Set();
        for (const buttonBytes of fAllBytes(flow, 1)) {
            const button = (0, proto_js_1.readProtoFields)(buttonBytes);
            const name = fString(button, 1);
            const paramsJson = fString(button, 2);
            if (name === undefined || name.length === 0 || paramsJson === undefined || paramsJson.length === 0) {
                continue;
            }
            let buttonKey = JSON.stringify([name, paramsJson]);
            try {
                const params = JSON.parse(paramsJson);
                if (params !== null && typeof params === 'object' && typeof params['id'] === 'string') {
                    buttonKey = JSON.stringify([name, params['id']]);
                }
            }
            catch {
                // Unparseable params keep the pair key above.
            }
            if (seenButtonKeys.has(buttonKey)) {
                continue;
            }
            seenButtonKeys.add(buttonKey);
            checkCollectionCap(buttons.length + 1, MAX_INTERACTIVE_BUTTONS, 'invalid-interactive', 'interactive.buttons');
            buttons.push({ name, paramsJson });
        }
        if (buttons.length > 0) {
            input.buttons = buttons;
        }
        const messageParamsJson = fString(flow, 2);
        if (messageParamsJson !== undefined) {
            input.messageParamsJson = messageParamsJson;
        }
    }
    const carouselBytes = fBytes(fields, 7);
    if (carouselBytes !== undefined) {
        const carousel = (0, proto_js_1.readProtoFields)(carouselBytes);
        const cardEntries = fAllBytes(carousel, 1);
        // HB-953 addendum 10: the parse mirrors the
        // encoder's card dedupe — cards key on the
        // hash of their encoded bytes, the first
        // copy wins, and the cap counts unique
        // cards. The key is rebuilt from the parsed
        // card exactly as the relay re-encodes it; a
        // card the re-encode refuses (a nested
        // carousel) keys on its wire bytes instead,
        // so byte-identical copies still dedupe
        // without the parse gaining a new refusal.
        const seenCards = new Set();
        const cards = [];
        for (const card of cardEntries) {
            const parsedCard = parseInteractive(card, depth + 1);
            if (parsedCard === undefined) {
                continue;
            }
            let cardKey;
            try {
                cardKey = `enc:${sha256BytesHex(encodeInteractive(parsedCard, undefined, false, depth + 1))}`;
            }
            catch {
                cardKey = `raw:${sha256BytesHex(card)}`;
            }
            if (seenCards.has(cardKey)) {
                continue;
            }
            seenCards.add(cardKey);
            checkCollectionCap(cards.length + 1, MAX_CAROUSEL_CARDS, 'invalid-interactive', 'interactive.cards');
            cards.push(parsedCard);
        }
        if (cards.length > 0) {
            input.cards = cards;
        }
    }
    const context = parseContextInfo(fBytes(fields, 15), depth);
    applyContext(input, context);
    // HB-609 addendum 78: the encoder refuses an interactive
    // card with no header, body, buttons or cards — a wire
    // shape that degrades to that emptiness is no interactive
    // content at all, and the caller answers the structured
    // refusal instead of committing an unrelayable record.
    if (input.headerTitle === undefined && input.bodyText === undefined && input.buttons === undefined && input.cards === undefined) {
        return undefined;
    }
    return input;
};
const parseCore = (fields, depth = 0) => {
    checkDepth(depth);
    const result = { content: { text: '' } };
    const present = (field) => fBytes(fields, field);
    // Every context application in this parser also surfaces the
    // forwarding context on the ParsedMessage (HB-653 / SCAN-M1):
    // before, only the extended-text branch did, so a forwarded
    // image/video/document parsed with its forwarding context
    // silently dropped — and relay, which rebuilds from the parsed
    // message, dropped it for every shape. The content value itself
    // stays clean; the flags live on the wrapper, where the
    // extended-text branch always put them.
    const applyCtx = (target, patch) => {
        applyContext(target, patch);
        if (patch.isGroupStatus === true) {
            result.groupStatus = true;
        }
        if (patch.isForwarded === true) {
            result.forwarded = true;
        }
        if (patch.forwardingScore !== undefined) {
            result.forwardingScore = patch.forwardingScore;
        }
    };
    const conversation = fString(fields, 1);
    // HB-609 addendum 78: an empty conversation is a ghost
    // shape — the encoder refuses empty text, so committing
    // { text: '' } stored a record no relay could ever send.
    // It produces no text content here (another shape on the
    // wire may still win; otherwise the parse ends in the
    // structured unknown-shape refusal below).
    // fix1361 (HB-982 addendum 173): the build-side string
    // cap binds at parse too — a 300k text parsed, committed
    // and upserted whole, then every relay refused it
    // 'content/invalid-text': a committed record that could
    // never relay. An over-cap conversation is the same
    // invalid shape as an empty one.
    if (conversation !== undefined && conversation.length > 0 && conversation.length <= MAX_CONTENT_STRING_LENGTH) {
        result.content = { text: conversation };
        return result;
    }
    const distribution = present(2);
    if (distribution !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(distribution);
        const groupId = fString(inner, 1) ?? '';
        const distributionBytes = fBytes(inner, 2) ?? new Uint8Array(0);
        // fix1316 (HB-609 addendum 136): a distribution naming
        // no digit group or carrying no bytes is a ghost
        // shape — the encoder refuses both (reqGroupAddress /
        // reqBytes), so committing it stored a record no
        // relay could ever send and, on the channel plaintext
        // path, shadowed the valid post behind it. It
        // produces no content here, like the empty
        // conversation above; another shape on the wire may
        // still win, otherwise the parse ends in the
        // structured unknown-shape refusal.
        if (isDigitGroupAddress(groupId) && distributionBytes.length > 0) {
            result.content = {
                senderKeyDistribution: {
                    groupId,
                    distribution: distributionBytes
                }
            };
            return result;
        }
    }
    const image = present(3);
    if (image !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(image);
        const parsed = {
            ...readMediaCore(inner, { url: 1, mimetype: 2, caption: 3, fileSha256: 4, fileLength: 5, mediaKey: 8, fileEncSha256: 9, directPath: 11, mediaKeyTimestamp: 12, jpegThumbnail: 16 }, 'image')
        };
        const height = fDimension(inner, 6);
        if (height !== undefined) {
            parsed.height = height;
        }
        const width = fDimension(inner, 7);
        if (width !== undefined) {
            parsed.width = width;
        }
        if (fBool(inner, 25) === true) {
            parsed.viewOnce = true;
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 17), depth));
        result.content = { image: parsed };
        return result;
    }
    const contact = present(4);
    if (contact !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(contact);
        const card = { displayName: fString(inner, 1) ?? '', vcard: fString(inner, 16) ?? '' };
        // HB-609 addendum 151 (fix1744): a card missing its
        // required name or vcard is a ghost the encoder
        // refuses — refuse it here instead of committing it.
        if (card.displayName.length === 0 || card.vcard.length === 0) {
            fail('unknown-shape', 'contact message carried no complete contact card');
        }
        const parsed = { list: [card] };
        applyCtx(parsed, parseContextInfo(fBytes(inner, 17), depth));
        result.content = { contacts: parsed };
        return result;
    }
    const location = present(5);
    if (location !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(location);
        // HB-974 addendum 34: an absent coordinate is not 0 —
        // a name-only locationMessage used to parse as the
        // fabricated 0,0 (Null Island), inspect ready, and
        // relay coordinates the sender never sent. A
        // sub-message missing either coordinate (or carrying
        // a non-finite one) produces no location content,
        // the omission discipline fDimension applies; an
        // explicit fixed64 0,0 remains a real location.
        const latitude = fDouble(inner, 1);
        const longitude = fDouble(inner, 2);
        // HB-1022 addendum 2: the earth range binds at parse
        // too — a finite coordinate past the poles or the
        // antimeridian committed as fact and then failed the
        // encoder's own range gate on relay. Out-of-range
        // coordinates take the same omission as absent ones
        // (the event-location discipline): no location
        // content is produced.
        if (latitude !== undefined &&
            longitude !== undefined &&
            Number.isFinite(latitude) &&
            Number.isFinite(longitude) &&
            latitude >= -90 &&
            latitude <= 90 &&
            longitude >= -180 &&
            longitude <= 180) {
            const parsed = { latitude, longitude };
            const name = fString(inner, 3);
            if (name !== undefined) {
                parsed.name = name;
            }
            const address = fString(inner, 4);
            if (address !== undefined) {
                parsed.address = address;
            }
            const accuracy = fNum(inner, 7);
            if (accuracy !== undefined) {
                parsed.accuracyInMeters = accuracy;
            }
            applyCtx(parsed, parseContextInfo(fBytes(inner, 17), depth));
            result.content = { location: parsed };
            return result;
        }
    }
    const extended = present(6);
    if (extended !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(extended);
        // HB-609 addendum 78: extended text without text is
        // the same ghost — the encoder requires a non-empty
        // text (reqString), so a text-less extended shape
        // committed here could never relay. It produces no
        // extended content; the parse falls through like
        // the empty conversation above.
        const extendedText = fString(inner, 1);
        // fix1361 (HB-982 addendum 173): the string cap
        // binds the extended text like the conversation —
        // over-cap text is the same invalid shape.
        if (extendedText !== undefined && extendedText.length > 0 && extendedText.length <= MAX_CONTENT_STRING_LENGTH) {
            const parsed = { text: extendedText };
            // fix1272 (HB-1018 addendum 114): the parse
            // mirrors the encoder's domains — a preview
            // field outside its domain reads as absent
            // instead of relaying verbatim to the next
            // peer, the caption discipline.
            const matchedText = fString(inner, 2);
            if (matchedText !== undefined && matchedText.length <= media_js_1.MAX_MEDIA_LOCATOR_LENGTH && !CONTROL_OR_SPACE.test(matchedText)) {
                parsed.matchedText = matchedText;
            }
            const description = fString(inner, 5);
            if (description !== undefined && mediaTextInDomain(description)) {
                parsed.description = description;
            }
            const title = fString(inner, 6);
            if (title !== undefined && mediaTextInDomain(title)) {
                parsed.title = title;
            }
            const jpegThumbnail = fBytes(inner, 16);
            // HB-982 addendum 100: same decode bound as the media
            // core — an over-cap preview reads as absent so the
            // extended text relays. HB-982 addendum 139: the
            // 0-byte floor reads as absent too, mirroring the
            // media core.
            if (jpegThumbnail !== undefined && trueByteLength(jpegThumbnail) > 0 && trueByteLength(jpegThumbnail) <= MAX_JPEG_THUMBNAIL_BYTES) {
                parsed.jpegThumbnail = jpegThumbnail;
            }
            const context = parseContextInfo(fBytes(inner, 17), depth);
            applyCtx(parsed, context);
            result.content = { extendedText: parsed };
            if (context.isForwarded === true) {
                result.forwarded = true;
            }
            if (context.forwardingScore !== undefined) {
                result.forwardingScore = context.forwardingScore;
            }
            return result;
        }
    }
    const document = present(7);
    if (document !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(document);
        const parsed = {
            ...readMediaCore(inner, { url: 1, mimetype: 2, fileSha256: 4, fileLength: 5, mediaKey: 7, fileEncSha256: 9, directPath: 10, mediaKeyTimestamp: 11, jpegThumbnail: 16, caption: 20 }, 'document'),
            fileName: parseMediaFileName(fString(inner, 8))
        };
        const title = fString(inner, 3);
        // HB-1018 addendum 93: an out-of-domain title
        // reads as absent, the caption discipline above.
        if (title !== undefined && mediaTextInDomain(title)) {
            parsed.title = title;
        }
        const pageCount = fUint32(inner, 6);
        if (pageCount !== undefined) {
            parsed.pageCount = pageCount;
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 17), depth));
        result.content = { document: parsed };
        return result;
    }
    const audio = present(8);
    if (audio !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(audio);
        const parsed = {
            ...readMediaCore(inner, { url: 1, mimetype: 2, fileSha256: 3, fileLength: 4, mediaKey: 7, fileEncSha256: 8, directPath: 9, mediaKeyTimestamp: 10 }, 'audio')
        };
        const seconds = fSeconds(inner, 5);
        if (seconds !== undefined) {
            parsed.seconds = seconds;
        }
        const ptt = fBool(inner, 6);
        if (ptt !== undefined) {
            parsed.ptt = ptt;
        }
        const waveform = fBytes(inner, 19);
        // HB-982 addendum 97: the encoder's waveform cap
        // binds on parse too — an oversize peer waveform is
        // omitted rather than relayed into a proto the
        // encoder would refuse. fix1267 (addendum 166): the
        // floor binds too — a 0-byte waveform carries no
        // amplitude fact and the encoder refuses empty
        // bytes, so it reads as absent like the thumbnail
        // floor instead of failing the whole relay.
        if (waveform !== undefined && waveform.length > 0 && waveform.length <= MAX_WAVEFORM_BYTES) {
            parsed.waveform = waveform;
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 17), depth));
        result.content = { audio: parsed };
        return result;
    }
    const videoField9 = present(9);
    const videoBytes = videoField9 ?? present(66);
    if (videoBytes !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(videoBytes);
        const parsed = {
            ...readMediaCore(inner, { url: 1, mimetype: 2, fileSha256: 3, fileLength: 4, mediaKey: 6, caption: 7, fileEncSha256: 11, directPath: 13, mediaKeyTimestamp: 14, jpegThumbnail: 16 }, 'video')
        };
        const seconds = fSeconds(inner, 5);
        if (seconds !== undefined) {
            parsed.seconds = seconds;
        }
        if (fBool(inner, 8) === true) {
            parsed.gifPlayback = true;
        }
        const height = fDimension(inner, 9);
        if (height !== undefined) {
            parsed.height = height;
        }
        const width = fDimension(inner, 10);
        if (width !== undefined) {
            parsed.width = width;
        }
        if (fBool(inner, 20) === true) {
            parsed.viewOnce = true;
        }
        const motionOffset = fNum(inner, 29);
        if (motionOffset !== undefined && motionOffset <= MAX_MOTION_PHOTO_OFFSET_MS) {
            parsed.motionPhotoPresentationOffsetMs = motionOffset;
        }
        // fix1270 (HB-729 addendum 51): ptv names the
        // field the video was actually parsed from. A
        // field 66 standing beside a parsed field 9 is an
        // unparsed sibling and stamps nothing; a field 66
        // that is the source classifies only when it
        // yields an encodable video core, so an empty
        // field 66 produces no ghost video content.
        const fromPtvField = videoField9 === undefined;
        if (!fromPtvField || (parsed.url !== '' && parsed.fileSha256 !== undefined)) {
            if (fromPtvField) {
                parsed.ptv = true;
            }
            applyCtx(parsed, parseContextInfo(fBytes(inner, 17), depth));
            result.content = { video: parsed };
            return result;
        }
    }
    const protocol = present(12);
    if (protocol !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(protocol);
        const type = fNum(inner, 2) ?? 0;
        const keyBytes = fBytes(inner, 1);
        if (type === 0) {
            // HB-609 addendum 151 (fix1744): a delete naming
            // no complete target key is a ghost shape, like
            // the pin arm — never a committed record pointing
            // at the empty key.
            const deleteKey = keyBytes === undefined ? undefined : parseMessageKey(keyBytes);
            if (deleteKey === undefined || !isCompleteMessageKey(deleteKey)) {
                fail('unknown-shape', 'protocol message type 0 (delete) carried no complete target key');
            }
            result.content = { delete: { key: deleteKey } };
            return result;
        }
        if (type === 11) {
            result.content = { sharePhoneNumber: true };
            return result;
        }
        if (type === 3) {
            const parsed = { expirationSeconds: fNum(inner, 4) ?? 0 };
            const settingTimestamp = fNum(inner, 5);
            if (settingTimestamp !== undefined) {
                parsed.settingTimestamp = settingTimestamp;
            }
            result.content = { disappearingSetting: parsed };
            return result;
        }
        if (type === 5) {
            // History-sync notification (parse-only, like the other
            // receive-only protocol arms): the payload names a media
            // blob (or carries the first chunk inline) that the
            // history pipeline downloads, inflates and decodes. A
            // notification with no payload field at all still parses
            // — the pipeline's gates decide whether it is usable.
            const notificationBytes = fBytes(inner, 6);
            const parsed = {};
            if (notificationBytes !== undefined) {
                const notification = (0, proto_js_1.readProtoFields)(notificationBytes);
                const fileSha256 = fBytes(notification, 1);
                if (fileSha256 !== undefined) {
                    parsed.fileSha256 = fileSha256;
                }
                const fileLength = fNum(notification, 2);
                if (fileLength !== undefined) {
                    parsed.fileLength = fileLength;
                }
                const mediaKey = fBytes(notification, 3);
                if (mediaKey !== undefined) {
                    parsed.mediaKey = mediaKey;
                }
                const fileEncSha256 = fBytes(notification, 4);
                if (fileEncSha256 !== undefined) {
                    parsed.fileEncSha256 = fileEncSha256;
                }
                const directPath = fString(notification, 5);
                if (directPath !== undefined) {
                    parsed.directPath = directPath;
                }
                const syncType = fNum(notification, 6);
                if (syncType !== undefined) {
                    parsed.syncType = syncType;
                }
                const chunkOrder = fNum(notification, 7);
                if (chunkOrder !== undefined) {
                    parsed.chunkOrder = chunkOrder;
                }
                const originalMessageId = fString(notification, 8);
                if (originalMessageId !== undefined) {
                    parsed.originalMessageId = originalMessageId;
                }
                // HB-974 addendum 31: progress is a percentage
                // with the recorded domain 0–100; a wire value
                // past it reads as absent (the history
                // decoder's fCount rule), never as a
                // completion the peer did not state.
                const progress = fNum(notification, 9);
                if (progress !== undefined && progress <= 100) {
                    parsed.progress = progress;
                }
                const oldestMsgInChunkTimestampSec = fNum(notification, 10);
                if (oldestMsgInChunkTimestampSec !== undefined) {
                    parsed.oldestMsgInChunkTimestampSec = oldestMsgInChunkTimestampSec;
                }
                const inlinePayload = fBytes(notification, 11);
                if (inlinePayload !== undefined) {
                    parsed.initialHistBootstrapInlinePayload = inlinePayload;
                }
                const peerDataRequestSessionId = fString(notification, 12);
                if (peerDataRequestSessionId !== undefined) {
                    parsed.peerDataRequestSessionId = peerDataRequestSessionId;
                }
            }
            result.content = { historySyncNotification: parsed };
            return result;
        }
        if (type === 7 && fBytes(inner, 8) !== undefined) {
            // HB-1035 addendum 26: app-state sync key request —
            // field 8 carries the request, field 1 repeats one
            // AppStateSyncKeyId (field 1: keyId bytes) per
            // named key. Dispatch is field-based: the recorded
            // share arm below also answers type 7 when field 7
            // (not 8) carries the payload.
            const requestBytes = fBytes(inner, 8);
            const request = (0, proto_js_1.readProtoFields)(requestBytes);
            const idEntries = fAllBytes(request, 1);
            if (idEntries.length === 0 || idEntries.length > 16) {
                fail('unknown-shape', 'protocol message type 7 (app-state key request) carried no usable key ids');
            }
            const keyIds = [];
            for (const entryBytes of idEntries) {
                const keyId = fBytes((0, proto_js_1.readProtoFields)(entryBytes), 1);
                if (keyId === undefined || keyId.length === 0 || keyId.length > 1024) {
                    fail('unknown-shape', 'an app-state key request entry carries an unusable key id');
                }
                keyIds.push(keyId);
            }
            result.content = { appStateSyncKeyRequest: { keyIds } };
            return result;
        }
        if (type === 6 || type === 7) {
            // App-state sync key share (parse-only, HB-1035
            // addendum 14): field 7 carries the share. A share
            // with no usable key entry is an unknown shape,
            // like the member-label arm — never a silent drop
            // of the keys the sync depends on. Byte caps mirror
            // the credentials boundary that will judge the
            // records (keyId/fingerprint ≤ 1024, keyData ≤ 1024
            // here and exactly 32 at the store).
            const shareBytes = fBytes(inner, 7);
            if (shareBytes === undefined) {
                fail('unknown-shape', 'protocol message type 7 (app-state key share) carried no key share payload');
            }
            const share = (0, proto_js_1.readProtoFields)(shareBytes);
            const keyEntries = fAllBytes(share, 1);
            if (keyEntries.length === 0 || keyEntries.length > 16) {
                fail('unknown-shape', 'protocol message type 7 (app-state key share) carried no usable key entries');
            }
            const keys = [];
            for (const entryBytes of keyEntries) {
                const entry = (0, proto_js_1.readProtoFields)(entryBytes);
                const keyIdMessage = fBytes(entry, 1);
                const keyDataMessage = fBytes(entry, 2);
                if (keyIdMessage === undefined || keyDataMessage === undefined) {
                    fail('unknown-shape', 'an app-state key share entry is missing its keyId or keyData');
                }
                const keyId = fBytes((0, proto_js_1.readProtoFields)(keyIdMessage), 1);
                const keyDataFields = (0, proto_js_1.readProtoFields)(keyDataMessage);
                const keyData = fBytes(keyDataFields, 1);
                const fingerprint = fBytes(keyDataFields, 2);
                const timestamp = fNum(keyDataFields, 3);
                if (keyId === undefined ||
                    keyId.length === 0 ||
                    keyId.length > 1024 ||
                    keyData === undefined ||
                    keyData.length === 0 ||
                    keyData.length > 1024 ||
                    (fingerprint !== undefined && fingerprint.length > 1024)) {
                    fail('unknown-shape', 'an app-state key share entry carries unusable key material');
                }
                keys.push({
                    keyId: keyId,
                    keyData: keyData,
                    ...(fingerprint !== undefined ? { fingerprint } : {}),
                    ...(timestamp !== undefined && Number.isSafeInteger(timestamp) && timestamp >= 0 ? { timestamp } : {})
                });
            }
            result.content = { appStateSyncKeyShare: { keys } };
            return result;
        }
        if (type === 27) {
            const limitBytes = fBytes(inner, 24);
            const parsed = { sharingLimited: false };
            if (limitBytes !== undefined) {
                const limit = (0, proto_js_1.readProtoFields)(limitBytes);
                parsed.sharingLimited = fBool(limit, 1) ?? false;
                const trigger = fNum(limit, 2);
                if (trigger !== undefined) {
                    parsed.trigger = trigger;
                }
                if (fBool(limit, 4) === true) {
                    parsed.initiatedByMe = true;
                }
            }
            result.content = { limitSharing: parsed };
            return result;
        }
        if (type === 34) {
            const themeBytes = fBytes(inner, 30);
            if (themeBytes === undefined) {
                fail('unknown-shape', 'protocol message type 34 (chat theme) carried no theme setting payload');
            }
            result.content = { chatTheme: parseChatThemeSetting(themeBytes) };
            return result;
        }
        if (type === 25) {
            // Status-mention notice (HB-1082): field 1
            // carries the status message key. A type 25
            // without a complete key is an unknown shape,
            // like the type 30 arm below.
            const keyBytes = fBytes(inner, 1);
            const key = keyBytes === undefined ? undefined : parseMessageKey(keyBytes);
            if (key === undefined || !isCompleteMessageKey(key)) {
                fail('unknown-shape', 'protocol message type 25 (status mention) carried no complete status key');
            }
            result.content = { statusMention: { key: key } };
            return result;
        }
        if (type === 30) {
            // Group member label change (HB-1052): field 27
            // carries the label submessage. A type 30 without
            // a well-formed label is an unknown shape, like
            // the type 34 arm above — never a silent drop.
            const labelBytes = fBytes(inner, 27);
            const memberLabel = labelBytes === undefined ? undefined : parseMemberLabel(labelBytes);
            if (memberLabel === undefined) {
                fail('unknown-shape', 'protocol message type 30 (member label) carried no well-formed memberLabel payload');
            }
            result.content = { memberLabel: memberLabel };
            return result;
        }
        fail('unknown-shape', `protocol message type ${type} has no content shape in this layer`);
    }
    const contactsArray = present(13);
    if (contactsArray !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(contactsArray);
        const contactEntries = fAllBytes(inner, 2);
        // HB-953 addendum 10: the parse mirrors the
        // encoder's card dedupe — a card is its
        // (displayName, vcard) pair, the first copy
        // wins, and the cap counts unique cards
        // instead of refusing a list the encoder
        // builds from the same copies.
        const seenCards = new Set();
        const list = [];
        for (const cardBytes of contactEntries) {
            const card = (0, proto_js_1.readProtoFields)(cardBytes);
            const displayName = fString(card, 1) ?? '';
            const vcard = fString(card, 16) ?? '';
            // fix1744: a ghost card (no name or no vcard)
            // drops like a ghost list row; a list left with
            // no sound card refuses below.
            if (displayName.length === 0 || vcard.length === 0) {
                continue;
            }
            const cardKey = JSON.stringify([displayName, vcard]);
            if (seenCards.has(cardKey)) {
                continue;
            }
            seenCards.add(cardKey);
            checkCollectionCap(list.length + 1, MAX_CONTACTS, 'invalid-contacts', 'contacts.list');
            list.push({ displayName, vcard });
        }
        if (list.length === 0) {
            fail('unknown-shape', 'contacts message carried no complete contact card');
        }
        const parsed = { list };
        const displayName = fString(inner, 1);
        if (displayName !== undefined) {
            parsed.displayName = displayName;
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 17), depth));
        result.content = { contacts: parsed };
        return result;
    }
    const liveLocation = present(18);
    if (liveLocation !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(liveLocation);
        // HB-974 addendum 34: the live-location sub-message
        // takes the same absent-coordinate omission — a
        // caption-only live location fabricates no 0,0.
        const latitude = fDouble(inner, 1);
        const longitude = fDouble(inner, 2);
        // HB-1022 addendum 2: the live arm takes the same
        // earth-range binding as the plain location above.
        if (latitude !== undefined &&
            longitude !== undefined &&
            Number.isFinite(latitude) &&
            Number.isFinite(longitude) &&
            latitude >= -90 &&
            latitude <= 90 &&
            longitude >= -180 &&
            longitude <= 180) {
            const parsed = { latitude, longitude, live: true };
            const accuracy = fNum(inner, 3);
            if (accuracy !== undefined) {
                parsed.accuracyInMeters = accuracy;
            }
            const caption = fString(inner, 6);
            if (caption !== undefined) {
                parsed.caption = caption;
            }
            applyCtx(parsed, parseContextInfo(fBytes(inner, 17), depth));
            result.content = { location: parsed };
            return result;
        }
    }
    const sticker = present(26);
    if (sticker !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(sticker);
        const audioBytes = fBytes(inner, 26);
        if (audioBytes !== undefined) {
            const stickerParsed = {
                ...readMediaCore(inner, { url: 1, mimetype: 5, fileSha256: 2, fileEncSha256: 3, mediaKey: 4, directPath: 8, fileLength: 9, mediaKeyTimestamp: 10 }, 'sticker')
            };
            // HB-1041 addendum 1: the sticker facts the
            // encoder now writes are read back, so a relay
            // keeps the canvas and animation the sender
            // stamped.
            const stickerHeight = fDimension(inner, 6);
            if (stickerHeight !== undefined) {
                stickerParsed.height = stickerHeight;
            }
            const stickerWidth = fDimension(inner, 7);
            if (stickerWidth !== undefined) {
                stickerParsed.width = stickerWidth;
            }
            if (fBool(inner, 13) === true) {
                stickerParsed.isAnimated = true;
            }
            if (fBool(inner, 19) === true) {
                stickerParsed.isAvatar = true;
            }
            if (fBool(inner, 21) === true) {
                stickerParsed.isLottie = true;
            }
            const stickerEmojis = fString(inner, 25);
            // HB-1018 addendum 93: out-of-domain emojis
            // read as absent, the caption discipline.
            if (stickerEmojis !== undefined && mediaTextInDomain(stickerEmojis)) {
                stickerParsed.emojis = stickerEmojis;
            }
            const audioInner = (0, proto_js_1.readProtoFields)(audioBytes);
            const audioParsed = {
                ...readMediaCore(audioInner, { url: 1, mimetype: 2, fileSha256: 3, fileLength: 4, mediaKey: 7, fileEncSha256: 8, directPath: 9, mediaKeyTimestamp: 10 }, 'audio')
            };
            const seconds = fSeconds(audioInner, 5);
            if (seconds !== undefined) {
                audioParsed.seconds = seconds;
            }
            if (fBool(audioInner, 6) === true) {
                audioParsed.ptt = true;
            }
            const stickerAudioWaveform = fBytes(audioInner, 19);
            // fix1267 (HB-982 addendum 166): the 0-byte
            // floor binds here too, the audio site's twin.
            if (stickerAudioWaveform !== undefined && stickerAudioWaveform.length > 0 && stickerAudioWaveform.length <= MAX_WAVEFORM_BYTES) {
                audioParsed.waveform = stickerAudioWaveform;
            }
            // HB-984 addendum 10: field 26's mere presence
            // classified the sticker as stickerAudio even
            // when the sub-message carried no media fact at
            // all (empty, or unknown proto fields only) —
            // the phantom audio (empty url from
            // readMediaCore) then failed the relay encode
            // and a lawful plain sticker was lost whole.
            // Field 26 classifies only when its sub-message
            // yields an encodable audio core (a usable url
            // and the 32-byte digest writeMediaCore
            // requires); a zero-parse field 26 falls
            // through to the plain sticker below.
            if (audioParsed.url !== '' && audioParsed.fileSha256 !== undefined) {
                const parsed = { sticker: stickerParsed, audio: audioParsed };
                applyCtx(parsed, parseContextInfo(fBytes(inner, 17), depth));
                result.content = { stickerAudio: parsed };
                return result;
            }
        }
        const parsed = {
            ...readMediaCore(inner, { url: 1, mimetype: 5, fileSha256: 2, fileEncSha256: 3, mediaKey: 4, directPath: 8, fileLength: 9, mediaKeyTimestamp: 10 }, 'sticker')
        };
        const height = fDimension(inner, 6);
        if (height !== undefined) {
            parsed.height = height;
        }
        const width = fDimension(inner, 7);
        if (width !== undefined) {
            parsed.width = width;
        }
        if (fBool(inner, 13) === true) {
            parsed.isAnimated = true;
        }
        if (fBool(inner, 19) === true) {
            parsed.isAvatar = true;
        }
        if (fBool(inner, 21) === true) {
            parsed.isLottie = true;
        }
        const emojis = fString(inner, 25);
        // HB-1018 addendum 93: out-of-domain emojis read
        // as absent, the caption discipline.
        if (emojis !== undefined && mediaTextInDomain(emojis)) {
            parsed.emojis = emojis;
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 17), depth));
        result.content = { sticker: parsed };
        return result;
    }
    const groupInvite = present(28);
    if (groupInvite !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(groupInvite);
        const parsed = {
            groupJid: fString(inner, 1) ?? '',
            inviteCode: fString(inner, 2) ?? ''
        };
        // fix1744: the invite's required group address and
        // code take the encoder's domain at parse.
        if (!isDigitGroupAddress(parsed.groupJid) || parsed.inviteCode.length === 0) {
            fail('unknown-shape', 'group invite message carried no complete group invite');
        }
        const inviteExpiration = fEpochSeconds(inner, 3);
        if (inviteExpiration !== undefined) {
            parsed.inviteExpiration = inviteExpiration;
        }
        const groupName = fString(inner, 4);
        if (groupName !== undefined) {
            parsed.groupName = groupName;
        }
        const caption = fString(inner, 6);
        if (caption !== undefined) {
            parsed.caption = caption;
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 7), depth));
        result.content = { groupInvite: parsed };
        return result;
    }
    const templateReply = present(29);
    if (templateReply !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(templateReply);
        const parsed = { selectedButtonId: fString(inner, 1) ?? '' };
        if (parsed.selectedButtonId.length === 0) {
            fail('unknown-shape', 'button reply message carried no selected button id');
        }
        const displayText = fString(inner, 2);
        if (displayText !== undefined) {
            parsed.displayText = displayText;
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 3), depth));
        result.content = { buttonReply: parsed };
        return result;
    }
    const product = present(30);
    if (product !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(product);
        const snapshotBytes = fBytes(inner, 1);
        const snapshot = snapshotBytes !== undefined ? (0, proto_js_1.readProtoFields)(snapshotBytes) : [];
        const parsed = {
            productId: fString(snapshot, 2) ?? '',
            title: fString(snapshot, 3) ?? ''
        };
        if (parsed.productId.length === 0 || parsed.title.length === 0) {
            fail('unknown-shape', 'product message carried no complete product snapshot');
        }
        const imageBytes = fBytes(snapshot, 1);
        if (imageBytes !== undefined) {
            const imageInner = (0, proto_js_1.readProtoFields)(imageBytes);
            parsed.image = readMediaCore(imageInner, { url: 1, mimetype: 2, caption: 3, fileSha256: 4, fileLength: 5, mediaKey: 8, fileEncSha256: 9, directPath: 11, mediaKeyTimestamp: 12, jpegThumbnail: 16 }, 'image');
        }
        const description = fString(snapshot, 4);
        if (description !== undefined) {
            parsed.description = description;
        }
        const currencyCode = fString(snapshot, 5);
        if (currencyCode !== undefined) {
            parsed.currencyCode = currencyCode;
        }
        const priceAmount1000 = fNum(snapshot, 6);
        if (priceAmount1000 !== undefined) {
            parsed.priceAmount1000 = priceAmount1000;
        }
        const retailerId = fString(snapshot, 7);
        if (retailerId !== undefined) {
            parsed.retailerId = retailerId;
        }
        const url = fString(snapshot, 8);
        if (url !== undefined) {
            parsed.url = url;
        }
        const businessOwnerJid = fString(inner, 2);
        // fix1744: an optional owner outside the user-address
        // domain degrades to absent, never a ghost fact.
        if (businessOwnerJid !== undefined && (0, exports.isDigitUserAddress)(businessOwnerJid)) {
            parsed.businessOwnerJid = businessOwnerJid;
        }
        const body = fString(inner, 5);
        if (body !== undefined) {
            parsed.body = body;
        }
        const footer = fString(inner, 6);
        if (footer !== undefined) {
            parsed.footer = footer;
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 17), depth));
        result.content = { product: parsed };
        return result;
    }
    const list = present(36);
    if (list !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(list);
        const sectionEntries = fAllBytes(inner, 5);
        checkCollectionCap(sectionEntries.length, MAX_LIST_SECTIONS, 'invalid-interactive', 'list.sections');
        // HB-609 addendum 78: the list shape the encoder
        // accepts needs a non-empty title and button text
        // and at least one row with a non-empty title and
        // row id (reqString on each; row ids dedupe across
        // the whole list, sections dedupe by content, and
        // a section whose rows all drop is not emitted).
        // The parse mirrors that bar: ghost rows drop, and
        // a shape left below it produces no list content.
        let parsedRowTotal = 0;
        const seenRowIds = new Set();
        const seenSections = new Set();
        const parsedSections = [];
        for (const sectionBytes of sectionEntries) {
            const section = (0, proto_js_1.readProtoFields)(sectionBytes);
            const rowEntries = fAllBytes(section, 2);
            checkCollectionCap(rowEntries.length, MAX_LIST_ROWS_PER_SECTION, 'invalid-interactive', 'list.sections[].rows');
            parsedRowTotal += rowEntries.length;
            checkCollectionCap(parsedRowTotal, MAX_LIST_ROWS_TOTAL, 'invalid-interactive', 'list rows total');
            const parsedRows = [];
            const rowKeys = [];
            for (const rowBytes of rowEntries) {
                const row = (0, proto_js_1.readProtoFields)(rowBytes);
                const rowTitle = fString(row, 1);
                const rowId = fString(row, 3);
                if (rowTitle === undefined || rowTitle.length === 0 || rowId === undefined || rowId.length === 0 || seenRowIds.has(rowId)) {
                    continue;
                }
                seenRowIds.add(rowId);
                const parsedRow = { title: rowTitle, rowId };
                const rowDescription = fString(row, 2);
                if (rowDescription !== undefined) {
                    parsedRow.description = rowDescription;
                }
                rowKeys.push(JSON.stringify([rowId, rowTitle, rowDescription ?? '']));
                parsedRows.push(parsedRow);
            }
            if (parsedRows.length === 0) {
                continue;
            }
            const sectionTitle = fString(section, 1);
            const sectionKey = JSON.stringify([sectionTitle ?? '', rowKeys]);
            if (seenSections.has(sectionKey)) {
                continue;
            }
            seenSections.add(sectionKey);
            const parsedSection = { rows: parsedRows };
            if (sectionTitle !== undefined) {
                parsedSection.title = sectionTitle;
            }
            parsedSections.push(parsedSection);
        }
        const listTitle = fString(inner, 1);
        const listButtonText = fString(inner, 3);
        if (listTitle !== undefined && listTitle.length > 0 && listButtonText !== undefined && listButtonText.length > 0 && parsedSections.length > 0) {
            const parsed = { title: listTitle, buttonText: listButtonText, sections: parsedSections };
            const description = fString(inner, 2);
            if (description !== undefined) {
                parsed.description = description;
            }
            const footerText = fString(inner, 7);
            if (footerText !== undefined) {
                parsed.footerText = footerText;
            }
            applyCtx(parsed, parseContextInfo(fBytes(inner, 8), depth));
            result.content = { list: parsed };
            return result;
        }
    }
    const listResponse = present(39);
    if (listResponse !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(listResponse);
        const parsed = { selectedRowId: '' };
        const title = fString(inner, 1);
        if (title !== undefined) {
            parsed.title = title;
        }
        const replyBytes = fBytes(inner, 3);
        if (replyBytes !== undefined) {
            parsed.selectedRowId = fString((0, proto_js_1.readProtoFields)(replyBytes), 1) ?? '';
        }
        const description = fString(inner, 5);
        if (description !== undefined) {
            parsed.description = description;
        }
        if (parsed.selectedRowId.length === 0) {
            fail('unknown-shape', 'list reply message carried no selected row id');
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 4), depth));
        result.content = { listReply: parsed };
        return result;
    }
    const buttons = present(42);
    if (buttons !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(buttons);
        const buttonEntries = fAllBytes(inner, 9);
        checkCollectionCap(buttonEntries.length, MAX_BUTTONS, 'invalid-interactive', 'buttons.buttons');
        // HB-609 addendum 78: the buttons shape the encoder
        // accepts needs a non-empty content text and at
        // least one button with a non-empty id and display
        // text (reqString on each, first id wins). A wire
        // shape below that bar is a ghost: ghost buttons
        // drop, and a shape left with no text or no sound
        // button produces no buttons content.
        const parsedButtons = [];
        const seenButtonIds = new Set();
        for (const buttonBytes of buttonEntries) {
            const button = (0, proto_js_1.readProtoFields)(buttonBytes);
            const textBytes = fBytes(button, 2);
            const buttonId = fString(button, 1);
            const displayText = textBytes !== undefined ? fString((0, proto_js_1.readProtoFields)(textBytes), 1) : undefined;
            if (buttonId === undefined ||
                buttonId.length === 0 ||
                displayText === undefined ||
                displayText.length === 0 ||
                seenButtonIds.has(buttonId)) {
                continue;
            }
            seenButtonIds.add(buttonId);
            parsedButtons.push({ buttonId, displayText });
        }
        const contentText = fString(inner, 6);
        if (contentText !== undefined && contentText.length > 0 && parsedButtons.length > 0) {
            const parsed = { contentText, buttons: parsedButtons };
            const footerText = fString(inner, 7);
            if (footerText !== undefined) {
                parsed.footerText = footerText;
            }
            applyCtx(parsed, parseContextInfo(fBytes(inner, 8), depth));
            result.content = { buttons: parsed };
            return result;
        }
    }
    const buttonsResponse = present(43);
    if (buttonsResponse !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(buttonsResponse);
        const parsed = { selectedButtonId: fString(inner, 1) ?? '' };
        if (parsed.selectedButtonId.length === 0) {
            fail('unknown-shape', 'button reply message carried no selected button id');
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 3), depth));
        result.content = { buttonReply: parsed };
        return result;
    }
    const interactive = present(45);
    if (interactive !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(interactive);
        const widgetBytes = fBytes(inner, 8);
        // HB-609 addendum 78: a widget without payload data
        // is not an a2ui shape the encoder can relay
        // (reqString on data) — it falls to the interactive
        // parse below, whose body/context surface is the
        // preview such a widget degrades to.
        const widgetData = widgetBytes !== undefined ? fString((0, proto_js_1.readProtoFields)(widgetBytes), 2) : undefined;
        if (widgetBytes !== undefined && widgetData !== undefined && widgetData.length > 0) {
            const widget = (0, proto_js_1.readProtoFields)(widgetBytes);
            const parsed = { data: widgetData };
            const uuid = fString(widget, 1);
            if (uuid !== undefined) {
                parsed.uuid = uuid;
            }
            const type = fString(widget, 3);
            if (type !== undefined) {
                parsed.type = type;
            }
            const fallback = fString(widget, 4);
            if (fallback !== undefined) {
                parsed.fallback = fallback;
            }
            const bodyBytes = fBytes(inner, 2);
            if (bodyBytes !== undefined) {
                const text = fString((0, proto_js_1.readProtoFields)(bodyBytes), 1);
                if (text !== undefined) {
                    parsed.text = text;
                }
            }
            applyCtx(parsed, parseContextInfo(fBytes(inner, 15), depth));
            result.content = { a2ui: parsed };
            return result;
        }
        const parsedInteractive = parseInteractive(interactive, depth);
        if (parsedInteractive === undefined) {
            fail('invalid-interactive', 'a parsed interactive message carries no header, body, buttons or cards');
        }
        result.content = { interactive: parsedInteractive };
        // parseInteractive applies the context (field 15) to the
        // content value itself; surface its forwarding context on
        // the wrapper like every other shape (HB-653).
        const interactivePatch = parseContextInfo(fBytes((0, proto_js_1.readProtoFields)(interactive), 15), depth);
        if (interactivePatch.isForwarded === true) {
            result.forwarded = true;
        }
        if (interactivePatch.forwardingScore !== undefined) {
            result.forwardingScore = interactivePatch.forwardingScore;
        }
        return result;
    }
    const reaction = present(46);
    if (reaction !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(reaction);
        const keyBytes = fBytes(inner, 1);
        const parsed = {
            key: keyBytes !== undefined ? parseMessageKey(keyBytes) : { chat: '', id: '' },
            text: fString(inner, 2) ?? ''
        };
        // fix1744: a reaction naming no complete target, or
        // carrying no reaction text, is a ghost record.
        if (!isCompleteMessageKey(parsed.key) || parsed.text.length === 0) {
            fail('unknown-shape', 'reaction message carried no complete target key and reaction text');
        }
        const senderTimestampMs = fTimestampMs(inner, 4);
        if (senderTimestampMs !== undefined) {
            parsed.senderTimestampMs = senderTimestampMs;
        }
        result.content = { reaction: parsed };
        return result;
    }
    // HB-946: every recorded poll-creation outer field carries the
    // same inner layout — V1 (49), V2 (60), V3 (64), V5 (111) and
    // V6 (119). Only V3 is ever generated here; the rest are
    // receive-only so polls created by other clients still register.
    const pollCreationBytes = present(64) ?? present(49) ?? present(60) ?? present(111) ?? present(119);
    if (pollCreationBytes !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(pollCreationBytes);
        const optionEntries = fAllBytes(inner, 3);
        if (optionEntries.length > MAX_POLL_OPTIONS) {
            fail('invalid-poll-options', `a parsed pollCreation carries at most ${MAX_POLL_OPTIONS} options, got ${optionEntries.length}`, {
                count: optionEntries.length
            });
        }
        // HB-1018 addendum 18: a blank poll name or option is a
        // ghost the send path can never build; refuse it at the
        // parse boundary like the encKey length rule below.
        const pollName = fString(inner, 2) ?? '';
        if (pollName.trim().length === 0) {
            fail('invalid-string', 'a parsed pollCreation.name must be a non-blank string');
        }
        const pollOptions = optionEntries.map((optionBytes) => fString((0, proto_js_1.readProtoFields)(optionBytes), 1) ?? '');
        if (pollOptions.some((option) => option.trim().length === 0)) {
            fail('invalid-poll-options', 'every parsed poll option must be a non-blank string');
        }
        // HB-953 addendum 10: the encoder refuses a
        // repeated option name (its vote hash would
        // collide with itself) — the parse refuses it
        // beside the blank-name refusal instead of
        // committing a poll no relay can rebuild.
        if (new Set(pollOptions).size !== pollOptions.length) {
            fail('invalid-poll-options', 'parsed pollCreation.options must not repeat an option name');
        }
        const parsed = { name: pollName, options: pollOptions };
        const encKey = fBytes(inner, 1);
        if (encKey !== undefined) {
            // Same parse-boundary length rule as the message secret
            // (HB-655 / SCAN-M3): the creation encoder stamps exactly
            // 32 bytes (optBytes with exact length), so any other
            // length is malformed wire data, not a usable key.
            if (encKey.byteLength !== 32) {
                fail('invalid-poll-enc-key', `a parsed poll encKey must be exactly 32 bytes, got ${encKey.byteLength}`, {
                    length: encKey.byteLength
                });
            }
            parsed.encKey = encKey;
        }
        // HB-1022 addendum 4: selectableCount names how
        // many of the options may be chosen, so its
        // domain is 1..options.length — a wire value
        // outside it reads as absent, the addendum 2
        // degradation, instead of committing a poll
        // the relay refuses.
        const selectableCount = fNum(inner, 4);
        if (selectableCount !== undefined && selectableCount >= 1 && selectableCount <= pollOptions.length) {
            parsed.selectableCount = selectableCount;
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 5), depth));
        result.content = { pollCreation: parsed };
        return result;
    }
    const pollUpdate = present(50);
    if (pollUpdate !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(pollUpdate);
        const keyBytes = fBytes(inner, 1);
        const voteBytes = fBytes(inner, 2);
        const vote = voteBytes !== undefined ? (0, proto_js_1.readProtoFields)(voteBytes) : [];
        const parsed = {
            pollKey: keyBytes !== undefined ? parseMessageKey(keyBytes) : { chat: '', id: '' },
            encPayload: fBytes(vote, 1) ?? new Uint8Array(0),
            encIv: fBytes(vote, 2) ?? new Uint8Array(0)
        };
        // fix1744: a vote naming no complete poll key, or
        // missing its encrypted payload/IV, is a ghost — the
        // empty bytes were fabricated here and entered the
        // vote decryption surface as a real vote.
        if (!isCompleteMessageKey(parsed.pollKey) || parsed.encPayload.length === 0 || parsed.encIv.length === 0) {
            fail('unknown-shape', 'poll vote message carried no complete poll key, payload and IV');
        }
        const senderTimestampMs = fTimestampMs(inner, 4);
        if (senderTimestampMs !== undefined) {
            parsed.senderTimestampMs = senderTimestampMs;
        }
        result.content = { pollVote: parsed };
        return result;
    }
    const requestPhone = present(54);
    if (requestPhone !== undefined) {
        result.content = { requestPhoneNumber: true };
        return result;
    }
    const scheduledCreation = present(61);
    if (scheduledCreation !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(scheduledCreation);
        // HB-1022 addendum 6: the required timestamp
        // takes the wire ceiling like the encoder's
        // reqTimestampMs — past it the field degrades
        // to 0, the absent reading, never a committed
        // value the relay refuses.
        const parsed = {
            scheduledTimestampMs: fTimestampMs(inner, 1) ?? 0
        };
        const callType = fNum(inner, 2);
        if (callType === 1) {
            parsed.callType = 'voice';
        }
        else if (callType === 2) {
            parsed.callType = 'video';
        }
        const title = fString(inner, 3);
        if (title !== undefined) {
            parsed.title = title;
        }
        result.content = { scheduledCallCreation: parsed };
        return result;
    }
    const scheduledEdit = present(65);
    if (scheduledEdit !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(scheduledEdit);
        const keyBytes = fBytes(inner, 1);
        // HB-609 addendum 138 (fix1429): an edit without a
        // complete target key is a ghost shape — it used
        // to commit naming the empty key, a record the
        // encoder refuses to relay. Refuse it here,
        // like the type 25 arm above.
        const editKey = keyBytes === undefined ? undefined : parseMessageKey(keyBytes);
        if (editKey === undefined || !isCompleteMessageKey(editKey)) {
            fail('unknown-shape', 'scheduled call edit message carried no complete target key');
        }
        const parsed = {
            key: editKey
        };
        if (fNum(inner, 2) === 1) {
            parsed.editType = 'cancel';
        }
        result.content = { scheduledCallEdit: parsed };
        return result;
    }
    const pin = present(63);
    if (pin !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(pin);
        const keyBytes = fBytes(inner, 1);
        // HB-609 addendum 138 (fix1429): a pin without a
        // complete target key is a ghost shape — it used
        // to commit naming the empty key, a record the
        // encoder refuses to relay. Refuse it here,
        // like the type 25 arm above.
        const pinKey = keyBytes === undefined ? undefined : parseMessageKey(keyBytes);
        if (pinKey === undefined || !isCompleteMessageKey(pinKey)) {
            fail('unknown-shape', 'pin message carried no complete target key');
        }
        const parsed = {
            key: pinKey,
            type: fNum(inner, 2) === 2 ? 'unpin' : 'pin'
        };
        const senderTimestampMs = fTimestampMs(inner, 3);
        if (senderTimestampMs !== undefined) {
            parsed.senderTimestampMs = senderTimestampMs;
        }
        result.content = { pin: parsed };
        return result;
    }
    const event = present(75);
    if (event !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(event);
        // HB-1022 addendum 6: the required start takes
        // the wire ceiling like the encoder's
        // reqTimestampMs — past it the field degrades
        // to 0, the absent reading.
        const parsed = {
            name: fString(inner, 3) ?? '',
            startTime: fTimestampMs(inner, 7) ?? 0
        };
        if (parsed.name.length === 0) {
            fail('unknown-shape', 'event message carried no event name');
        }
        const description = fString(inner, 4);
        if (description !== undefined) {
            parsed.description = description;
        }
        const endTime = fTimestampMs(inner, 8);
        // HB-974 addendum 9: an end before its start is not
        // an event window — on the parse side it is omitted,
        // never committed as a fact the encoder would refuse
        // to relay.
        if (endTime !== undefined && endTime >= parsed.startTime) {
            parsed.endTime = endTime;
        }
        const joinLink = fString(inner, 6);
        if (joinLink !== undefined) {
            parsed.joinLink = joinLink;
        }
        if (fBool(inner, 9) === true) {
            parsed.extraGuestsAllowed = true;
        }
        if (fBool(inner, 2) === true) {
            parsed.canceled = true;
        }
        const locationBytes = fBytes(inner, 5);
        if (locationBytes !== undefined) {
            const locationFields = (0, proto_js_1.readProtoFields)(locationBytes);
            const location = {
                latitude: fDouble(locationFields, 1) ?? 0,
                longitude: fDouble(locationFields, 2) ?? 0
            };
            const locationName = fString(locationFields, 3);
            if (locationName !== undefined) {
                location.name = locationName;
            }
            // HB-974 addendum 9: coordinates outside the
            // location domain name no place — the location
            // is omitted on the parse side, like a ghost
            // mention, instead of relaying a fact the
            // encoder refuses.
            if (Number.isFinite(location.latitude) &&
                Number.isFinite(location.longitude) &&
                location.latitude >= -90 &&
                location.latitude <= 90 &&
                location.longitude >= -180 &&
                location.longitude <= 180) {
                parsed.location = location;
            }
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 1), depth));
        result.content = { event: parsed };
        return result;
    }
    // Secret-encrypted add-on (field 82): the sub-message layout is
    // recorded at SecretEncryptedMessageInput. Only the fields the
    // wire actually carries are filled — a missing payload or IV is
    // the decryption surface's structured rejection downstream, not
    // a parse-time fabrication.
    const secretEncrypted = present(82);
    if (secretEncrypted !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(secretEncrypted);
        const keyBytes = fBytes(inner, 1);
        const parsed = {
            targetMessageKey: keyBytes !== undefined ? parseMessageKey(keyBytes) : { chat: '', id: '' }
        };
        if (!isCompleteMessageKey(parsed.targetMessageKey)) {
            fail('unknown-shape', 'secret-encrypted message carried no complete target key');
        }
        const encPayload = fBytes(inner, 2);
        if (encPayload !== undefined && encPayload.length > 0) {
            parsed.encPayload = encPayload;
        }
        const encIv = fBytes(inner, 3);
        if (encIv !== undefined && encIv.length > 0) {
            parsed.encIv = encIv;
        }
        const secretEncType = fNum(inner, 4);
        if (secretEncType !== undefined) {
            parsed.secretEncType = secretEncType;
        }
        const remoteKeyId = fString(inner, 5);
        if (remoteKeyId !== undefined) {
            parsed.remoteKeyId = remoteKeyId;
        }
        result.content = { secretEncryptedMessage: parsed };
        return result;
    }
    const album = present(83);
    if (album !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(album);
        const parsed = {};
        const imageCount = fNum(inner, 2);
        if (imageCount !== undefined) {
            parsed.expectedImageCount = imageCount;
        }
        const videoCount = fNum(inner, 3);
        if (videoCount !== undefined) {
            parsed.expectedVideoCount = videoCount;
        }
        // HB-609 addendum 138 (fix1429): an album header
        // with neither expected count is a ghost shape —
        // it used to commit as an empty album record the
        // encoder refuses to relay ('invalid-album').
        // Refuse it here, like the type 25 arm above.
        if (imageCount === undefined && videoCount === undefined) {
            fail('unknown-shape', 'album message carried no expected counts');
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 17), depth));
        result.content = { album: parsed };
        return result;
    }
    const stickerPack = present(86);
    if (stickerPack !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(stickerPack);
        const stickerEntries = fAllBytes(inner, 4);
        // HB-953 addendum 9: the parse mirrors the
        // encoder's dedupe in the encoder's order —
        // emojis dedupe first-wins before their caps
        // (a repeated emoji is one emoji, not cap
        // spent 65 times), then stickers dedupe by
        // the encoder's key before the sticker cap.
        // Counting raw entries refused packs the
        // encoder builds and committed duplicates
        // the relay silently rewrote.
        let parsedEmojiTotal = 0;
        const parsedStickers = [];
        const seenStickers = new Set();
        for (const stickerBytes of stickerEntries) {
            const stickerFields = (0, proto_js_1.readProtoFields)(stickerBytes);
            const entry = {};
            const fileName = fString(stickerFields, 1);
            if (fileName !== undefined) {
                // HB-1018 addendum 110: the parse side of
                // the plain-name domain — a traversal or
                // control-bearing wire name normalises
                // like a document's, so the surfaced pack
                // is storable and relayable.
                entry.fileName = parseMediaFileName(fileName);
            }
            if (fBool(stickerFields, 2) === true) {
                entry.isAnimated = true;
            }
            const seenEmojis = new Set();
            const emojis = [];
            for (const emojiBytes of fAllBytes(stickerFields, 3)) {
                const emoji = new TextDecoder().decode(emojiBytes);
                if (seenEmojis.has(emoji)) {
                    continue;
                }
                seenEmojis.add(emoji);
                emojis.push(emoji);
            }
            checkCollectionCap(emojis.length, MAX_STICKER_EMOJIS, 'invalid-sticker-pack', 'stickerPack.stickers[].emojis');
            parsedEmojiTotal += emojis.length;
            checkCollectionCap(parsedEmojiTotal, MAX_STICKER_EMOJIS_TOTAL, 'invalid-sticker-pack', 'stickerPack emojis total');
            if (emojis.length > 0) {
                entry.emojis = emojis;
            }
            // The encoder's sticker key: the file name
            // when one is stated, else the hash of the
            // sticker's encoded bytes — rebuilt here
            // from the parsed entry exactly as the
            // relay re-encodes it.
            let stickerKey;
            if (entry.fileName !== undefined) {
                stickerKey = `name:${entry.fileName}`;
            }
            else {
                const stickerWriter = new proto_js_1.ProtoWriter();
                if (entry.isAnimated === true) {
                    stickerWriter.boolField(2, true);
                }
                for (const emoji of emojis) {
                    stickerWriter.stringField(3, emoji);
                }
                stickerKey = `bytes:${sha256BytesHex(stickerWriter.finish())}`;
            }
            if (seenStickers.has(stickerKey)) {
                continue;
            }
            seenStickers.add(stickerKey);
            checkCollectionCap(parsedStickers.length + 1, MAX_STICKER_PACK_STICKERS, 'invalid-sticker-pack', 'stickerPack.stickers');
            parsedStickers.push(entry);
        }
        const parsed = {
            stickerPackId: fString(inner, 1) ?? '',
            name: fString(inner, 2) ?? '',
            publisher: fString(inner, 3) ?? '',
            stickers: parsedStickers
        };
        if (parsed.stickerPackId.length === 0 || parsed.name.length === 0 || parsed.publisher.length === 0 || parsedStickers.length === 0) {
            fail('unknown-shape', 'sticker pack message carried no complete sticker pack');
        }
        // HB-974 addendum 64 / HB-982 addendum 152 /
        // HB-1018 addendum 110: the parse normalises the
        // pack's blob facts to the encoder's domains — an
        // out-of-domain fileLength, a wrong-length hash,
        // or display text outside the media-text domain
        // reads as absent, so the pack itself still relays
        // instead of refusing whole at re-encode.
        const fileLength = fNum(inner, 5);
        if (fileLength !== undefined && fileLength >= 1 && fileLength <= MAX_MEDIA_FILE_LENGTH) {
            parsed.fileLength = fileLength;
        }
        const fileSha256 = fBytes(inner, 6);
        if (fileSha256 !== undefined && trueByteLength(fileSha256) === 32) {
            parsed.fileSha256 = fileSha256;
        }
        const caption = fString(inner, 10);
        if (caption !== undefined && mediaTextInDomain(caption)) {
            parsed.caption = caption;
        }
        const packDescription = fString(inner, 12);
        if (packDescription !== undefined && mediaTextInDomain(packDescription)) {
            parsed.packDescription = packDescription;
        }
        // HB-1088 allocation: the recorded upload facets
        // (fields 7-9, 13-22) normalise like the blob
        // facts above — a wrong-length hash or key reads
        // as absent so the pack still relays.
        const fileEncSha256 = fBytes(inner, 7);
        if (fileEncSha256 !== undefined && trueByteLength(fileEncSha256) === 32) {
            parsed.fileEncSha256 = fileEncSha256;
        }
        const mediaKey = fBytes(inner, 8);
        if (mediaKey !== undefined && trueByteLength(mediaKey) === 32) {
            parsed.mediaKey = mediaKey;
        }
        const directPath = fString(inner, 9);
        if (directPath !== undefined) {
            parsed.directPath = directPath;
        }
        const mediaKeyTimestamp = fNum(inner, 13);
        if (mediaKeyTimestamp !== undefined) {
            parsed.mediaKeyTimestamp = mediaKeyTimestamp;
        }
        const trayIconFileName = fString(inner, 14);
        if (trayIconFileName !== undefined) {
            parsed.trayIconFileName = parseMediaFileName(trayIconFileName);
        }
        const thumbnailDirectPath = fString(inner, 15);
        if (thumbnailDirectPath !== undefined) {
            parsed.thumbnailDirectPath = thumbnailDirectPath;
        }
        const thumbnailSha256 = fBytes(inner, 16);
        if (thumbnailSha256 !== undefined && trueByteLength(thumbnailSha256) === 32) {
            parsed.thumbnailSha256 = thumbnailSha256;
        }
        const thumbnailEncSha256 = fBytes(inner, 17);
        if (thumbnailEncSha256 !== undefined && trueByteLength(thumbnailEncSha256) === 32) {
            parsed.thumbnailEncSha256 = thumbnailEncSha256;
        }
        const thumbnailHeight = fNum(inner, 18);
        if (thumbnailHeight !== undefined) {
            parsed.thumbnailHeight = thumbnailHeight;
        }
        const thumbnailWidth = fNum(inner, 19);
        if (thumbnailWidth !== undefined) {
            parsed.thumbnailWidth = thumbnailWidth;
        }
        const imageDataHash = fString(inner, 20);
        if (imageDataHash !== undefined) {
            parsed.imageDataHash = imageDataHash;
        }
        const stickerPackSize = fNum(inner, 21);
        if (stickerPackSize !== undefined) {
            parsed.stickerPackSize = stickerPackSize;
        }
        const stickerPackOrigin = fNum(inner, 22);
        if (stickerPackOrigin !== undefined) {
            parsed.stickerPackOrigin = stickerPackOrigin;
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 11), depth));
        result.content = { stickerPack: parsed };
        return result;
    }
    const pollResult = present(88);
    if (pollResult !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(pollResult);
        const voteEntries = fAllBytes(inner, 2);
        // HB-953 addendum 10: the parse mirrors the
        // encoder's vote dedupe — the first row for
        // an option name wins and a duplicate spends
        // no cap, instead of the raw count refusing
        // a result the encoder builds or the relay
        // silently dropping the later count.
        const seenVoteOptions = new Set();
        const votes = [];
        for (const voteBytes of voteEntries) {
            const vote = (0, proto_js_1.readProtoFields)(voteBytes);
            const optionName = fString(vote, 1) ?? '';
            if (optionName.length === 0) {
                continue;
            }
            if (seenVoteOptions.has(optionName)) {
                continue;
            }
            seenVoteOptions.add(optionName);
            if (votes.length + 1 > MAX_POLL_RESULT_VOTES) {
                fail('invalid-poll-result', `a parsed pollResult carries at most ${MAX_POLL_RESULT_VOTES} votes, got ${votes.length + 1}`, {
                    count: votes.length + 1
                });
            }
            votes.push({ optionName, count: fNum(vote, 2) ?? 0 });
        }
        const parsed = {
            name: fString(inner, 1) ?? '',
            votes
        };
        if (parsed.name.length === 0) {
            fail('unknown-shape', 'poll result message carried no poll name');
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 3), depth));
        result.content = { pollResult: parsed };
        return result;
    }
    const rich = present(97);
    if (rich !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(rich);
        const subs = fAllBytes(inner, 2);
        if (subs.length > MAX_RICH_SUBMESSAGES) {
            fail('invalid-rich', `a parsed aiRichResponse carries at most ${MAX_RICH_SUBMESSAGES} text sub-messages, got ${subs.length}`, {
                count: subs.length
            });
        }
        // HB-609 addendum 78: an empty submessage text is a
        // ghost the encoder's reqString refuses, and a rich
        // response with no sound text at all committed as
        // { text: '' } no relay could send. Ghost texts
        // drop; no sound text means no rich content.
        // HB-1066 extends soundness: a sub-message with a
        // metadata payload is content even without text,
        // and the unified-response payload (field 3)
        // surfaces beside the derived text fields.
        // A TEXT-typed sub-message with no text and no
        // metadata carries nothing this shape can surface:
        // the derived text would be '' with no sub-message
        // list beside it, a record the encoder refuses
        // (HB-609 addendum 78 ghost parity). Non-text types
        // stay sound by their type/metadata surface.
        const parsedSubs = subs
            .map((sub) => parseRichSubmessage(sub))
            .filter((sub) => isSoundRichSubmessage(sub) &&
            !(sub.messageType === 2 &&
                sub.messageText === undefined &&
                !RICH_METADATA_FIELDS.some(([key]) => sub[key] !== undefined)));
        const unifiedBytes = fBytes(inner, 3);
        const unifiedResponse = unifiedBytes !== undefined ? parseUnifiedResponse(unifiedBytes) : undefined;
        const texts = parsedSubs
            .map((sub) => sub.messageText ?? '')
            .filter((text) => text.length > 0);
        if (parsedSubs.length > 0 || unifiedResponse !== undefined) {
            const parsed = { text: texts[0] ?? '' };
            if (texts.length > 1) {
                parsed.additionalTexts = texts.slice(1);
            }
            // The sub-message list surfaces only when it
            // carries more than the derived texts — a
            // metadata payload or a non-text type — so a
            // plain text response keeps its legacy shape
            // across generate↔relay.
            const carriesMore = parsedSubs.some((sub) => (sub.messageType !== undefined && sub.messageType !== 2) || RICH_METADATA_FIELDS.some(([key]) => sub[key] !== undefined));
            if (carriesMore) {
                parsed.submessages = parsedSubs;
            }
            if (unifiedResponse !== undefined) {
                parsed.unifiedResponse = unifiedResponse;
            }
            applyCtx(parsed, parseContextInfo(fBytes(inner, 4), depth));
            result.content = { aiRichResponse: parsed };
            return result;
        }
    }
    const botForwarded = present(104);
    if (botForwarded !== undefined) {
        const innerMessage = fBytes((0, proto_js_1.readProtoFields)(botForwarded), 1);
        const richBytes = innerMessage !== undefined ? fBytes((0, proto_js_1.readProtoFields)(innerMessage), 97) : undefined;
        if (richBytes === undefined && innerMessage !== undefined) {
            // HB-1088 allocation: a bot-forwarded envelope
            // around an ordinary message (not the rich tag
            // card above) parses as the botForwarded kind —
            // the wrapper used to fall through to the
            // unknown-shape refusal.
            const innerParsed = parseCore((0, proto_js_1.readProtoFields)(innerMessage), depth + 1);
            result.content = { botForwarded: { message: innerParsed.content } };
            return result;
        }
        if (richBytes !== undefined) {
            // Rich tag card (HB-604): the bot-forwarded envelope around
            // a rich response. The tag fields themselves live in the
            // OUTER message context info and are merged in by
            // parseMessageProto; here the inner shape is recovered.
            const rich = (0, proto_js_1.readProtoFields)(richBytes);
            const subEntries = fAllBytes(rich, 2);
            checkCollectionCap(subEntries.length, MAX_RICH_SUBMESSAGES, 'invalid-rich', 'richTagCard.submessages');
            const subs = subEntries.map((subBytes) => parseRichSubmessage(subBytes));
            // HB-609 addendum 78: a submessage carrying
            // neither a type nor a text is a ghost the
            // encoder refuses, and the single-text
            // convenience form needs a non-empty text —
            // an empty one keeps the submessages form,
            // which the encoder accepts. HB-1066: a
            // metadata payload is sound content too.
            const soundSubs = subs.filter(isSoundRichSubmessage);
            if (soundSubs.length === 0) {
                return fail('unknown-shape', 'message proto carries no content shape known to this layer');
            }
            const parsed = {};
            const only = soundSubs.length === 1 ? soundSubs[0] : undefined;
            const onlyHasMetadata = only !== undefined && RICH_METADATA_FIELDS.some(([key]) => only[key] !== undefined);
            if (only !== undefined && !onlyHasMetadata && only.messageType === 2 && only.messageText !== undefined && only.messageText.length > 0) {
                parsed.text = only.messageText;
            }
            else {
                parsed.submessages = soundSubs;
            }
            const unifiedBytes = fBytes(rich, 3);
            if (unifiedBytes !== undefined) {
                const unifiedResponse = parseUnifiedResponse(unifiedBytes);
                if (unifiedResponse !== undefined) {
                    parsed.unifiedResponse = unifiedResponse;
                }
            }
            const contextBytes = fBytes(rich, 4);
            if (contextBytes !== undefined) {
                const botInfoBytes = fBytes((0, proto_js_1.readProtoFields)(contextBytes), 56);
                const botJid = botInfoBytes !== undefined ? fString((0, proto_js_1.readProtoFields)(botInfoBytes), 2) : undefined;
                if (botJid !== undefined) {
                    parsed.botJid = botJid;
                }
            }
            result.content = { richTagCard: parsed };
            return result;
        }
    }
    // HB-1088 allocation: Message fields 128-131 and the
    // modern invite/status kinds (78, 98, 109, 110, 113)
    // parse into their content kinds — the field mapping
    // is the recorded donor proto's.
    const splitPaymentUpdate = present(128);
    if (splitPaymentUpdate !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(splitPaymentUpdate);
        const parsed = { splitId: fString(inner, 1) ?? '' };
        if (parsed.splitId.length === 0) {
            fail('unknown-shape', 'split payment update carried no split id');
        }
        const participantJid = fString(inner, 2);
        if (participantJid !== undefined && isDigitAuthorAddress(participantJid)) {
            parsed.participantJid = participantJid;
        }
        result.content = { splitPaymentUpdate: parsed };
        return result;
    }
    const music = present(129);
    if (music !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(music);
        const parsed = {};
        const embeddedBytes = fBytes(inner, 1);
        if (embeddedBytes !== undefined) {
            const embedded = (0, proto_js_1.readProtoFields)(embeddedBytes);
            const embeddedParsed = {};
            const embeddedStrings = [
                [1, 'musicContentMediaId'],
                [2, 'songId'],
                [3, 'author'],
                [4, 'title'],
                [5, 'artworkDirectPath'],
                [8, 'artistAttribution']
            ];
            for (const [field, key] of embeddedStrings) {
                const value = fString(embedded, field);
                if (value !== undefined) {
                    embeddedParsed[key] = value;
                }
            }
            const artworkSha256 = fBytes(embedded, 6);
            if (artworkSha256 !== undefined) {
                embeddedParsed.artworkSha256 = artworkSha256;
            }
            const artworkEncSha256 = fBytes(embedded, 7);
            if (artworkEncSha256 !== undefined) {
                embeddedParsed.artworkEncSha256 = artworkEncSha256;
            }
            const countryBlocklist = fBytes(embedded, 9);
            if (countryBlocklist !== undefined) {
                embeddedParsed.countryBlocklist = countryBlocklist;
            }
            const isExplicit = fBool(embedded, 10);
            if (isExplicit !== undefined) {
                embeddedParsed.isExplicit = isExplicit;
            }
            const artworkMediaKey = fBytes(embedded, 11);
            if (artworkMediaKey !== undefined) {
                embeddedParsed.artworkMediaKey = artworkMediaKey;
            }
            const songStart = fNum(embedded, 12);
            if (songStart !== undefined) {
                embeddedParsed.musicSongStartTimeInMs = songStart;
            }
            const derivedStart = fNum(embedded, 13);
            if (derivedStart !== undefined) {
                embeddedParsed.derivedContentStartTimeInMs = derivedStart;
            }
            parsed.embeddedMusic = embeddedParsed;
        }
        const songUri = fString(inner, 2);
        if (songUri !== undefined) {
            parsed.songUri = songUri;
        }
        const artworkUri = fString(inner, 3);
        if (artworkUri !== undefined) {
            parsed.artworkUri = artworkUri;
        }
        const style = fNum(inner, 4);
        if (style !== undefined) {
            parsed.style = style;
        }
        const lyricsBytes = fBytes(inner, 6);
        if (lyricsBytes !== undefined) {
            const lineEntries = fAllBytes((0, proto_js_1.readProtoFields)(lyricsBytes), 1);
            checkCollectionCap(lineEntries.length, MAX_MUSIC_LYRIC_LINES, 'invalid-music', 'music.lyrics.lines');
            const lines = lineEntries.map((lineBytes) => {
                const lineFields = (0, proto_js_1.readProtoFields)(lineBytes);
                const line = {};
                const startTime = fNum(lineFields, 1);
                if (startTime !== undefined) {
                    line.startTimeInMs = startTime;
                }
                const endTime = fNum(lineFields, 2);
                if (endTime !== undefined) {
                    line.endTimeInMs = endTime;
                }
                const text = fString(lineFields, 3);
                if (text !== undefined) {
                    line.text = text;
                }
                const offsetEntries = fAllBytes(lineFields, 4);
                checkCollectionCap(offsetEntries.length, MAX_MUSIC_WORD_OFFSETS, 'invalid-music', 'music.lyrics.lines[].wordOffsets');
                if (offsetEntries.length > 0) {
                    line.wordOffsets = offsetEntries.map((offsetBytes) => {
                        const offsetFields = (0, proto_js_1.readProtoFields)(offsetBytes);
                        const offset = {};
                        const startIndex = fNum(offsetFields, 1);
                        if (startIndex !== undefined) {
                            offset.startIndex = startIndex;
                        }
                        const endIndex = fNum(offsetFields, 2);
                        if (endIndex !== undefined) {
                            offset.endIndex = endIndex;
                        }
                        const startOffsetMs = fNum(offsetFields, 3);
                        if (startOffsetMs !== undefined) {
                            offset.startOffsetMs = startOffsetMs;
                        }
                        const endOffsetMs = fNum(offsetFields, 4);
                        if (endOffsetMs !== undefined) {
                            offset.endOffsetMs = endOffsetMs;
                        }
                        return offset;
                    });
                }
                return line;
            });
            parsed.lyrics = { lines };
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 5), depth));
        result.content = { music: parsed };
        return result;
    }
    const statusLinkPreview = present(130);
    if (statusLinkPreview !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(statusLinkPreview);
        // HB-1022 addendum 5: style is a recorded enum
        // (0..3) the encoder requires — a wire value
        // outside it reads as the absent default 0
        // instead of committing a preview no relay can
        // rebuild.
        const style = fNum(inner, 1);
        result.content = { statusLinkPreview: { style: style !== undefined && style <= 3 ? style : 0 } };
        return result;
    }
    const botPlatformRegistrationSuccess = present(131);
    if (botPlatformRegistrationSuccess !== undefined) {
        const innerMessage = fBytes((0, proto_js_1.readProtoFields)(botPlatformRegistrationSuccess), 1);
        if (innerMessage !== undefined) {
            const innerParsed = parseCore((0, proto_js_1.readProtoFields)(innerMessage), depth + 1);
            result.content = { botPlatformRegistrationSuccess: { message: innerParsed.content } };
            return result;
        }
    }
    const newsletterAdminInvite = present(78);
    if (newsletterAdminInvite !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(newsletterAdminInvite);
        const parsed = { newsletterJid: fString(inner, 1) ?? '' };
        if (!/^\d{5,20}@newsletter$/.test(parsed.newsletterJid)) {
            fail('unknown-shape', 'newsletter admin invite carried no newsletter address');
        }
        const newsletterName = fString(inner, 2);
        if (newsletterName !== undefined) {
            parsed.newsletterName = newsletterName;
        }
        const jpegThumbnail = fBytes(inner, 3);
        // HB-982 addendum 171: an over-cap or 0-byte wire
        // thumbnail reads as absent, the parse-media
        // discipline — keeping it made the invite
        // unrelayable at the encode cap.
        if (jpegThumbnail !== undefined && trueByteLength(jpegThumbnail) > 0 && trueByteLength(jpegThumbnail) <= MAX_JPEG_THUMBNAIL_BYTES) {
            parsed.jpegThumbnail = jpegThumbnail;
        }
        const caption = fString(inner, 4);
        if (caption !== undefined) {
            parsed.caption = caption;
        }
        const inviteExpiration = fEpochSeconds(inner, 5);
        if (inviteExpiration !== undefined) {
            parsed.inviteExpiration = inviteExpiration;
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 6), depth));
        result.content = { newsletterAdminInvite: parsed };
        return result;
    }
    const statusNotification = present(98);
    if (statusNotification !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(statusNotification);
        const parsed = {};
        const responseKeyBytes = fBytes(inner, 1);
        if (responseKeyBytes !== undefined) {
            const responseKey = parseMessageKey(responseKeyBytes);
            if (isCompleteMessageKey(responseKey)) {
                parsed.responseMessageKey = responseKey;
            }
        }
        const originalKeyBytes = fBytes(inner, 2);
        if (originalKeyBytes !== undefined) {
            const originalKey = parseMessageKey(originalKeyBytes);
            if (isCompleteMessageKey(originalKey)) {
                parsed.originalMessageKey = originalKey;
            }
        }
        // HB-1022 addendum 5: type is a recorded enum
        // (0..4) — a wire value outside it reads as
        // absent instead of committing a notification
        // the relay refuses.
        const type = fNum(inner, 3);
        if (type !== undefined && type <= 4) {
            parsed.type = type;
        }
        result.content = { statusNotification: parsed };
        return result;
    }
    const statusQuoted = present(109);
    if (statusQuoted !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(statusQuoted);
        const parsed = {};
        // HB-1022 addendum 5: the only recorded type
        // value is 1 — any other wire value (0
        // included) reads as absent instead of
        // committing a quote the relay refuses.
        const type = fNum(inner, 1);
        if (type === 1) {
            parsed.type = type;
        }
        const text = fString(inner, 2);
        if (text !== undefined) {
            parsed.text = text;
        }
        const thumbnail = fBytes(inner, 3);
        if (thumbnail !== undefined && trueByteLength(thumbnail) > 0 && trueByteLength(thumbnail) <= MAX_JPEG_THUMBNAIL_BYTES) {
            parsed.thumbnail = thumbnail;
        }
        const originalStatusIdBytes = fBytes(inner, 4);
        if (originalStatusIdBytes !== undefined) {
            const originalStatusId = parseMessageKey(originalStatusIdBytes);
            if (isCompleteMessageKey(originalStatusId)) {
                parsed.originalStatusId = originalStatusId;
            }
        }
        result.content = { statusQuoted: parsed };
        return result;
    }
    const statusStickerInteraction = present(110);
    if (statusStickerInteraction !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(statusStickerInteraction);
        const parsed = {};
        const keyBytes = fBytes(inner, 1);
        if (keyBytes !== undefined) {
            const interactionKey = parseMessageKey(keyBytes);
            if (isCompleteMessageKey(interactionKey)) {
                parsed.key = interactionKey;
            }
        }
        const stickerKey = fString(inner, 2);
        if (stickerKey !== undefined) {
            parsed.stickerKey = stickerKey;
        }
        // HB-1022 addendum 5: type is a recorded enum
        // (0..1) — a wire value outside it reads as
        // absent instead of committing an interaction
        // the relay refuses.
        const type = fNum(inner, 3);
        if (type !== undefined && type <= 1) {
            parsed.type = type;
        }
        result.content = { statusStickerInteraction: parsed };
        return result;
    }
    const newsletterFollowerInvite = present(113);
    if (newsletterFollowerInvite !== undefined) {
        const inner = (0, proto_js_1.readProtoFields)(newsletterFollowerInvite);
        const parsed = { newsletterJid: fString(inner, 1) ?? '' };
        if (!/^\d{5,20}@newsletter$/.test(parsed.newsletterJid)) {
            fail('unknown-shape', 'newsletter follower invite carried no newsletter address');
        }
        const newsletterName = fString(inner, 2);
        if (newsletterName !== undefined) {
            parsed.newsletterName = newsletterName;
        }
        const jpegThumbnail = fBytes(inner, 3);
        if (jpegThumbnail !== undefined && trueByteLength(jpegThumbnail) > 0 && trueByteLength(jpegThumbnail) <= MAX_JPEG_THUMBNAIL_BYTES) {
            parsed.jpegThumbnail = jpegThumbnail;
        }
        const caption = fString(inner, 4);
        if (caption !== undefined) {
            parsed.caption = caption;
        }
        applyCtx(parsed, parseContextInfo(fBytes(inner, 5), depth));
        result.content = { newsletterFollowerInvite: parsed };
        return result;
    }
    const limitSharingWrap = present(99);
    if (limitSharingWrap !== undefined) {
        const innerFields = (0, proto_js_1.readProtoFields)(limitSharingWrap);
        const innerMessage = fBytes(innerFields, 1);
        if (innerMessage !== undefined) {
            return parseCore((0, proto_js_1.readProtoFields)(innerMessage), depth + 1);
        }
    }
    return fail('unknown-shape', 'message proto carries no content shape known to this layer');
};
/**
 * Content kinds that stamp a messageSecret for their own reasons, so
 * a stamp on them proves nothing about the secure-meta label. This
 * mirrors `kindStampsMessageSecret` in content.ts with no label in
 * play (the biz-required kinds plus the rich tag card); content.ts
 * imports this module, so the predicate cannot be imported back
 * without a cycle — content.ts stays the source of truth and this
 * set must be kept in step with it.
 */
const SECRET_STAMPING_KINDS = new Set(['interactive', 'a2ui', 'buttons', 'list', 'richTagCard']);
const parseMessageProto = (bytes, depth = 0) => {
    checkDepth(depth);
    // HB-1004 addendum 159: <= 0, not === 0 — an unmeasurable
    // (Proxy-wrapped) view reports -1 and must take the same
    // structured refusal as an empty one.
    // HB-1004 addendum 241: the probe itself is guarded — a
    // revoked value threw raw out of `instanceof` before
    // the length gate could refuse it.
    // fix2429: plaintext bytes carrying the definitive
    // failure fields are a decrypt read marked failed and
    // take the empty-message verdict malformed bytes take.
    if (!isBytesValue(bytes) || trueByteLength(bytes) <= 0 || hasDefinitiveFailureFields(bytes)) {
        fail('empty-message', 'message proto bytes must be a non-empty Uint8Array');
    }
    // HB-1004 addendum 145: judge the bytes by their true
    // length — a length-shadowed view claiming 0 hid real
    // proto bytes from the field reader. Snapshot through
    // the intrinsic subarray so every downstream read sees
    // the same true bytes.
    const snapshot = new Uint8Array(bytes);
    // fix1361 (HB-982 addendum 173): the total proto cap
    // binds at parse like it binds at build — a 3 MB proto
    // parsed whole past the 2 MiB build ceiling and
    // committed a record no relay could rebuild.
    if (snapshot.byteLength > exports.MAX_MESSAGE_PROTO_BYTES) {
        fail('message-too-large', `the parsed message exceeds the ${exports.MAX_MESSAGE_PROTO_BYTES}-byte message cap`, {
            length: snapshot.byteLength
        });
    }
    const fields = (0, proto_js_1.readProtoFields)(snapshot);
    // Own-device copy envelope (HB-1057): field 31 wraps the
    // message one of our devices sent, naming the destination
    // chat — unwrap it like the wrappers below and surface the
    // destination so the receive path files the copy as our
    // own sent message in that chat.
    const deviceSentWrapped = fBytes(fields, DEVICE_SENT_FIELD);
    if (deviceSentWrapped !== undefined) {
        const innerFields = (0, proto_js_1.readProtoFields)(deviceSentWrapped);
        const inner = fBytes(innerFields, 2);
        if (inner === undefined) {
            fail('invalid-device-sent', 'device-sent wrapper carries no inner message');
        }
        const parsed = (0, exports.parseMessageProto)(inner, depth + 1);
        const destination = fString(innerFields, 1);
        if (destination !== undefined && isDigitChatAddress(destination)) {
            parsed.deviceSentTo = destination;
        }
        return parsed;
    }
    // Ephemeral wrapper (HB-697): a disappearing-message chat wraps
    // every message in field 40, whose field 1 carries the wrapped
    // message (the FutureProofMessage shape). Unwrap it exactly like
    // the view-once wrappers below — without this branch every
    // disappearing-chat message fell into 'unknown-shape' and the
    // receive pipeline counted a content gap as a decrypt failure.
    const ephemeralWrapped = fBytes(fields, EPHEMERAL_FIELD);
    if (ephemeralWrapped !== undefined) {
        const inner = fBytes((0, proto_js_1.readProtoFields)(ephemeralWrapped), 1);
        if (inner === undefined) {
            fail('invalid-ephemeral', 'ephemeral wrapper carries no inner message');
        }
        const parsed = (0, exports.parseMessageProto)(inner, depth + 1);
        parsed.ephemeral = true;
        return parsed;
    }
    for (const version of ['v1', 'v2', 'v2ext']) {
        const wrapped = fBytes(fields, VIEW_ONCE_FIELD[version]);
        if (wrapped !== undefined) {
            const inner = fBytes((0, proto_js_1.readProtoFields)(wrapped), 1);
            if (inner === undefined) {
                fail('invalid-view-once', 'view-once wrapper carries no inner message');
            }
            const parsed = (0, exports.parseMessageProto)(inner, depth + 1);
            parsed.viewOnce = version;
            return parsed;
        }
    }
    // Group status wrapper (HB-795 addenda 87/89): field 103
    // carries the inner post message at its field 1. Unwrap
    // it like the wrappers above and surface the mark; the
    // message context info (field 35) sits OUTSIDE the
    // wrapper, so the outer fields' context is applied to
    // the unwrapped parse below. The content value itself
    // takes the mark too, so a relay rebuilds the wrapper
    // from the content alone (invariant D).
    const groupStatusWrapped = fBytes(fields, exports.GROUP_STATUS_WRAPPER_FIELD);
    if (groupStatusWrapped !== undefined) {
        const inner = fBytes((0, proto_js_1.readProtoFields)(groupStatusWrapped), 1);
        if (inner === undefined) {
            fail('invalid-group-status', 'group status wrapper carries no inner message');
        }
        const parsed = (0, exports.parseMessageProto)(inner, depth + 1);
        parsed.groupStatus = true;
        try {
            const kind = (0, exports.contentKindOf)(parsed.content);
            const record = parsed.content;
            const slot = record[kind];
            if (slot !== null && typeof slot === 'object') {
                ;
                slot['groupStatus'] = true;
            }
            else if (typeof slot === 'string') {
                record['groupStatus'] = true;
            }
        }
        catch {
            // The mark stands on the parse result; a content
            // value that cannot take it still relays through
            // the parsed mark the relay path threads.
        }
        applyMessageContextInfo(parsed, fields);
        return parsed;
    }
    const parsed = parseCore(fields, depth);
    applyMessageContextInfo(parsed, fields);
    return parsed;
};
exports.parseMessageProto = parseMessageProto;
/**
 * Apply the outer message context info (Message field 35:
 * the messageSecret stamp, the association, the bot
 * metadata label) to a parsed message. Shared by the plain
 * parse and the group-status unwrap, whose wrapper keeps
 * this context outside itself (HB-795 addendum 89).
 */
const applyMessageContextInfo = (parsed, fields) => {
    const contextInfoBytes = fBytes(fields, 35);
    if (contextInfoBytes !== undefined) {
        const contextInfo = (0, proto_js_1.readProtoFields)(contextInfoBytes);
        const secret = fBytes(contextInfo, 3);
        if (secret !== undefined) {
            // Length is validated at the parse boundary (HB-655 /
            // SCAN-M3): the build side refuses any secret that is not
            // exactly 32 bytes, so a malformed stamp must not be
            // committed to the store from the receive side either.
            if (secret.byteLength !== 32) {
                fail('invalid-message-secret', `a parsed messageSecret must be exactly 32 bytes, got ${secret.byteLength}`, {
                    length: secret.byteLength
                });
            }
            parsed.messageSecret = secret;
            // Secure-meta label inference (see the ParsedMessage field
            // comment): a stamp on a kind that does not stamp for its
            // own reasons can only have been forced by the label (or
            // by a caller stamping a plain kind by hand — the recorded
            // ambiguity). Biz-required kinds and the rich tag card
            // stamp anyway, so they are never inferred as labelled.
            let parsedKind;
            try {
                parsedKind = (0, exports.contentKindOf)(parsed.content);
            }
            catch {
                parsedKind = undefined;
            }
            if (parsedKind !== undefined && !SECRET_STAMPING_KINDS.has(parsedKind)) {
                parsed.secureMetaServiceLabel = true;
            }
        }
        const associationBytes = fBytes(contextInfo, 10);
        if (associationBytes !== undefined) {
            const association = parseMessageAssociationBytes(associationBytes);
            if (association !== undefined) {
                parsed.association = association;
            }
        }
        const botMetadataBytes = fBytes(contextInfo, 7);
        if (botMetadataBytes !== undefined) {
            parsed.aiLabel = true;
            const cardContent = parsed.content.richTagCard;
            if (cardContent !== undefined) {
                // Merge the outer tag into the recovered card so a relay
                // rebuilds the identical envelope (HB-604).
                Object.assign(cardContent, parseBotMetadata(botMetadataBytes));
            }
        }
    }
};
//# sourceMappingURL=message-proto.js.map