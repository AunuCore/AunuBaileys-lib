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
exports.makeNewsletterStatusSender = exports.parseNewsletterStatusAck = exports.parseChannelStatusNode = exports.buildChannelStatusPublishNode = exports.buildNewsletterStatusRevokeNode = exports.buildNewsletterStatusReactionNode = exports.buildNewsletterStatusNode = void 0;
const identity_js_1 = require("../identity/identity.js");
const errors_js_1 = require("../kernel/errors.js");
const iq_js_1 = require("./iq.js");
const message_proto_js_1 = require("./message-proto.js");
// ---- guards -----------------------------------------------------------------
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`newsletter-status/${code}`, message, context);
};
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const reqRecord = (value, what) => {
    if (!isRecord(value)) {
        fail('invalid-input', `${what} must be an object`, { what });
    }
    return value;
};
const reqString = (value, what) => {
    if (typeof value !== 'string' || value.length === 0) {
        fail('invalid-input', `${what} must be a non-empty string`, { what });
    }
    return value;
};
const reqNewsletterJid = (value) => {
    const jid = reqString(value, 'newsletter jid');
    if ((0, identity_js_1.classifyAddress)(jid) !== 'newsletter') {
        fail('invalid-jid', `a newsletter status target must be a newsletter address, got "${jid}"`, { jid });
    }
    return jid;
};
/**
 * Build the local status node: a <message> addressed to the
 * newsletter jid with one <status> child carrying the tree-encoded
 * content proto bytes. LOCAL layout (see the header): no unrecorded
 * stanza attribute is claimed as a server fact.
 */
const buildNewsletterStatusNode = (input) => {
    const record = reqRecord(input, 'newsletter status input');
    const jid = reqNewsletterJid(record['jid']);
    if (record['content'] === undefined) {
        fail('invalid-input', 'a newsletter status needs content');
    }
    const protoBytes = (0, message_proto_js_1.buildMessageProto)(record['content']);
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
const buildNewsletterStatusReactionNode = (input) => {
    const record = reqRecord(input, 'newsletter status reaction input');
    const jid = reqNewsletterJid(record['jid']);
    const serverId = reqString(record['serverId'], 'newsletter status serverId');
    const reaction = record['reaction'] !== undefined ? reqString(record['reaction'], 'newsletter status reaction') : undefined;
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
    const jid = reqNewsletterJid(record['jid']);
    const serverId = reqString(record['serverId'], 'newsletter status serverId');
    return {
        tag: 'message',
        attrs: { to: jid, server_id: serverId },
        content: [{ tag: 'revoke', attrs: {} }]
    };
};
exports.buildNewsletterStatusRevokeNode = buildNewsletterStatusRevokeNode;
/** Build the recorded channel-status publish stanza (D-1704-C addendum 1). */
const buildChannelStatusPublishNode = (input) => {
    const record = reqRecord(input, 'channel status publish input');
    const jid = reqNewsletterJid(record['jid']);
    const id = reqString(record['id'], 'channel status id');
    if (record['content'] === undefined) {
        fail('invalid-input', 'a channel status needs content');
    }
    const type = record['type'] !== undefined ? reqString(record['type'], 'channel status type') : 'text';
    const protoBytes = (0, message_proto_js_1.buildMessageProto)(record['content']);
    return {
        tag: 'status',
        attrs: { to: jid, id, type },
        content: [{ tag: 'plaintext', attrs: {}, content: protoBytes }]
    };
};
exports.buildChannelStatusPublishNode = buildChannelStatusPublishNode;
/**
 * Decode an incoming channel-status stanza (D-1704-C addendum 1):
 * a top-level <status> node whose <plaintext> child carries the
 * message proto bytes. Anything else is a structured refusal.
 */
const parseChannelStatusNode = (node) => {
    if (!isRecord(node) || node.tag !== 'status') {
        fail('invalid-status-node', 'a channel status must arrive as a top-level <status> stanza');
    }
    const statusNode = node;
    const attrs = isRecord(statusNode.attrs) ? statusNode.attrs : {};
    const channelJid = typeof attrs['from'] === 'string' ? attrs['from'] : undefined;
    if (channelJid === undefined || (0, identity_js_1.classifyAddress)(channelJid) !== 'newsletter') {
        return fail('invalid-status-node', 'a channel status stanza must be addressed from a newsletter channel', {});
    }
    const id = typeof attrs['server_id'] === 'string' && attrs['server_id'].length > 0
        ? attrs['server_id']
        : typeof attrs['id'] === 'string' && attrs['id'].length > 0
            ? attrs['id']
            : undefined;
    if (id === undefined) {
        return fail('invalid-status-node', 'a channel status stanza carries neither an id nor a server_id');
    }
    const children = Array.isArray(statusNode.content) ? statusNode.content : [];
    const plain = children.find((child) => child !== null && typeof child === 'object' && child.tag === 'plaintext' && child.content instanceof Uint8Array);
    if (plain === undefined) {
        return fail('invalid-status-node', 'a channel status stanza carries no <plaintext> message payload');
    }
    const parsed = (0, message_proto_js_1.parseMessageProto)(plain.content).content;
    const tAttr = typeof attrs['t'] === 'string' ? Number(attrs['t']) : Number.NaN;
    return {
        id,
        channelJid,
        ...(typeof attrs['type'] === 'string' ? { type: attrs['type'] } : {}),
        ...(Number.isFinite(tAttr) && tAttr > 0 ? { messageTimestamp: Math.trunc(tAttr) * 1000 } : {}),
        content: parsed
    };
};
exports.parseChannelStatusNode = parseChannelStatusNode;
/**
 * Parse a status ack node: the id / server_id attributes are read
 * back, and an error carried by the node (an <error> child or an
 * error type, per the shared stanza-error guard) becomes a structured
 * 'newsletter-status/ack-error' carrying the stanza's own code and
 * text. A node with neither identity nor error is not an ack.
 */
const parseNewsletterStatusAck = (node) => {
    if (!isRecord(node) || typeof node.tag !== 'string') {
        fail('invalid-ack', 'a newsletter status ack must be a stanza node');
    }
    const ackNode = node;
    const info = (0, iq_js_1.stanzaErrorOf)(ackNode);
    if (info !== undefined) {
        fail('ack-error', `the newsletter status was rejected${info.text ? `: ${info.text}` : ''}`, {
            ...(info.code !== undefined ? { stanzaCode: info.code } : {}),
            ...(info.text !== undefined ? { stanzaText: info.text } : {})
        });
    }
    const attrs = isRecord(ackNode.attrs) ? ackNode.attrs : {};
    const id = typeof attrs['id'] === 'string' && attrs['id'].length > 0 ? attrs['id'] : undefined;
    const serverId = typeof attrs['server_id'] === 'string' && attrs['server_id'].length > 0 ? attrs['server_id'] : undefined;
    if (id === undefined && serverId === undefined) {
        fail('invalid-ack', 'a newsletter status ack carries neither an id nor a server_id');
    }
    return {
        ...(id !== undefined ? { id } : {}),
        ...(serverId !== undefined ? { serverId } : {})
    };
};
exports.parseNewsletterStatusAck = parseNewsletterStatusAck;
/**
 * Create a newsletter status sender bound to one session port. The
 * sender holds no state of its own beyond the port; create one per
 * session. Status and revoke sends are fire-and-forget handoffs on
 * sendNode (their wire ack shape is unrecorded); the reaction send
 * follows the recorded pattern end to end — port.query, the shared
 * reply validation, then the ack parser.
 */
const makeNewsletterStatusSender = (port) => {
    if (!port || typeof port !== 'object' || typeof port.sendNode !== 'function' || typeof port.query !== 'function') {
        fail('invalid-port', 'makeNewsletterStatusSender requires a session port with sendNode and query');
    }
    return {
        sendStatus(input) {
            const node = (0, exports.buildNewsletterStatusNode)(input);
            port.sendNode(node);
            return node;
        },
        async reactToStatus(input) {
            const node = (0, exports.buildNewsletterStatusReactionNode)(input);
            const result = await port.query(node);
            (0, iq_js_1.assertIqOk)(result, 'newsletter-status:reaction');
            return (0, exports.parseNewsletterStatusAck)(result);
        },
        revokeStatus(input) {
            const node = (0, exports.buildNewsletterStatusRevokeNode)(input);
            port.sendNode(node);
            return node;
        },
        publishChannelStatus(input) {
            const node = (0, exports.buildChannelStatusPublishNode)(input);
            port.sendNode(node);
            return node;
        }
    };
};
exports.makeNewsletterStatusSender = makeNewsletterStatusSender;
//# sourceMappingURL=newsletter-status.js.map