// Shared outbound content building (spec/send-receive-pipeline.md Bagian 8
// and Bagian 9). Generate and relay pass through the ONE builder in this
// file: there is no relay path that copies a protobuf verbatim, so the
// <biz> requirement and the messageSecret stamp can never diverge between
// a freshly built message and a relayed one (the HB-502 class).
import { randomBytes } from 'node:crypto';
import { resolveOutboundAddress } from '../identity/identity.js';
import { KernelError } from '../kernel/errors.js';
import { buildMessageProto, contentKindOf, parseMessageProto } from './message-proto.js';
/**
 * Content kinds whose stanza must carry a <biz> companion node and whose
 * proto must carry a stamped messageSecret. Mirrors the catalog relay
 * requirements (spec/content-catalog.md entries 4.3 and 31).
 */
export const BIZ_REQUIRED_KINDS = new Set(['interactive', 'a2ui', 'buttons', 'list']);
const validateSecret = (secret) => {
    if (!(secret instanceof Uint8Array) || secret.length !== 32) {
        throw new KernelError('content/invalid-message-secret', 'a message secret must be a 32-byte Uint8Array', {
            length: secret instanceof Uint8Array ? secret.length : -1
        });
    }
    return secret;
};
/**
 * The one shared builder. Biz-required kinds (and any kind under the
 * secure-meta label) always leave with a 32-byte messageSecret stamped;
 * other kinds are stamped only when the caller supplies a secret.
 */
export const buildOutgoing = (content, options = {}) => {
    const kind = contentKindOf(content);
    const requiresBiz = BIZ_REQUIRED_KINDS.has(kind) || options.secureMetaServiceLabel === true;
    let secret = options.messageSecret;
    if (secret !== undefined) {
        secret = validateSecret(secret);
    }
    else if (requiresBiz) {
        secret = new Uint8Array(randomBytes(32));
    }
    const protoBytes = buildMessageProto(content, {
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
/**
 * Relay path: an existing proto is parsed and rebuilt through the same
 * builder, so a relayed interactive message gains exactly the <biz>
 * requirement and secret stamp a generated one carries. An existing
 * stamp is preserved unless the caller supplies a replacement.
 */
export const relayOutgoing = (existingProtoBytes, options = {}) => {
    const parsed = parseMessageProto(existingProtoBytes);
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
    return buildOutgoing(parsed.content, merged);
};
/**
 * Addressing gate (pipeline spec Bagian 9): resolves the outbound address
 * for a content kind and throws 'content/address-held' when the decision
 * is held — a PN-only kind whose PN form is unknown must not be sent to
 * the LID form hoping it renders, unless the caller explicitly opted in.
 */
export const assertAddressable = (contentKind, address, options = {}) => {
    let alternate = options.alternateAddress;
    if (alternate === undefined && options.identity !== undefined && typeof address === 'string') {
        alternate = options.identity.pnFor(address);
    }
    const decision = resolveOutboundAddress({
        contentKind,
        address,
        ...(alternate !== undefined ? { alternateAddress: alternate } : {}),
        ...(options.allowLidWhenPnUnknown !== undefined ? { allowLidWhenPnUnknown: options.allowLidWhenPnUnknown } : {})
    });
    if (decision.held === true) {
        throw new KernelError('content/address-held', `content kind "${contentKind}" must be addressed to the phone-number form, which is unknown for ${address}; resolve the peer identity or pass allowLidWhenPnUnknown`, { contentKind, address, rule: decision.rule });
    }
    return decision;
};
//# sourceMappingURL=content.js.map