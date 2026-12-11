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
exports.makeNewsletterStatusSender = exports.parseNewsletterStatusAck = exports.ChannelStatusService = exports.ChannelStatusReceiver = exports.buildChannelStatusAckNode = exports.parseChannelStatusNode = exports.buildChannelStatusPublishNode = exports.buildNewsletterStatusRevokeNode = exports.buildNewsletterStatusReactionNode = exports.buildNewsletterStatusNode = void 0;
const identity_js_1 = require("../identity/identity.js");
const errors_js_1 = require("../kernel/errors.js");
const iq_js_1 = require("./iq.js");
const message_proto_js_1 = require("./message-proto.js");
const messages_js_1 = require("./messages.js");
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
    // HB-1018 addendum 16: every caller here names an identifier
    // or a code (jid, serverId, reaction, id, type), so
    // whitespace anywhere — blank included — names nothing.
    if (typeof value !== 'string' || value.length === 0 || /\s/.test(value)) {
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
    // HB-1018 addendum 16: a whitespace-bearing id/server_id is
    // absent, the ack-parser rule — a blank server_id must not
    // shadow a valid id, and blank alone is still refused.
    const nonBlankId = (value) => typeof value === 'string' && value.length > 0 && !/\s/.test(value) ? value : undefined;
    const id = nonBlankId(attrs['server_id']) ?? nonBlankId(attrs['id']);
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
        ...(nonBlankId(attrs['type']) !== undefined ? { type: nonBlankId(attrs['type']) } : {}),
        ...(Number.isFinite(tAttr) && tAttr > 0 ? { messageTimestamp: Math.trunc(tAttr) * 1000 } : {}),
        content: parsed
    };
};
exports.parseChannelStatusNode = parseChannelStatusNode;
/**
 * Build the ACK answering one <status> stanza that is not a channel
 * status, following the tree's recorded ack shape (the notification
 * ack pattern with the stanza's own class): <ack class="status" id
 * to>, echoing the stanza's type/participant/recipient when present.
 * A stanza without a sender or an id cannot be acked and yields
 * undefined.
 */
const buildChannelStatusAckNode = (node) => {
    if (!node || typeof node !== 'object' || node.tag !== 'status') {
        return undefined;
    }
    const stanza = node;
    const from = (0, iq_js_1.attrOf)(stanza, 'from');
    const id = (0, iq_js_1.attrOf)(stanza, 'id');
    if (!from || !id) {
        return undefined;
    }
    const attrs = { class: 'status', id, to: from };
    const type = (0, iq_js_1.attrOf)(stanza, 'type');
    if (type) {
        attrs['type'] = type;
    }
    const participant = (0, iq_js_1.attrOf)(stanza, 'participant');
    if (participant) {
        attrs['participant'] = participant;
    }
    const recipient = (0, iq_js_1.attrOf)(stanza, 'recipient');
    if (recipient) {
        attrs['recipient'] = recipient;
    }
    return { tag: 'ack', attrs };
};
exports.buildChannelStatusAckNode = buildChannelStatusAckNode;
/**
 * Receive-side wiring for channel statuses (D-1704-C): subscribes to
 * top-level <status> stanzas on the session port, decodes channel
 * statuses through parseChannelStatusNode and emits them as
 * 'newsletter.channel-status', and acks every <status> stanza that is
 * not a decodable channel status. Owns exactly one port subscription;
 * dispose() releases it. Peer data never breaks the receive loop: a
 * malformed stanza degrades to the ack path, and a failed ack send is
 * a missed redelivery guard, never a crash.
 */
class ChannelStatusReceiver {
    port;
    bus;
    name = 'newsletter-status';
    unsubscribe;
    constructor(port, bus) {
        this.port = port;
        this.bus = bus;
        // HB-821: refuse a missing port at construction with a
        // structured error instead of letting start() throw a raw
        // TypeError (mirrors the guarded makeNewsletterStatusSender
        // in this same module).
        if (!port || typeof port !== 'object' || typeof port.onNode !== 'function') {
            fail('invalid-port', 'ChannelStatusReceiver requires a session port with onNode');
        }
    }
    start() {
        if (this.unsubscribe) {
            return;
        }
        this.unsubscribe = this.port.onNode('status', (node) => {
            try {
                this.handleStatusNode(node);
            }
            catch {
                // Peer data must never break the receive loop.
            }
        });
    }
    dispose() {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
    }
    handleStatusNode(node) {
        let received;
        try {
            received = (0, exports.parseChannelStatusNode)(node);
        }
        catch {
            received = undefined;
        }
        if (received !== undefined) {
            this.bus?.emit('newsletter.channel-status', { status: received });
            return;
        }
        const ack = (0, exports.buildChannelStatusAckNode)(node);
        if (ack !== undefined) {
            try {
                this.port.sendNode(ack);
            }
            catch {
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
    constructor(port, fetchMetadata, bus) {
        this.port = port;
        this.fetchMetadata = fetchMetadata;
        this.bus = bus;
        // HB-821 pattern (mirrors ChannelStatusReceiver in this same
        // module): refuse an unusable port or metadata fetch at
        // construction with a structured error instead of failing
        // later with a raw TypeError on first use.
        if (!port || typeof port !== 'object' || typeof port.sendNode !== 'function') {
            fail('invalid-port', 'ChannelStatusService requires a session port with sendNode');
        }
        if (typeof fetchMetadata !== 'function') {
            fail('invalid-input', 'ChannelStatusService requires a fetchMetadata function');
        }
    }
    // Send-only surface: no port subscription is owned, so there is
    // nothing to release — start/dispose are no-ops, mirroring the
    // tree's other send-only services (ChatsService).
    start() { }
    dispose() { }
    /** Post one status to a channel the caller owns or administers. */
    async postStatus(input) {
        const record = reqRecord(input, 'channel status post input');
        const jid = reqNewsletterJid(record['jid']);
        if (record['content'] === undefined) {
            fail('invalid-input', 'a channel status needs content');
        }
        const content = record['content'];
        const kind = (0, message_proto_js_1.contentKindOf)(content);
        let type;
        if (record['type'] !== undefined) {
            type = reqString(record['type'], 'channel status type');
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
        const metadata = await this.fetchMetadata(jid);
        // HB-1004 add. 25: read viewerRole exactly once — the typeof
        // check and the assignment used to read it separately, so a
        // getter returning 'GUEST' at the check and 'OWNER' at the
        // assignment walked straight through the fail-closed admin
        // gate below.
        const viewerRole = metadata && typeof metadata === 'object' ? metadata.viewerRole : undefined;
        const role = typeof viewerRole === 'string' ? viewerRole : undefined;
        if (role !== 'OWNER' && role !== 'ADMIN') {
            fail('not-admin', 'only the channel owner or an admin may post a channel status', { role: role ?? null });
        }
        const id = (0, messages_js_1.generateMessageId)();
        const node = (0, exports.buildChannelStatusPublishNode)({ jid, id, content, type });
        this.port.sendNode(node);
        return { id, jid, type };
    }
    /** Post a plain-text status to a channel the caller owns or administers. */
    async postTextStatus(jid, text) {
        // HB-1018 addendum 16: whitespace-only text posted as a
        // false success; it is empty, like '' already was.
        if (typeof text !== 'string' || text.trim().length === 0) {
            fail('invalid-input', 'a text channel status needs a non-empty text', { what: 'text' });
        }
        return this.postStatus({ jid, content: { text } });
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
    // HB-1018 addendum 9: a whitespace-bearing ack id/server_id
    // names no message — the length-only read surfaced ' ' as the
    // ack identity. It counts as absent, like the empty string,
    // so an ack carrying nothing else is still refused below.
    const nonBlankAttr = (value) => typeof value === 'string' && value.length > 0 && !/\s/.test(value) ? value : undefined;
    const id = nonBlankAttr(attrs['id']);
    const serverId = nonBlankAttr(attrs['server_id']);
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
/**
 * HB-973 addendum 3: the factory sends below encode content
 * without passing through send(), so they run the same keyless
 * non-plaintext media gate before building or sending anything.
 * A missing content value stays the builder's own verdict.
 */
const assertStatusContentSendable = (input) => {
    if (isRecord(input) && input['content'] !== undefined) {
        (0, messages_js_1.assertSendableMedia)(input['content']);
    }
};
const makeNewsletterStatusSender = (port) => {
    if (!port || typeof port !== 'object' || typeof port.sendNode !== 'function' || typeof port.query !== 'function') {
        fail('invalid-port', 'makeNewsletterStatusSender requires a session port with sendNode and query');
    }
    return {
        sendStatus(input) {
            assertStatusContentSendable(input);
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
            assertStatusContentSendable(input);
            const node = (0, exports.buildChannelStatusPublishNode)(input);
            port.sendNode(node);
            return node;
        }
    };
};
exports.makeNewsletterStatusSender = makeNewsletterStatusSender;
//# sourceMappingURL=newsletter-status.js.map