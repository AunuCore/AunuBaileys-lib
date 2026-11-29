"use strict";
// Shared outbound content building (spec/send-receive-pipeline.md Bagian 8
// and Bagian 9). Generate and relay pass through the ONE builder in this
// file: there is no relay path that copies a protobuf verbatim, so the
// <biz> requirement and the messageSecret stamp can never diverge between
// a freshly built message and a relayed one (the HB-502 class).
Object.defineProperty(exports, "__esModule", { value: true });
exports.assertAddressable = exports.mediaSpoilerOf = exports.withMediaSpoiler = exports.relayOutgoing = exports.buildOutgoing = exports.BIZ_REQUIRED_KINDS = void 0;
const node_crypto_1 = require("node:crypto");
const identity_js_1 = require("../identity/identity.js");
const errors_js_1 = require("../kernel/errors.js");
const message_proto_js_1 = require("./message-proto.js");
/**
 * Content kinds whose stanza must carry a <biz> companion node and whose
 * proto must carry a stamped messageSecret. Mirrors the catalog relay
 * requirements (spec/content-catalog.md entries 4.3 and 31).
 */
exports.BIZ_REQUIRED_KINDS = new Set(['interactive', 'a2ui', 'buttons', 'list']);
const validateSecret = (secret) => {
    if (!(secret instanceof Uint8Array) || secret.length !== 32) {
        throw new errors_js_1.KernelError('content/invalid-message-secret', 'a message secret must be a 32-byte Uint8Array', {
            length: secret instanceof Uint8Array ? secret.length : -1
        });
    }
    return secret;
};
/**
 * The one shared builder. Biz-required kinds (and any kind under the
 * secure-meta label) always leave with a 32-byte messageSecret stamped;
 * other kinds are stamped only when the caller supplies a secret. The
 * rich tag card (HB-604) is the one exception: its recorded envelope
 * carries no <biz> node, so it is not biz-required, but it must never
 * leave without a stamped secret either — the gap the recorded
 * implementations of this card are known for.
 */
const buildOutgoing = (content, options = {}) => {
    const kind = (0, message_proto_js_1.contentKindOf)(content);
    const requiresBiz = exports.BIZ_REQUIRED_KINDS.has(kind) || options.secureMetaServiceLabel === true;
    let secret = options.messageSecret;
    if (secret !== undefined) {
        secret = validateSecret(secret);
    }
    else if (requiresBiz || kind === 'richTagCard') {
        secret = new Uint8Array((0, node_crypto_1.randomBytes)(32));
    }
    const protoBytes = (0, message_proto_js_1.buildMessageProto)(content, {
        ...(secret !== undefined ? { messageSecret: secret } : {}),
        ...(options.viewOnce !== undefined ? { viewOnce: options.viewOnce } : {}),
        ...(options.aiLabel !== undefined ? { aiLabel: options.aiLabel } : {})
    });
    const result = { protoBytes, requiresBiz };
    if (secret !== undefined) {
        result.messageSecret = secret;
    }
    return result;
};
exports.buildOutgoing = buildOutgoing;
/**
 * Relay path: an existing proto is parsed and rebuilt through the same
 * builder, so a relayed interactive message gains exactly the <biz>
 * requirement and secret stamp a generated one carries. An existing
 * stamp is preserved unless the caller supplies a replacement.
 */
const relayOutgoing = (existingProtoBytes, options = {}) => {
    const parsed = (0, message_proto_js_1.parseMessageProto)(existingProtoBytes);
    const merged = {};
    const secret = options.messageSecret ?? parsed.messageSecret;
    if (secret !== undefined) {
        merged.messageSecret = secret;
    }
    const viewOnce = options.viewOnce ?? parsed.viewOnce;
    if (viewOnce !== undefined) {
        merged.viewOnce = viewOnce;
    }
    const aiLabel = options.aiLabel ?? parsed.aiLabel;
    if (aiLabel !== undefined) {
        merged.aiLabel = aiLabel;
    }
    if (options.secureMetaServiceLabel !== undefined) {
        merged.secureMetaServiceLabel = options.secureMetaServiceLabel;
    }
    return (0, exports.buildOutgoing)(parsed.content, merged);
};
exports.relayOutgoing = relayOutgoing;
/** Content kinds that carry a media message (the recorded D-1506-A spoiler scope: image/video/audio/document/sticker, ptv rides the video kind). */
const MEDIA_CONTENT_KINDS = new Set(['image', 'video', 'audio', 'document', 'sticker']);
/**
 * Mark a media content value as spoiler (D-1506-A): returns a NEW
 * content object whose media input carries `spoiler: true` — the
 * object-level form of the recorded `contextInfo.isSpoiler` flag.
 * Non-media kinds are refused structurally: the recorded flag lives
 * on media messages only. The flag's byte encoding is PARTIAL (its
 * context field number is recorded nowhere), so a marked value that
 * reaches the byte builder is refused there by name rather than
 * silently unmarked (see spec/content-catalog.md D-1506-A).
 */
const withMediaSpoiler = (content) => {
    const kind = (0, message_proto_js_1.contentKindOf)(content);
    if (!MEDIA_CONTENT_KINDS.has(kind)) {
        throw new errors_js_1.KernelError('content/not-media', `the spoiler flag applies to media content only, not "${kind}"`, { kind });
    }
    const inner = content[kind];
    return { [kind]: { ...inner, spoiler: true } };
};
exports.withMediaSpoiler = withMediaSpoiler;
/** True when a media content value carries the spoiler mark (D-1506-A). */
const mediaSpoilerOf = (content) => {
    const kind = (0, message_proto_js_1.contentKindOf)(content);
    if (!MEDIA_CONTENT_KINDS.has(kind)) {
        return false;
    }
    const inner = content[kind];
    return inner['spoiler'] === true;
};
exports.mediaSpoilerOf = mediaSpoilerOf;
/**
 * Addressing gate (pipeline spec Bagian 9): resolves the outbound address
 * for a content kind and throws 'content/address-held' when the decision
 * is held — a PN-only kind whose PN form is unknown must not be sent to
 * the LID form hoping it renders, unless the caller explicitly opted in.
 */
const assertAddressable = (contentKind, address, options = {}) => {
    let alternate = options.alternateAddress;
    if (alternate === undefined && options.identity !== undefined && typeof address === 'string') {
        alternate = options.identity.pnFor(address);
    }
    const decision = (0, identity_js_1.resolveOutboundAddress)({
        contentKind,
        address,
        ...(alternate !== undefined ? { alternateAddress: alternate } : {}),
        ...(options.allowLidWhenPnUnknown !== undefined ? { allowLidWhenPnUnknown: options.allowLidWhenPnUnknown } : {})
    });
    if (decision.held === true) {
        throw new errors_js_1.KernelError('content/address-held', `content kind "${contentKind}" must be addressed to the phone-number form, which is unknown for ${address}; resolve the peer identity or pass allowLidWhenPnUnknown`, { contentKind, address, rule: decision.rule });
    }
    return decision;
};
exports.assertAddressable = assertAddressable;
//# sourceMappingURL=content.js.map