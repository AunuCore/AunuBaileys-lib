"use strict";
// Shared outbound content building (spec/send-receive-pipeline.md Bagian 8
// and Bagian 9). Generate and relay pass through the ONE builder in this
// file: there is no relay path that copies a protobuf verbatim, so the
// <biz> requirement and the messageSecret stamp can never diverge between
// a freshly built message and a relayed one (the HB-502 class).
Object.defineProperty(exports, "__esModule", { value: true });
exports.MentionReconciler = exports.reconcileMentions = exports.assertAddressable = exports.groupStatusOf = exports.withGroupStatus = exports.mediaSpoilerOf = exports.withMediaSpoiler = exports.relayOutgoing = exports.buildOutgoing = exports.buildStatusMentionedUsersNode = exports.buildGroupStatusMetaNode = exports.buildStatusMentionMetaNode = exports.buildMemberLabelMetaNode = exports.contentStampsMessageSecret = exports.effectiveContentKindOf = exports.kindStampsMessageSecret = exports.snapshotPlainValue = exports.BIZ_REQUIRED_KINDS = void 0;
const node_crypto_1 = require("node:crypto");
const identity_js_1 = require("../identity/identity.js");
const errors_js_1 = require("../kernel/errors.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const tokens_js_1 = require("../kernel/codec/tokens.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const message_proto_js_1 = require("./message-proto.js");
const native_flow_js_1 = require("./native-flow.js");
/**
 * Content kinds whose stanza must carry a <biz> companion node and whose
 * proto must carry a stamped messageSecret. Mirrors the catalog relay
 * requirements (spec/content-catalog.md entries 4.3 and 31).
 */
// HB-988 addendum 3: the set the builder consults is private —
// a Set cannot be frozen against add/delete, so the exported
// name is a defensive copy. Deleting 'buttons' from the export
// used to switch off the <biz>/messageSecret obligation.
const BIZ_REQUIRED_KINDS_INTERNAL = new Set(['interactive', 'a2ui', 'buttons', 'list']);
exports.BIZ_REQUIRED_KINDS = new Set(BIZ_REQUIRED_KINDS_INTERNAL);
// HB-1004 addendum 225: Array.isArray itself throws on a revoked
// proxy; the shape probe is guarded so a revoked host value takes
// the site's structured refusal instead of a raw TypeError.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 226: instanceof runs getPrototypeOf on the
// caught value, which throws afresh on a revoked proxy inside
// the catch that exists to produce the structured verdict.
const isKernelErrorValue = (error) => {
    try {
        return error instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
/**
 * Deep snapshot of plain caller data (HB-1004 addenda 4/11/13/28):
 * every field and element is read exactly once and byte fields are
 * copied, so a getter-backed or later-mutated caller object cannot
 * make the validated value differ from the value that is encoded,
 * committed or dead-lettered. Cycle-safe; nesting past the encoder's
 * own cap is refused structurally instead of recursing without bound.
 */
// HB-982 addendum 14: depth alone did not bound the snapshot —
// a flat extra array of 100,000 entries was copied (and every
// getter read) in full before any shape validation ran. The
// snapshot now carries a total node budget and a total
// string/byte budget, checked between element reads so the
// refusal happens at the bound, not after the materialisation.
const MAX_SNAPSHOT_NODES = 16_384;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
// HB-1004 addendum 71: an own 'length' property shadows the
// typed-array accessor, so a 20 MiB array could claim length 1
// and ride under the snapshot byte budget while the copy carried
// the real size (and a 1-byte secret could claim the exact 32 the
// guards below require). The prototype getter reports the view's
// real length; copies taken from it carry no shadow.
const typedArrayLengthGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length')?.get;
// HB-1004 addenda 234/236: the shape probes themselves throw
// on a revoked proxy — a value that cannot answer its own
// shape is simply not that shape, so the snapshot's structured
// verdict speaks instead of the raw TypeError.
const isBytes = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
const isKernelError = (value) => {
    try {
        return value instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
const trueByteLength = (value) => {
    // HB-1004 addendum 144: the intrinsic getter throws on a
    // Proxy-wrapped view; report -1 so the secret/snapshot
    // gates refuse it structurally.
    try {
        return typedArrayLengthGetter === undefined ? value.length : typedArrayLengthGetter.call(value);
    }
    catch {
        return -1;
    }
};
const chargeSnapshot = (budget, nodes, bytes) => {
    // HB-676 addendum 111 (item 33 budget site): a
    // non-finite or negative charge poisons the budget —
    // NaN made every later bound comparison false and a
    // negative charge minted credit against the bound.
    if (!Number.isFinite(nodes) || nodes < 0 || !Number.isFinite(bytes) || bytes < 0) {
        throw new errors_js_1.KernelError('content/invalid-shape', 'content carries an unreadable snapshot size', {});
    }
    budget.nodes += nodes;
    budget.bytes += bytes;
    if (budget.nodes > MAX_SNAPSHOT_NODES || budget.bytes > MAX_SNAPSHOT_BYTES) {
        // The context names WHICH bound tripped: the send path maps
        // a byte-bound refusal back to the builder's own oversize
        // code (HB-960 addendum 1), while a node-bound refusal is
        // this snapshot contract's own verdict everywhere.
        throw new errors_js_1.KernelError('content/invalid-shape', 'content exceeds the snapshot size bound', {
            snapshotBound: budget.bytes > MAX_SNAPSHOT_BYTES ? 'bytes' : 'nodes'
        });
    }
};
const snapshotPlainValue = (value, seen = new Map(), depth = 0, budget = { nodes: 0, bytes: 0 }) => {
    chargeSnapshot(budget, 1, typeof value === 'string' ? value.length : 0);
    // fix2488 (HB-1004 addendum 405): a snapshot node —
    // record, array or bytes, at any depth — carrying
    // definitive failure fields is material its reader
    // marked failed; copying it stored the refusal as
    // lawful content. It takes the snapshot's own
    // invalid-shape verdict. Callable values keep the
    // pass-through below: they are not plain data nodes.
    if (value !== null && typeof value === 'object' && hasDefinitiveFailureFields(value)) {
        throw new errors_js_1.KernelError('content/invalid-shape', 'content carries definitive failure fields', {});
    }
    if (isBytes(value)) {
        const byteLength = trueByteLength(value);
        if (byteLength < 0) {
            throw new errors_js_1.KernelError('content/invalid-shape', 'content carries an unmeasurable byte field', {});
        }
        chargeSnapshot(budget, 0, byteLength);
        try {
            return new Uint8Array(value);
        }
        catch {
            throw new errors_js_1.KernelError('content/invalid-shape', 'content byte field could not be copied', {});
        }
    }
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (depth > 64) {
        throw new errors_js_1.KernelError('content/invalid-shape', 'content nesting exceeds the snapshot bound', {});
    }
    const existing = seen.get(value);
    if (existing !== undefined) {
        return existing;
    }
    if (isArrayValue(value)) {
        const copy = [];
        seen.set(value, copy);
        // HB-676 addendum 111 (item 33 budget site): the
        // array length is pinned and judged before the
        // walk — the iterator reads a non-number length
        // as zero, so a lying list snapshot as empty
        // instead of taking this refusal.
        let pinnedLength;
        try {
            pinnedLength = value.length;
        }
        catch {
            throw new errors_js_1.KernelError('content/invalid-shape', 'content could not be read (an accessor threw)', {});
        }
        if (!Number.isSafeInteger(pinnedLength) || pinnedLength < 0) {
            throw new errors_js_1.KernelError('content/invalid-shape', 'content carries an unreadable array length', {});
        }
        // HB-1004 addendum 148: a throwing element/iterator
        // getter takes the snapshot's structured refusal.
        try {
            for (const entry of value) {
                copy.push((0, exports.snapshotPlainValue)(entry, seen, depth + 1, budget));
            }
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('content/invalid-shape', 'content could not be read (an accessor threw)', {});
        }
        if (copy.length !== pinnedLength) {
            throw new errors_js_1.KernelError('content/invalid-shape', 'content array changed length while it was read', {});
        }
        return copy;
    }
    const copy = {};
    seen.set(value, copy);
    // Keys first, then one value read per key with the budget
    // checked between reads: Object.entries would read every
    // getter before the first charge could refuse.
    // HB-982 addendum 77: Object.keys itself materialises every
    // key and reads every property descriptor before the first
    // charge can refuse — a 300,000-key proxy paid 300,000
    // descriptor reads up front. Reflect.ownKeys lists the keys
    // without descriptor reads, so the key count is judged
    // against the remaining node budget (and refused) before
    // any descriptor or value is touched; enumerability is then
    // judged per key inside the charged walk, exactly the
    // Object.keys set.
    let rawKeys;
    try {
        rawKeys = Reflect.ownKeys(value);
    }
    catch {
        throw new errors_js_1.KernelError('content/invalid-shape', 'content could not be read (an accessor threw)', {});
    }
    const stringKeys = rawKeys.filter((key) => typeof key === 'string');
    if (budget.nodes + stringKeys.length > MAX_SNAPSHOT_NODES) {
        throw new errors_js_1.KernelError('content/invalid-shape', 'content exceeds the snapshot size bound', {
            snapshotBound: 'nodes'
        });
    }
    for (const key of stringKeys) {
        chargeSnapshot(budget, 0, key.length);
        let descriptor;
        try {
            descriptor = Object.getOwnPropertyDescriptor(value, key);
        }
        catch {
            throw new errors_js_1.KernelError('content/invalid-shape', 'content could not be read (an accessor threw)', {});
        }
        if (descriptor === undefined || descriptor.enumerable !== true) {
            continue;
        }
        let fieldValue;
        try {
            fieldValue = value[key];
        }
        catch {
            throw new errors_js_1.KernelError('content/invalid-shape', 'content could not be read (an accessor threw)', {});
        }
        // HB-507 addendum 3: defineProperty, not assignment —
        // an own '__proto__' key assigned with copy[key] =
        // set the copy's prototype instead of landing as an
        // own property, silently dropping the key.
        Object.defineProperty(copy, key, {
            value: (0, exports.snapshotPlainValue)(fieldValue, seen, depth + 1, budget),
            enumerable: true,
            writable: true,
            configurable: true
        });
    }
    return copy;
};
exports.snapshotPlainValue = snapshotPlainValue;
/**
 * The ONE predicate for "building this kind stamps a messageSecret"
 * (HB-634 addendum 1): a biz-required kind, any kind under the
 * secure-meta label, or the rich tag card. Send-side secret pinning
 * must consult exactly this predicate — when the pinning condition
 * in MessagesService.send was a hand-copied subset, the richTagCard
 * kind (added after the pinning fix) diverged and retries re-stamped
 * a fresh secret per attempt under a pinned id.
 */
const kindStampsMessageSecret = (kind, secureMetaServiceLabel) => BIZ_REQUIRED_KINDS_INTERNAL.has(kind) ||
    secureMetaServiceLabel === true ||
    kind === 'richTagCard' ||
    // HB-1082: the status-mention notice always carries a
    // stamped messageSecret (the recorded notice shape),
    // like the rich tag card's envelope stamp.
    kind === 'statusMention';
exports.kindStampsMessageSecret = kindStampsMessageSecret;
/**
 * The kind a content value encodes as on the wire (HB-743
 * addendum 2): a forward wrapper delegates to its inner
 * shape, so obligations judged by kind — the <biz>
 * companion, the secret stamp, PN-only addressing — must
 * unwrap the forward chain (bounded, guarded reads) and
 * judge the inner kind. An unreadable wrapper answers its
 * raw kind and lets the encoder refuse it structurally.
 */
const effectiveContentKindOf = (content) => {
    let current = content;
    for (let depth = 0; depth <= 32; depth += 1) {
        // fix2489 (HB-743 addendum 1): content carrying
        // definitive failure fields — the outer record, a
        // forward wrapper, or the inner content — is a
        // content read marked failed; it answers the
        // unknown kind, never the kind beside the refusal,
        // so no secret stamp or biz obligation is judged
        // from refused material.
        if (hasDefinitiveFailureFields(current)) {
            return 'unknown';
        }
        if (current === null || typeof current !== 'object' || isArrayValue(current)) {
            return (0, message_proto_js_1.contentKindOf)(content);
        }
        const kind = (0, message_proto_js_1.contentKindOf)(current);
        if (kind !== 'forward') {
            return kind;
        }
        let inner;
        try {
            const forward = current['forward'];
            if (hasDefinitiveFailureFields(forward)) {
                return 'unknown';
            }
            inner =
                forward !== null && typeof forward === 'object' && !isArrayValue(forward)
                    ? forward['content']
                    : undefined;
        }
        catch {
            return kind;
        }
        if (inner === undefined) {
            return kind;
        }
        if (hasDefinitiveFailureFields(inner)) {
            return 'unknown';
        }
        current = inner;
    }
    return 'forward';
};
exports.effectiveContentKindOf = effectiveContentKindOf;
/** True when building this content stamps a messageSecret, judged by its effective kind (HB-743 addendum 2) — the content-level form of kindStampsMessageSecret for send-side pinning. */
const contentStampsMessageSecret = (content, secureMetaServiceLabel) => {
    try {
        const kind = (0, exports.effectiveContentKindOf)(content);
        // fix2489 (HB-743 addendum 1): the unknown kind is
        // refused material — it stamps nothing, not even
        // under the secure-meta label.
        return kind !== 'unknown' && (0, exports.kindStampsMessageSecret)(kind, secureMetaServiceLabel);
    }
    catch {
        return false;
    }
};
exports.contentStampsMessageSecret = contentStampsMessageSecret;
/**
 * The member-tag stanza meta (HB-1052 addendum 2):
 * <meta tag_reason="user_update|user_delete"
 * appdata="member_tag"/> — the node whose fan-out the
 * receive side parses as the member_tag notification.
 * An empty label is the deletion form.
 */
const unwrapForwardContent = (content) => {
    try {
        let current = content;
        for (let depth = 0; depth <= 32; depth += 1) {
            if (current === null || typeof current !== 'object' || isArrayValue(current)) {
                return undefined;
            }
            if ((0, message_proto_js_1.contentKindOf)(current) !== 'forward') {
                return current;
            }
            current = current['forward']?.['content'];
        }
        return undefined;
    }
    catch {
        return undefined;
    }
};
const buildMemberLabelMetaNode = (content) => {
    // fix2439 (HB-1052 addendum 4): content carrying
    // definitive failure fields is a content read marked
    // failed — building its member-tag meta fanned out a
    // label the caller declared unread. It takes the same
    // no-meta answer an error-only content earns, at the
    // outer, unwrapped and memberLabel layers alike.
    if (hasDefinitiveFailureFields(content)) {
        return undefined;
    }
    const unwrapped = unwrapForwardContent(content);
    if (unwrapped === undefined || hasDefinitiveFailureFields(unwrapped) || (0, exports.effectiveContentKindOf)(unwrapped) !== 'memberLabel') {
        return undefined;
    }
    let label;
    try {
        const memberLabel = unwrapped['memberLabel'];
        if (hasDefinitiveFailureFields(memberLabel)) {
            return undefined;
        }
        label = memberLabel?.['label'];
    }
    catch {
        return undefined;
    }
    return {
        tag: tokens_js_1.MEMBER_TAG_META_TAG,
        attrs: {
            [tokens_js_1.MEMBER_TAG_REASON_ATTR]: label === '' ? tokens_js_1.MEMBER_TAG_REASON_DELETE : tokens_js_1.MEMBER_TAG_REASON_UPDATE,
            [tokens_js_1.MEMBER_TAG_APPDATA_ATTR]: tokens_js_1.MEMBER_TAG_APPDATA_VALUE
        },
        content: []
    };
};
exports.buildMemberLabelMetaNode = buildMemberLabelMetaNode;
/** The status-mention notice stanza meta (HB-1082): is_status_mention, or is_group_status_mention for a group target. */
const buildStatusMentionMetaNode = (group) => ({
    tag: tokens_js_1.STATUS_MENTION_META_TAG,
    attrs: { [group ? tokens_js_1.GROUP_STATUS_MENTION_ATTR : tokens_js_1.STATUS_MENTION_ATTR]: 'true' },
    content: []
});
exports.buildStatusMentionMetaNode = buildStatusMentionMetaNode;
/** The group-status stanza meta (HB-795 addendum 87): <meta is_group_status="true"/>, carried by wrapped posts and unwrapped add-ons alike. */
const buildGroupStatusMetaNode = () => ({
    tag: 'meta',
    attrs: { is_group_status: 'true' },
    content: []
});
exports.buildGroupStatusMetaNode = buildGroupStatusMetaNode;
/**
 * Merge the group-status mark into a build's meta companion
 * (HB-795 addendum 89): one stanza carries one meta node in
 * this layer, so a member-tag or status-mention meta gains
 * the `is_group_status` attribute instead of a second node
 * shadowing it.
 */
const withGroupStatusMeta = (metaNode) => metaNode === undefined
    ? (0, exports.buildGroupStatusMetaNode)()
    : { ...metaNode, attrs: { ...metaNode.attrs, is_group_status: 'true' } };
/**
 * The mentioned-users meta the status relay carries
 * (HB-1082): <meta><mentioned_users><to jid/>…</…></meta>
 * naming the explicitly mentioned users and groups.
 * Bounded and address-validated like every send gate:
 * a mention names a user or group chat address.
 *
 * HB-858 addendum 28 (fix1682): the send-gate parity is
 * the digit binding, not the address class alone — the
 * class-only check admitted the ghost spellings the send
 * gate refuses (user 0, digit segments past the
 * significant-digit cap, devices past the keyable range,
 * three-segment and device-suffixed groups), and the
 * verbatim dedupe split one account stated hosted and
 * plain into two targets. A mention now binds like a
 * send target (non-zero capped segments, a keyable user
 * device, a group of at most two segments on device 0,
 * the caller-string entry cap), dedupes on the folded
 * canonical identity, and emits the first canonical
 * spelling.
 */
const MAX_STATUS_MENTION_ENTRY_LENGTH = 256;
const canonicalMentionSegment = (segment) => {
    if (!/^\d+$/.test(segment)) {
        return undefined;
    }
    const canonical = segment.replace(/^0+(?=\d)/, '');
    return /^(?:0|[1-9][0-9]{0,31})$/.test(canonical) && canonical !== '0' ? canonical : undefined;
};
const buildStatusMentionedUsersNode = (mentions) => {
    // fix2366 (HB-1082 addendum 10): a mentions array carrying
    // the definitive failure fields is a mentions read marked
    // failed — building the meta from it named targets the
    // caller declared unread. It takes the same
    // invalid-status-mention verdict as a malformed array.
    if (hasDefinitiveFailureFields(mentions)) {
        throw new errors_js_1.KernelError('content/invalid-status-mention', 'a status mentions array carrying definitive failure fields cannot be built', {});
    }
    if (!isArrayValue(mentions) || mentions.length === 0 || mentions.length > 256) {
        throw new errors_js_1.KernelError('content/invalid-status-mention', 'a status mention needs 1..256 mentioned addresses', {});
    }
    const seen = new Set();
    const targets = [];
    for (const mention of mentions) {
        const kind = typeof mention === 'string' ? (0, identity_js_1.classifyAddress)(mention) : 'other';
        const parsed = typeof mention === 'string' ? (0, jid_js_1.parseJid)(mention) : undefined;
        if (typeof mention !== 'string' ||
            mention.length > MAX_STATUS_MENTION_ENTRY_LENGTH ||
            parsed === undefined ||
            (kind !== 'user-pn' && kind !== 'user-lid' && kind !== 'group')) {
            throw new errors_js_1.KernelError('content/invalid-status-mention', 'every status mention must name a user or group address', {});
        }
        const segments = parsed.user.split('-');
        const canonicalSegments = segments.map(canonicalMentionSegment);
        const device = parsed.device ?? 0;
        if (canonicalSegments.some((segment) => segment === undefined) ||
            (kind === 'group' ? segments.length > 2 || device !== 0 : segments.length !== 1 || device > 255)) {
            throw new errors_js_1.KernelError('content/invalid-status-mention', 'every status mention must name a user or group address', {});
        }
        const canonicalUser = canonicalSegments.join('-');
        const dedupeKey = `${canonicalUser}@${(0, identity_js_1.foldedUserServer)(parsed.server)}`;
        if (!seen.has(dedupeKey)) {
            seen.add(dedupeKey);
            const spelling = `${canonicalUser}${device > 0 ? `:${device}` : ''}@${parsed.server}`;
            targets.push({ tag: 'to', attrs: { jid: spelling }, content: [] });
        }
    }
    return { tag: tokens_js_1.STATUS_MENTION_META_TAG, attrs: {}, content: [{ tag: tokens_js_1.STATUS_MENTIONED_USERS_TAG, attrs: {}, content: targets }] };
};
exports.buildStatusMentionedUsersNode = buildStatusMentionedUsersNode;
/**
 * Whether a value carries the definitive failure fields —
 * acknowledged false, or a non-empty error — beside its
 * material (fix2203). Local copy of the messages-service
 * judgement: this builder must not import that service.
 * A throwing accessor is a failure verdict. fix2440
 * (HB-1004 addendum 403): a callable carrier (an identity
 * lookup, a refresh or clock slot) is judged like any
 * other material. fix2488/fix2489 (HB-1004 addendum 405 /
 * HB-743 addendum 1): the judgement takes the canonical
 * form — a non-empty errors field refuses too, and the
 * empty spellings (error 0, an empty error list) stay
 * lawful at every caller in this file.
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
        const isRefusal = (field) => field !== undefined && field !== null && field !== false && field !== 0 && field !== '' && !(Array.isArray(field) && field.length === 0);
        return isRefusal(record.error) || isRefusal(record.errors);
    }
    catch {
        return true;
    }
};
const validateSecret = (secret) => {
    // fix2203 (HB-502 addendum 1): secret bytes carrying the
    // definitive failure fields are a secret read marked
    // failed — stamping them planted refused material in the
    // sent record. They take the same
    // invalid-message-secret verdict as a malformed secret.
    if (hasDefinitiveFailureFields(secret)) {
        throw new errors_js_1.KernelError('content/invalid-message-secret', 'a message secret carrying definitive failure fields cannot be stamped', {
            length: isBytes(secret) ? trueByteLength(secret) : -1
        });
    }
    // HB-1004 addendum 244: the shape probe is the guarded
    // isBytes — a bare instanceof throws afresh on a
    // revoked proxy, replacing this structured refusal
    // with a raw TypeError.
    if (!isBytes(secret) || trueByteLength(secret) !== 32) {
        throw new errors_js_1.KernelError('content/invalid-message-secret', 'a message secret must be a 32-byte Uint8Array', {
            length: isBytes(secret) ? trueByteLength(secret) : -1
        });
    }
    // A copy, so a shadowed length cannot ride into the proto
    // stamp's length prefix while the bytes carry the real size.
    return new Uint8Array(secret);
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
    // The `= {}` default only covers undefined: a null (or otherwise
    // non-object) options value from a JS host would dereference
    // into a raw TypeError below (sweep fix, rich).
    if (!options || typeof options !== 'object' || isArrayValue(options)) {
        throw new errors_js_1.KernelError('content/invalid-options', 'buildOutgoing options must be an object when supplied', {
            received: options === null ? 'null' : isArrayValue(options) ? 'array' : typeof options
        });
    }
    // fix2365 (HB-502 addendum 2): options carrying the
    // definitive failure fields are an options read marked
    // failed — building under them shipped a message whose
    // build options the caller declared unread. They take
    // the same invalid-options verdict as malformed options.
    if (hasDefinitiveFailureFields(options)) {
        throw new errors_js_1.KernelError('content/invalid-options', 'buildOutgoing options carrying definitive failure fields cannot be used', {});
    }
    // Snapshot every option exactly once (HB-1004 addendum 28 /
    // HB-960 addendum 3): a getter-backed options object used to
    // answer the requiresBiz read with true and the secret-stamp
    // read with false, and a non-boolean legacyInteractive was
    // silently read as "keep legacy" here while send() converted.
    let legacyInteractive;
    let mentionReconciler;
    let chatJid;
    let mentionFormat;
    let secureMetaServiceLabel;
    let suppliedSecret;
    let viewOnce;
    let aiLabel;
    let ephemeral;
    let allowedMediaHosts;
    let association;
    let groupStatusOpt;
    try {
        legacyInteractive = options.legacyInteractive;
        mentionReconciler = options.mentionReconciler;
        chatJid = options.chatJid;
        mentionFormat = options.mentionFormat;
        secureMetaServiceLabel = options.secureMetaServiceLabel;
        suppliedSecret = options.messageSecret;
        viewOnce = options.viewOnce;
        aiLabel = options.aiLabel;
        ephemeral = options.ephemeral;
        allowedMediaHosts = options.allowedMediaHosts;
        association = options.association;
        groupStatusOpt = options.groupStatus;
    }
    catch {
        throw new errors_js_1.KernelError('content/invalid-options', 'buildOutgoing options could not be read (an accessor threw)', {});
    }
    for (const [name, value] of [
        ['legacyInteractive', legacyInteractive],
        ['secureMetaServiceLabel', secureMetaServiceLabel],
        ['aiLabel', aiLabel],
        ['ephemeral', ephemeral],
        ['groupStatus', groupStatusOpt]
    ]) {
        if (value !== undefined && typeof value !== 'boolean') {
            throw new errors_js_1.KernelError('content/invalid-options', `buildOutgoing option ${name} must be a boolean when supplied`, {
                option: name,
                optionType: typeof value
            });
        }
    }
    // Send-path shims, in order: a legacy shape is converted first so its
    // mentions ride the converted card, then mentions are reconciled.
    // Builders and relay pass legacyInteractive: true and no reconciler, so
    // a constructed or relayed shape is never rewritten behind the caller.
    let effective = content;
    if (legacyInteractive === false) {
        try {
            effective = (0, native_flow_js_1.convertLegacyInteractive)(content);
        }
        catch (error) {
            // HB-1004 addendum 300: the conversion reads the
            // caller's content before the encoder's pinned
            // boundary — a throwing accessor there escaped
            // buildOutgoing raw. Structured verdicts pass
            // through; anything else is the unreadable-
            // content refusal.
            if (isKernelErrorValue(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('content/invalid-content', 'content could not be read (an accessor threw)', {});
        }
    }
    if (mentionReconciler !== undefined) {
        try {
            const reconciled = mentionReconciler.reconcile(effective, chatJid, mentionFormat ?? 'pn');
            // HB-1004 addendum 308: a host reconciler answering
            // a thenable (an async reconcile) used to become
            // the effective content — contentKindOf refused
            // it structurally instead of the documented
            // fail-open, and the thenable's rejection was
            // orphaned. Adopt the thenable so its rejection
            // is observed, and treat any non-record answer
            // as the reconciler fault fail-open covers: the
            // message leaves as the caller supplied it.
            let reconciledThenable = false;
            try {
                reconciledThenable =
                    reconciled !== null &&
                        (typeof reconciled === 'object' || typeof reconciled === 'function') &&
                        typeof reconciled.then === 'function';
            }
            catch {
                reconciledThenable = false;
            }
            if (reconciledThenable) {
                settleThenable(reconciled);
            }
            else if (typeof reconciled === 'object' && reconciled !== null && !isArrayValue(reconciled)) {
                effective = reconciled;
            }
        }
        catch (error) {
            // HB-960 addendum 4: the structured invalid-format
            // verdict is a caller error, not a reconciler fault —
            // swallowing it shipped mentions in a form the caller
            // never asked for. It propagates; host faults below
            // stay fail-open.
            if (isKernelErrorValue(error) && error.code === 'content/invalid-mention-format') {
                throw error;
            }
            // Fail-open: a reconciler fault must never fail a send — the
            // message leaves with its mentions as the caller supplied them.
        }
    }
    // HB-743 addendum 2: the biz/secret obligations follow
    // the EFFECTIVE kind — a forward wrapper encodes its
    // inner shape on the wire, so a forwarded interactive
    // card owes the same <biz> companion and secret stamp
    // the direct card owes. Judging the raw 'forward' kind
    // shipped it without either.
    const kind = (0, exports.effectiveContentKindOf)(effective);
    if (kind === 'memberLabel') {
        // HB-1052 addendum 3 (fix1586): pin the memberLabel
        // build's content before the encode — the meta
        // companion below used to re-read the caller's
        // label after buildMessageProto read it, so a
        // swapping getter shipped a proto installing one
        // label beside a meta deleting it. The encode, the
        // meta and the reported effectiveContent now all
        // read this one snapshot.
        effective = (0, exports.snapshotPlainValue)(effective);
    }
    const requiresBiz = BIZ_REQUIRED_KINDS_INTERNAL.has(kind) || secureMetaServiceLabel === true;
    let secret = suppliedSecret;
    if (secret !== undefined) {
        secret = validateSecret(secret);
    }
    else if ((0, exports.kindStampsMessageSecret)(kind, secureMetaServiceLabel)) {
        secret = new Uint8Array((0, node_crypto_1.randomBytes)(32));
    }
    const protoBytes = (0, message_proto_js_1.buildMessageProto)(effective, {
        ...(allowedMediaHosts !== undefined ? { allowedMediaHosts } : {}),
        ...(association !== undefined ? { association } : {}),
        ...(secret !== undefined ? { messageSecret: secret } : {}),
        ...(viewOnce !== undefined ? { viewOnce } : {}),
        ...(aiLabel !== undefined ? { aiLabel: aiLabel } : {}),
        ...(ephemeral !== undefined ? { ephemeral: ephemeral } : {}),
        ...(groupStatusOpt !== undefined ? { groupStatus: groupStatusOpt } : {})
    });
    const result = { protoBytes, requiresBiz, effectiveContent: effective };
    if (kind === 'memberLabel') {
        const metaNode = (0, exports.buildMemberLabelMetaNode)(effective);
        if (metaNode !== undefined) {
            result.metaNode = metaNode;
        }
    }
    else if (kind === 'statusMention') {
        const unwrapped = unwrapForwardContent(effective);
        let group = false;
        try {
            group =
                unwrapped !== undefined &&
                    unwrapped['statusMention']?.['group'] === true;
        }
        catch {
            group = false;
        }
        result.metaNode = (0, exports.buildStatusMentionMetaNode)(group);
    }
    // HB-795 addenda 87/89: a group-status build carries the
    // is_group_status stanza meta — merged into the kind's
    // own meta companion when one exists, standalone
    // otherwise. The mark is the option's or the content's,
    // judged through forward layers like the encoder's.
    if (groupStatusOpt === true || (0, exports.groupStatusOf)(effective)) {
        result.metaNode = withGroupStatusMeta(result.metaNode);
    }
    if (secret !== undefined) {
        // HB-1004 add. 55: a copy, not the caller's live array —
        // mutating the supplied secret after the build used to
        // rewrite the secret this result reports as stamped,
        // while the proto bytes carry the original.
        result.messageSecret = new Uint8Array(secret);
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
    // Same options guard as buildOutgoing (sweep fix, rich).
    if (!options || typeof options !== 'object' || isArrayValue(options)) {
        throw new errors_js_1.KernelError('content/invalid-options', 'relayOutgoing options must be an object when supplied', {
            received: options === null ? 'null' : isArrayValue(options) ? 'array' : typeof options
        });
    }
    // fix2365 (HB-502 addendum 2): the relay judgement mirrors
    // the builder's — definitive options refuse
    // invalid-options, and definitive proto bytes refuse the
    // parser's empty-message verdict an error-only value
    // already earns, instead of relaying material the caller
    // declared unread.
    if (hasDefinitiveFailureFields(options)) {
        throw new errors_js_1.KernelError('content/invalid-options', 'relayOutgoing options carrying definitive failure fields cannot be used', {});
    }
    if (hasDefinitiveFailureFields(existingProtoBytes)) {
        throw new errors_js_1.KernelError('content/empty-message', 'message proto bytes carrying definitive failure fields cannot be relayed', {});
    }
    const parsed = (0, message_proto_js_1.parseMessageProto)(existingProtoBytes);
    const merged = {};
    let secret;
    let viewOnceOpt;
    let aiLabelOpt;
    let ephemeralOpt;
    let secureMetaOpt;
    let mentionReconcilerOpt;
    let chatJidOpt;
    let mentionFormatOpt;
    let allowedMediaHostsOpt;
    let associationOpt;
    let groupStatusRelayOpt;
    try {
        secret = options.messageSecret ?? parsed.messageSecret;
        viewOnceOpt = options.viewOnce ?? parsed.viewOnce;
        aiLabelOpt = options.aiLabel ?? parsed.aiLabel;
        ephemeralOpt = options.ephemeral ?? parsed.ephemeral;
        secureMetaOpt = options.secureMetaServiceLabel;
        // HB-745 addendum 1: the mention facet of
        // BuildOutgoingOptions rides the relay like every
        // other option — it used to be accepted by the type
        // and silently dropped, so a relayed message never
        // reconciled mentions the generate path would have
        // rewritten (invariant D parity break).
        mentionReconcilerOpt = options.mentionReconciler;
        chatJidOpt = options.chatJid;
        mentionFormatOpt = options.mentionFormat;
        allowedMediaHostsOpt = options.allowedMediaHosts;
        associationOpt = options.association;
        groupStatusRelayOpt = options.groupStatus;
    }
    catch {
        throw new errors_js_1.KernelError('content/invalid-options', 'relayOutgoing options could not be read (an accessor threw)', {});
    }
    if (mentionReconcilerOpt !== undefined) {
        merged.mentionReconciler = mentionReconcilerOpt;
    }
    if (chatJidOpt !== undefined) {
        merged.chatJid = chatJidOpt;
    }
    if (mentionFormatOpt !== undefined) {
        merged.mentionFormat = mentionFormatOpt;
    }
    if (allowedMediaHostsOpt !== undefined) {
        merged.allowedMediaHosts = allowedMediaHostsOpt;
    }
    // HB-1049 addendum 3: the association rides the relay
    // like the secret stamp — a caller-supplied one wins,
    // else the parsed message's own association rebuilds,
    // so a relayed motion-photo child keeps its parent.
    // HB-795 addenda 87/89: the group status mark rides the
    // relay like the ephemeral wrapper — a caller-supplied
    // verdict wins, else the parsed mark rebuilds the
    // wrapper and the stanza meta.
    if (groupStatusRelayOpt !== undefined) {
        merged.groupStatus = groupStatusRelayOpt;
    }
    else if (parsed.groupStatus === true) {
        merged.groupStatus = true;
    }
    if (associationOpt !== undefined) {
        merged.association = associationOpt;
    }
    else if (parsed.association !== undefined) {
        merged.association = {
            type: parsed.association.associationType,
            parent: parsed.association.parentMessageKey,
            ...(parsed.association.messageIndex !== undefined ? { messageIndex: parsed.association.messageIndex } : {})
        };
    }
    if (secret !== undefined) {
        merged.messageSecret = secret;
    }
    const viewOnce = viewOnceOpt;
    if (viewOnce !== undefined) {
        merged.viewOnce = viewOnce;
    }
    const aiLabel = aiLabelOpt;
    if (aiLabel !== undefined) {
        merged.aiLabel = aiLabel;
    }
    // The ephemeral wrapper is envelope, like the view-once wrapper
    // (HB-697 addendum 1): a relayed disappearing-chat message keeps
    // its wrapper instead of throwing in the parser or silently
    // losing the disappearing semantics on the rebuild.
    const ephemeral = ephemeralOpt;
    if (ephemeral !== undefined) {
        merged.ephemeral = ephemeral;
    }
    const secureMetaServiceLabel = secureMetaOpt;
    if (secureMetaServiceLabel !== undefined) {
        merged.secureMetaServiceLabel = secureMetaServiceLabel;
    }
    else if (parsed.secureMetaServiceLabel === true) {
        // The label is not a proto field, but the parser recovers it by
        // inference from the stamp it forced (see message-proto.ts): a
        // relay of a labelled message rebuilds the <biz> requirement
        // and the stamp instead of silently dropping the label.
        merged.secureMetaServiceLabel = true;
    }
    // Relay preserves the shape it was given: a relayed legacy buttons/list
    // message stays legacy (conversion is a send-path decision for freshly
    // built content), unless the caller explicitly asks to convert it.
    try {
        merged.legacyInteractive = options.legacyInteractive ?? true;
    }
    catch {
        throw new errors_js_1.KernelError('content/invalid-options', 'relayOutgoing options could not be read (an accessor threw)', {});
    }
    // The forwarding context rides the rebuild through the one
    // generate path that stamps it (HB-653 / SCAN-M1): parse now
    // recovers it onto the ParsedMessage for every shape, and relay
    // re-wraps the content in the `forward` form so the rebuilt
    // bytes carry the same context fields the original arrived
    // with. Before, relay rebuilt from the bare content and the
    // context was dropped for every shape.
    const relayContent = parsed.forwarded === true
        ? {
            forward: {
                content: parsed.content,
                ...(parsed.forwardingScore !== undefined ? { score: parsed.forwardingScore } : {})
            }
        }
        : parsed.content;
    return (0, exports.buildOutgoing)(relayContent, merged);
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
    // fix2439: media content carrying definitive failure
    // fields is a content read marked failed — marking it
    // spoiler copied the definitive field into the marked
    // value. The invalid-content verdict an error-only
    // content earns, at the content and inner layers.
    if (hasDefinitiveFailureFields(content)) {
        throw new errors_js_1.KernelError('content/invalid-content', 'media content carrying definitive failure fields cannot be marked spoiler', { kind });
    }
    // HB-1004 addendum 152: the inner read is guarded — a
    // throwing slot getter escaped raw instead of a structured
    // content verdict.
    let inner;
    try {
        inner = content[kind];
    }
    catch {
        throw new errors_js_1.KernelError('content/invalid-content', `the spoiler flag needs a readable "${kind}" media value`, { kind });
    }
    if (hasDefinitiveFailureFields(inner)) {
        throw new errors_js_1.KernelError('content/invalid-content', `the "${kind}" media value carrying definitive failure fields cannot be marked spoiler`, { kind });
    }
    // HB-1004 addendum 198: the spread itself is guarded —
    // an enumerable getter on the inner record threw raw
    // out of the spread, past the slot guard above.
    try {
        return { [kind]: { ...inner, spoiler: true } };
    }
    catch {
        throw new errors_js_1.KernelError('content/invalid-content', `the spoiler flag needs a readable "${kind}" media value`, { kind });
    }
};
exports.withMediaSpoiler = withMediaSpoiler;
/** True when a media content value carries the spoiler mark (D-1506-A). */
const mediaSpoilerOf = (content) => {
    const kind = (0, message_proto_js_1.contentKindOf)(content);
    if (!MEDIA_CONTENT_KINDS.has(kind)) {
        return false;
    }
    // HB-929: a null/undefined/non-record inner media value derefed
    // into a raw TypeError. An unreadable shape carries no spoiler
    // mark, so it answers false — the same tolerance
    // withMediaSpoiler shows the same shape (it spreads it into an
    // empty record instead of throwing).
    // HB-1004 addendum 152: the inner and flag reads are
    // guarded too — a throwing spoiler getter escaped raw
    // from this predicate; an unreadable mark is no mark.
    let inner;
    try {
        inner = content[kind];
    }
    catch {
        return false;
    }
    if (!isRecord(inner)) {
        return false;
    }
    try {
        return inner['spoiler'] === true;
    }
    catch {
        return false;
    }
};
exports.mediaSpoilerOf = mediaSpoilerOf;
/**
 * Mark a content value as a group status (D-2387-A, HB-795
 * addenda 87/89): returns a NEW content object carrying
 * `groupStatus: true` — inside the shape input, or at the
 * content root beside the string (text) slot, whose root
 * facets are the shape's contextual fields. The byte
 * builder wraps post shapes in Message field 103 with
 * ContextInfo field 66 on the inner message and leaves
 * add-on shapes unwrapped; the stanza meta rides
 * buildOutgoing (see spec/content-catalog.md D-2387-A).
 */
const withGroupStatus = (content) => {
    const kind = (0, message_proto_js_1.contentKindOf)(content);
    // fix2439: content carrying definitive failure fields
    // is a content read marked failed — marking it a group
    // status copied the definitive field into the marked
    // value. The invalid-group-status verdict of this
    // surface, at the content and inner layers.
    if (hasDefinitiveFailureFields(content)) {
        throw new errors_js_1.KernelError('content/invalid-group-status', 'content carrying definitive failure fields cannot be marked a group status', { kind });
    }
    if (kind === 'text') {
        let text;
        try {
            text = content['text'];
        }
        catch {
            throw new errors_js_1.KernelError('content/invalid-group-status', 'the group status flag needs a readable "text" content value', { kind });
        }
        if (typeof text !== 'string') {
            throw new errors_js_1.KernelError('content/invalid-group-status', 'the group status flag needs a text string value', { kind });
        }
        return { text, groupStatus: true };
    }
    // HB-1004 addendum 152: the inner read is guarded, as on
    // the spoiler surface above — a throwing slot getter is
    // this structured verdict, never a raw escape.
    let inner;
    try {
        inner = content[kind];
    }
    catch {
        throw new errors_js_1.KernelError('content/invalid-group-status', `the group status flag needs a readable "${kind}" content value`, { kind });
    }
    if (hasDefinitiveFailureFields(inner)) {
        throw new errors_js_1.KernelError('content/invalid-group-status', `the "${kind}" content value carrying definitive failure fields cannot be marked a group status`, { kind });
    }
    if (!isRecord(inner)) {
        throw new errors_js_1.KernelError('content/invalid-group-status', `the group status flag needs a content input object, not "${kind}" with a non-object value`, { kind });
    }
    // HB-1004 addendum 198: the spread itself is guarded,
    // as on the spoiler surface above — an enumerable
    // getter on the inner record threw raw out of it.
    try {
        return { [kind]: { ...inner, groupStatus: true } };
    }
    catch {
        throw new errors_js_1.KernelError('content/invalid-group-status', `the group status flag needs a readable "${kind}" content value`, { kind });
    }
};
exports.withGroupStatus = withGroupStatus;
/** True when a content value carries the group status mark (D-2387-A), at any forward layer (HB-795 addendum 89). */
const groupStatusOf = (content) => {
    let current = content;
    for (let depth = 0; depth <= 32; depth += 1) {
        if (current === null || typeof current !== 'object' || isArrayValue(current)) {
            return false;
        }
        let kind;
        try {
            kind = (0, message_proto_js_1.contentKindOf)(current);
        }
        catch {
            return false;
        }
        // HB-1004 addendum 152: guarded reads, as on the spoiler
        // predicate — an unreadable mark is no mark.
        let inner;
        try {
            inner = current[kind];
        }
        catch {
            return false;
        }
        try {
            const marked = typeof inner === 'string'
                ? current['groupStatus'] === true
                : isRecord(inner) && inner['groupStatus'] === true;
            if (marked) {
                return true;
            }
        }
        catch {
            return false;
        }
        if (kind !== 'forward' || !isRecord(inner)) {
            return false;
        }
        try {
            current = inner['content'];
        }
        catch {
            return false;
        }
    }
    return false;
};
exports.groupStatusOf = groupStatusOf;
/**
 * Addressing gate (pipeline spec Bagian 9): resolves the outbound address
 * for a content kind and throws 'content/address-held' when the decision
 * is held — a PN-only kind whose PN form is unknown must not be sent to
 * the LID form hoping it renders, unless the caller explicitly opted in.
 */
const assertAddressable = (contentKind, address, options = {}) => {
    // Same options guard as buildOutgoing (sweep fix, rich).
    if (!options || typeof options !== 'object' || isArrayValue(options)) {
        throw new errors_js_1.KernelError('content/invalid-options', 'assertAddressable options must be an object when supplied', {
            received: options === null ? 'null' : isArrayValue(options) ? 'array' : typeof options
        });
    }
    let alternate;
    let allowLidWhenPnUnknown;
    try {
        alternate = options.alternateAddress;
        const identity = options.identity;
        if (identity !== undefined) {
            reqIdentity(identity);
        }
        if (alternate === undefined && identity !== undefined && typeof address === 'string') {
            // HB-1027 addendum 11: the map call is isolated — a
            // throwing pnFor used to take this catch and surface
            // as a misleading invalid-options refusal. A failing
            // map reads as "no known alternate form" (the
            // identityForm discipline below); the address
            // decision then judges on what is known.
            try {
                alternate = identity.pnFor(address);
            }
            catch {
                alternate = undefined;
            }
        }
        allowLidWhenPnUnknown = options.allowLidWhenPnUnknown;
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('content/invalid-options', 'assertAddressable options could not be read (an accessor threw)', {});
    }
    const decision = (0, identity_js_1.resolveOutboundAddress)({
        contentKind,
        address,
        ...(alternate !== undefined ? { alternateAddress: alternate } : {}),
        ...(allowLidWhenPnUnknown !== undefined ? { allowLidWhenPnUnknown } : {})
    });
    if (decision.held === true) {
        throw new errors_js_1.KernelError('content/address-held', `content kind "${contentKind}" must be addressed to the phone-number form, which is unknown for ${address}; resolve the peer identity or pass allowLidWhenPnUnknown`, { contentKind, address, rule: decision.rule });
    }
    return decision;
};
exports.assertAddressable = assertAddressable;
/** @digits in text: 6..20 digits, not preceded by a word character or dot, not followed by a digit. */
const MENTION_TEXT_PATTERN = /(?<![\w.])@(\d{6,20})(?!\d)/g;
/** A group is re-read from its participants at most once per ten minutes. */
const GROUP_REFRESH_MIN_MS = 600_000;
/** Bound on the per-group refresh throttle (invariant A). */
const MAX_MENTION_REFRESH_GROUPS = 1024;
/** Bound on forward-wrapper recursion while reconciling. */
const MAX_MENTION_RECONCILE_DEPTH = 4;
/** Mention cap the encoder enforces (HB-982 addendum 21): reconciliation snapshots at most cap+1 entries and refuses past it, instead of scanning a caller-sized list whole before the encoder's cap can bite. */
const MAX_RECONCILE_MENTIONS = 256;
/** Digits written as @digits with no other information: long digit strings are LIDs, short ones phone numbers. */
const guessJidFromDigits = (digits) => `${digits}@${digits.length >= 14 ? 'lid' : 's.whatsapp.net'}`;
const isRecord = (value) => {
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    catch {
        return false;
    }
};
const stripMentionDevice = (jid) => {
    const parsed = (0, jid_js_1.parseJid)(jid);
    if (parsed === undefined) {
        return jid;
    }
    return `${parsed.user}@${parsed.server}`;
};
/** Text fields per kind whose @digits are aligned with the mention list; kinds absent here carry mentions only. */
const MENTION_TEXT_FIELDS = {
    text: ['text'],
    extendedText: ['text'],
    image: ['caption'],
    video: ['caption'],
    audio: ['caption'],
    document: ['caption'],
    sticker: ['caption'],
    // HB-740 addendum 1: every encoded display-text field
    // of these kinds rides the scan — a field left out
    // kept its old @digits while the list was rewritten,
    // manufacturing the very mismatch reconciliation
    // exists to remove. List sections/rows and carousel
    // cards are reconciled by the nested passes below.
    interactive: ['bodyText', 'headerTitle', 'headerSubtitle', 'footerText'],
    buttons: ['contentText', 'footerText'],
    list: ['description', 'title', 'footerText'],
    a2ui: ['text']
};
const reqIdentity = (identity) => {
    // fix2440 (HB-1004 addendum 403): an identity map or
    // lookup slot carrying definitive failure fields is a
    // foundation declared failed — reconciling through it
    // rewrote mentions on a mapping the caller declared
    // unread. The invalid-identity verdict an error-only
    // identity already earns.
    if (hasDefinitiveFailureFields(identity)) {
        throw new errors_js_1.KernelError('content/invalid-identity', 'mention reconciliation identity map carrying definitive failure fields cannot be used');
    }
    const candidate = identity;
    let pnFor;
    let lidFor;
    try {
        pnFor = typeof identity === 'object' && identity !== null ? candidate.pnFor : undefined;
        lidFor = typeof identity === 'object' && identity !== null ? candidate.lidFor : undefined;
    }
    catch {
        throw new errors_js_1.KernelError('content/invalid-identity', 'mention reconciliation needs an identity map exposing pnFor/lidFor');
    }
    if (typeof identity !== 'object' || identity === null || isArrayValue(identity) || typeof pnFor !== 'function' || typeof lidFor !== 'function') {
        throw new errors_js_1.KernelError('content/invalid-identity', 'mention reconciliation needs an identity map exposing pnFor/lidFor');
    }
    if (hasDefinitiveFailureFields(pnFor) || hasDefinitiveFailureFields(lidFor)) {
        throw new errors_js_1.KernelError('content/invalid-identity', 'mention reconciliation identity lookup carrying definitive failure fields cannot be used');
    }
    return identity;
};
const reqMentionFormat = (format) => {
    if (format !== 'pn' && format !== 'lid' && format !== 'keep') {
        throw new errors_js_1.KernelError('content/invalid-mention-format', `mention format must be "pn", "lid" or "keep", got ${(0, errors_js_1.safeStringify)(format)}`, {
            format: (0, errors_js_1.safeStringify)(format)
        });
    }
    return format;
};
/**
 * HB-1004 addendum 119: an identity map's answer is host data —
 * validate it before it becomes a mention. A pnFor returning 42
 * (or any non-JID, or a JID of the wrong form) used to flow into
 * the reconciled content verbatim ({ text: "hi @42", mentions:
 * [42] }), defeating the fail-open contract. Garbage reads as
 * "no known alternate form": the person keeps the supplied form
 * and the outcome stays incomplete, exactly like an honest
 * undefined. A map call that throws fails open the same way.
 */
const identityForm = (lookup, servers) => {
    let value;
    try {
        value = lookup();
    }
    catch {
        return undefined;
    }
    if (typeof value !== 'string') {
        return undefined;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    // HB-1027 addendum 3: the server check alone let a
    // bidi/control-bearing user part through verbatim into
    // the reconciled text and mentions — a user address
    // carries a decimal user part in canonical spelling
    // (the IdentityMap link rule), and anything else reads
    // as no known alternate form.
    if (parsed === undefined ||
        !servers.includes(parsed.server) ||
        !/^(?:0|[1-9][0-9]{0,31})$/.test(parsed.user)) {
        return undefined;
    }
    return `${parsed.user}@${parsed.server}`;
};
const reconcileOnceInner = (content, identity, format, depth = 0) => {
    if (format === 'keep') {
        return { content, incomplete: false };
    }
    const kind = (0, message_proto_js_1.contentKindOf)(content);
    if (kind === 'forward') {
        if (depth >= MAX_MENTION_RECONCILE_DEPTH) {
            return { content, incomplete: false };
        }
        const forward = content['forward'];
        const forwardContent = isRecord(forward) ? forward['content'] : undefined;
        if (!isRecord(forward) || !isRecord(forwardContent)) {
            return { content, incomplete: false };
        }
        const inner = reconcileOnce(forwardContent, identity, format, depth + 1);
        if (inner.content === forwardContent) {
            return { content, incomplete: inner.incomplete };
        }
        const forwardScore = forward['score'];
        const rebuilt = {
            forward: {
                content: inner.content,
                ...(typeof forwardScore === 'number' ? { score: forwardScore } : {})
            }
        };
        return { content: rebuilt, incomplete: inner.incomplete };
    }
    // The plain-text shape carries its mentions beside the text
    // on the content record itself ({ text, mentions }); every
    // other kind nests them in its inner record. Reconcile the
    // text shape against the record so a host's flat text
    // mentions are validated and rewritten like any other kind
    // (HB-1004 addendum 119).
    const inner = kind === 'text' ? content : content[kind];
    if (!isRecord(inner)) {
        return { content, incomplete: false };
    }
    // HB-740 addendum 1: carousel cards reconcile in their
    // own mention context — each card is an interactive
    // input with its own text fields and mention list, so
    // the pass recurses per card (bounded by the encoder's
    // card cap and the reconcile depth cap) instead of
    // leaving card text in the pre-reconciliation form
    // while the outer list is rewritten.
    let cardsRebuilt;
    let cardsIncomplete = false;
    if (kind === 'interactive' && depth < MAX_MENTION_RECONCILE_DEPTH) {
        const cardsRaw = inner['cards'];
        if (isArrayValue(cardsRaw)) {
            const rebuiltCards = [];
            let anyCardChanged = false;
            let cardsExamined = 0;
            let cardsAbandoned = false;
            for (const card of cardsRaw) {
                cardsExamined += 1;
                if (cardsExamined > 256) {
                    cardsAbandoned = true;
                    break;
                }
                if (!isRecord(card)) {
                    rebuiltCards.push(card);
                    continue;
                }
                const cardOutcome = reconcileOnce({ interactive: card }, identity, format, depth + 1);
                cardsIncomplete = cardsIncomplete || cardOutcome.incomplete;
                const newCard = cardOutcome.content['interactive'];
                if (newCard !== card) {
                    anyCardChanged = true;
                }
                rebuiltCards.push(newCard);
            }
            if (anyCardChanged && !cardsAbandoned) {
                cardsRebuilt = rebuiltCards;
            }
        }
    }
    const withRebuiltCards = (outcome) => {
        if (cardsRebuilt === undefined) {
            return { content: outcome.content, incomplete: outcome.incomplete || cardsIncomplete };
        }
        return {
            content: { interactive: { ...inner, cards: cardsRebuilt } },
            incomplete: outcome.incomplete || cardsIncomplete
        };
    };
    const mentionsRaw = inner['mentions'];
    // HB-982 addendum 21: snapshot at most cap+1 entries, one read
    // each, before any whole-list scan — every/filter over a
    // 100,000-entry getter-backed list read every element (three
    // times over, with the persons loop) before the encoder's
    // 256 cap refused it. Past the cap the refusal is the
    // encoder's own structured error; buildOutgoing stays
    // fail-open and the encoder then refuses the same list.
    // HB-982 addendum 60: the cap counts unique string entries —
    // capping the raw snapshot first refused 257 copies of one
    // mention although the reconciled set holds one. A separate
    // examined budget keeps a lying iterator bounded; a
    // non-string entry still marks the list unclean below.
    let mentionsSnapshot;
    if (isArrayValue(mentionsRaw)) {
        if (mentionsRaw.length > MAX_RECONCILE_MENTIONS * 64) {
            throw new errors_js_1.KernelError('content/invalid-mentions', `mentions carries at most ${MAX_RECONCILE_MENTIONS} entries`, { what: 'mentions', count: mentionsRaw.length });
        }
        mentionsSnapshot = [];
        const seenMentions = new Set();
        let examinedMentions = 0;
        for (const entry of mentionsRaw) {
            examinedMentions++;
            if (examinedMentions > MAX_RECONCILE_MENTIONS * 64) {
                throw new errors_js_1.KernelError('content/invalid-mentions', `mentions carries at most ${MAX_RECONCILE_MENTIONS} entries`, { what: 'mentions', count: examinedMentions });
            }
            if (typeof entry === 'string') {
                if (seenMentions.has(entry)) {
                    continue;
                }
                seenMentions.add(entry);
            }
            mentionsSnapshot.push(entry);
            if (mentionsSnapshot.length > MAX_RECONCILE_MENTIONS) {
                throw new errors_js_1.KernelError('content/invalid-mentions', `mentions carries at most ${MAX_RECONCILE_MENTIONS} entries`, { what: 'mentions', count: mentionsSnapshot.length });
            }
        }
    }
    const mentionsClean = mentionsRaw === undefined ||
        (mentionsSnapshot !== undefined && mentionsSnapshot.every((entry) => typeof entry === 'string'));
    const explicit = mentionsSnapshot === undefined
        ? []
        : mentionsSnapshot.filter((entry) => typeof entry === 'string');
    const textFields = MENTION_TEXT_FIELDS[kind] ?? [];
    // HB-1004 addendum 100: pin each text field exactly once —
    // the scan, the spread and the rewrite used to read a
    // getter-backed text three times, so mentions were computed
    // from one reading and the shipped text was another (a
    // ghost mention naming nobody in the final text).
    const pinnedTexts = new Map();
    // HB-982 addendum 54: @digits found in the text are collected
    // deduplicated under an examined budget — the raw hit list
    // (and the per-digit identity lookups behind it) grew with
    // the text, and the mentions result was never re-capped:
    // 1.000 distinct @digits produced 1.000 mentions. Digits past
    // the budget stay unreconciled, like unknown digits beside
    // an explicit list.
    const foundDigits = [];
    const seenDigits = new Set();
    const collectDigits = (text, into, seen) => {
        for (const hit of text.matchAll(MENTION_TEXT_PATTERN)) {
            const digits = hit[1];
            if (digits !== undefined && !seen.has(digits)) {
                seen.add(digits);
                into.push(digits);
                if (into.length >= MAX_RECONCILE_MENTIONS * 16) {
                    break;
                }
            }
        }
    };
    for (const field of textFields) {
        const text = inner[field];
        if (typeof text === 'string') {
            pinnedTexts.set(field, text);
            collectDigits(text, foundDigits, seenDigits);
        }
        if (foundDigits.length >= MAX_RECONCILE_MENTIONS * 16) {
            break;
        }
    }
    let pinnedSections;
    let sectionsSnapshot;
    if (kind === 'list') {
        const sectionsRaw = inner['sections'];
        if (isArrayValue(sectionsRaw)) {
            const sectionDigits = [];
            const sectionSeen = new Set(seenDigits);
            const snapshot = [];
            const pinned = [];
            let sectionsComplete = true;
            let sectionsExamined = 0;
            let rowsExamined = 0;
            for (const sectionEntry of sectionsRaw) {
                sectionsExamined += 1;
                if (sectionsExamined > 256) {
                    sectionsComplete = false;
                    break;
                }
                snapshot.push(sectionEntry);
                if (!isRecord(sectionEntry)) {
                    pinned.push(undefined);
                    continue;
                }
                const pinnedSection = { rowsRaw: [], rows: [] };
                const sectionTitle = sectionEntry['title'];
                if (typeof sectionTitle === 'string') {
                    pinnedSection.title = sectionTitle;
                    collectDigits(sectionTitle, sectionDigits, sectionSeen);
                }
                const rowsRaw = sectionEntry['rows'];
                if (isArrayValue(rowsRaw)) {
                    for (const rowEntry of rowsRaw) {
                        rowsExamined += 1;
                        if (rowsExamined > 1024) {
                            sectionsComplete = false;
                            break;
                        }
                        pinnedSection.rowsRaw.push(rowEntry);
                        if (!isRecord(rowEntry)) {
                            pinnedSection.rows.push(undefined);
                            continue;
                        }
                        const pinnedRow = {};
                        const rowTitle = rowEntry['title'];
                        if (typeof rowTitle === 'string') {
                            pinnedRow.title = rowTitle;
                            collectDigits(rowTitle, sectionDigits, sectionSeen);
                        }
                        const rowDescription = rowEntry['description'];
                        if (typeof rowDescription === 'string') {
                            pinnedRow.description = rowDescription;
                            collectDigits(rowDescription, sectionDigits, sectionSeen);
                        }
                        pinnedSection.rows.push(pinnedRow);
                    }
                }
                pinned.push(pinnedSection);
                if (!sectionsComplete) {
                    break;
                }
            }
            if (sectionsComplete) {
                pinnedSections = pinned;
                sectionsSnapshot = snapshot;
                for (const digits of sectionDigits) {
                    if (!seenDigits.has(digits)) {
                        seenDigits.add(digits);
                        foundDigits.push(digits);
                    }
                }
            }
        }
    }
    // The plain-text shape carries no mention list of its own:
    // @digits in flat text never materialize one (the wire
    // shape stays a bare conversation). Only a host-supplied
    // flat list is reconciled (HB-1004 addendum 119).
    if (explicit.length === 0 && (foundDigits.length === 0 || kind === 'text')) {
        return withRebuiltCards({ content, incomplete: false });
    }
    const persons = [];
    const personByKey = new Map();
    const addPerson = (key) => {
        const existing = personByKey.get(key);
        if (existing !== undefined) {
            return existing;
        }
        const person = { key };
        persons.push(person);
        personByKey.set(key, person);
        return person;
    };
    let incomplete = false;
    const noteIncomplete = (person) => {
        if (format === 'pn' && person.pn === undefined && person.lid !== undefined) {
            incomplete = true;
        }
        if (format === 'lid' && person.lid === undefined && person.pn !== undefined) {
            incomplete = true;
        }
    };
    const formsOf = (jid) => {
        const person = addPerson(jid);
        const parsed = (0, jid_js_1.parseJid)(jid);
        if (parsed === undefined) {
            return person;
        }
        if (parsed.server === 'lid' || parsed.server === 'hosted.lid') {
            person.lid = jid;
            const pn = identityForm(() => identity.pnFor(jid), ['s.whatsapp.net', 'hosted']);
            if (pn !== undefined) {
                person.pn = pn;
            }
        }
        else if (parsed.server === 's.whatsapp.net' || parsed.server === 'hosted') {
            person.pn = jid;
            const lid = identityForm(() => identity.lidFor(jid), ['lid', 'hosted.lid']);
            if (lid !== undefined) {
                person.lid = lid;
            }
        }
        return person;
    };
    for (const entry of explicit) {
        noteIncomplete(formsOf(stripMentionDevice(entry)));
    }
    const explicitUsers = new Set();
    for (const person of persons) {
        for (const form of [person.pn, person.lid]) {
            if (form !== undefined) {
                const user = (0, jid_js_1.parseJid)(form)?.user;
                if (user !== undefined) {
                    explicitUsers.add(user);
                }
            }
        }
    }
    const extras = [];
    // HB-982 addendum 54: extras share the explicit list's cap —
    // the total mention persons never pass MAX_RECONCILE_MENTIONS,
    // refused with the explicit list's own verdict at cap+1.
    const addExtraPerson = (key) => {
        if (!personByKey.has(key) && persons.length >= MAX_RECONCILE_MENTIONS) {
            throw new errors_js_1.KernelError('content/invalid-mentions', `mentions carries at most ${MAX_RECONCILE_MENTIONS} entries`, { what: 'mentions', count: persons.length + 1 });
        }
        return addPerson(key);
    };
    for (const digits of foundDigits) {
        if (explicitUsers.has(digits)) {
            continue;
        }
        const lidGuess = `${digits}@lid`;
        const pnGuess = `${digits}@s.whatsapp.net`;
        const knownPn = identityForm(() => identity.pnFor(lidGuess), ['s.whatsapp.net', 'hosted']);
        const knownLid = identityForm(() => identity.lidFor(pnGuess), ['lid', 'hosted.lid']);
        if (knownPn !== undefined) {
            const person = addExtraPerson(lidGuess);
            person.lid = lidGuess;
            person.pn = knownPn;
            noteIncomplete(person);
            extras.push(person);
        }
        else if (knownLid !== undefined) {
            const person = addExtraPerson(pnGuess);
            person.pn = pnGuess;
            person.lid = knownLid;
            noteIncomplete(person);
            extras.push(person);
        }
        else if (explicit.length === 0) {
            // No explicit list: @digits are automatic mentions, guessed by
            // length. With an explicit list, an unknown @digits person is
            // left alone — the caller did not list them.
            const guess = guessJidFromDigits(digits);
            const person = addExtraPerson(guess);
            if (guess.endsWith('@lid')) {
                person.lid = guess;
            }
            else {
                person.pn = guess;
            }
            noteIncomplete(person);
            extras.push(person);
        }
    }
    const chosen = new Map();
    const digitMap = new Map();
    for (const person of persons) {
        const target = format === 'lid' ? (person.lid ?? person.key) : (person.pn ?? person.key);
        chosen.set(person.key, target);
        const targetUser = (0, jid_js_1.parseJid)(target)?.user ?? target;
        for (const form of [person.pn, person.lid]) {
            if (form !== undefined) {
                const user = (0, jid_js_1.parseJid)(form)?.user;
                if (user !== undefined) {
                    digitMap.set(user, targetUser);
                }
            }
        }
    }
    const rewriteMentionText = (text) => text.replace(MENTION_TEXT_PATTERN, (whole, digits) => {
        const mapped = digitMap.get(digits);
        return mapped !== undefined && mapped !== digits ? `@${mapped}` : whole;
    });
    let changed = false;
    const newInner = { ...inner };
    for (const field of textFields) {
        const text = pinnedTexts.get(field);
        if (text === undefined) {
            continue;
        }
        // The pinned reading is the shipped text even when no
        // rewrite applies: the spread above re-read the getter.
        newInner[field] = text;
        const rewritten = rewriteMentionText(text);
        if (rewritten !== text) {
            newInner[field] = rewritten;
            changed = true;
        }
    }
    if (pinnedSections !== undefined && sectionsSnapshot !== undefined) {
        const newSections = [];
        let sectionsChanged = false;
        for (let sectionIndex = 0; sectionIndex < sectionsSnapshot.length; sectionIndex += 1) {
            const sectionEntry = sectionsSnapshot[sectionIndex];
            const pinnedSection = pinnedSections[sectionIndex];
            if (pinnedSection === undefined || !isRecord(sectionEntry)) {
                newSections.push(sectionEntry);
                continue;
            }
            const newSection = { ...sectionEntry };
            let sectionChanged = false;
            if (pinnedSection.title !== undefined) {
                newSection['title'] = pinnedSection.title;
                const rewrittenTitle = rewriteMentionText(pinnedSection.title);
                if (rewrittenTitle !== pinnedSection.title) {
                    newSection['title'] = rewrittenTitle;
                    sectionChanged = true;
                }
            }
            const newRows = [];
            let rowsChanged = false;
            for (let rowIndex = 0; rowIndex < pinnedSection.rowsRaw.length; rowIndex += 1) {
                const rowEntry = pinnedSection.rowsRaw[rowIndex];
                const pinnedRow = pinnedSection.rows[rowIndex];
                if (pinnedRow === undefined || !isRecord(rowEntry)) {
                    newRows.push(rowEntry);
                    continue;
                }
                const newRow = { ...rowEntry };
                let rowChanged = false;
                if (pinnedRow.title !== undefined) {
                    newRow['title'] = pinnedRow.title;
                    const rewrittenRowTitle = rewriteMentionText(pinnedRow.title);
                    if (rewrittenRowTitle !== pinnedRow.title) {
                        newRow['title'] = rewrittenRowTitle;
                        rowChanged = true;
                    }
                }
                if (pinnedRow.description !== undefined) {
                    newRow['description'] = pinnedRow.description;
                    const rewrittenRowDescription = rewriteMentionText(pinnedRow.description);
                    if (rewrittenRowDescription !== pinnedRow.description) {
                        newRow['description'] = rewrittenRowDescription;
                        rowChanged = true;
                    }
                }
                newRows.push(rowChanged ? newRow : rowEntry);
                rowsChanged = rowsChanged || rowChanged;
            }
            if (rowsChanged) {
                newSection['rows'] = newRows;
                sectionChanged = true;
            }
            newSections.push(sectionChanged ? newSection : sectionEntry);
            sectionsChanged = sectionsChanged || sectionChanged;
        }
        if (sectionsChanged) {
            newInner['sections'] = newSections;
            changed = true;
        }
    }
    if (cardsRebuilt !== undefined) {
        newInner['cards'] = cardsRebuilt;
        changed = true;
    }
    // A malformed list (non-string entries) is left untouched here; the
    // encoder rejects it structurally later. A clean or absent list is
    // rewritten to the chosen form with the added @digits persons appended.
    if (mentionsClean) {
        const mapped = [];
        for (const entry of explicit) {
            const stripped = stripMentionDevice(entry);
            mapped.push(chosen.get(stripped) ?? stripped);
        }
        for (const person of extras) {
            mapped.push(chosen.get(person.key) ?? person.key);
        }
        const deduped = [];
        const seen = new Set();
        for (const value of mapped) {
            if (!seen.has(value)) {
                seen.add(value);
                deduped.push(value);
            }
        }
        // HB-982 addendum 60: the snapshot above already
        // dedupes, so comparing against it hides a raw list
        // of 257 copies of one mention — the deduped result
        // must be compared against the RAW list, or the
        // duplicates ship unchanged.
        const originalList = mentionsSnapshot ?? [];
        const rawLength = isArrayValue(mentionsRaw) ? mentionsRaw.length : originalList.length;
        if (deduped.length !== rawLength || deduped.some((value, index) => value !== originalList[index])) {
            newInner['mentions'] = deduped;
            changed = true;
        }
    }
    if (!changed) {
        return { content, incomplete: incomplete || cardsIncomplete };
    }
    // The kind key was validated by contentKindOf above, and the rebuilt
    // inner record is re-validated by the encoder; the computed key needs
    // the double cast because no static union member matches it.
    return {
        content: (kind === 'text' ? newInner : { [kind]: newInner }),
        incomplete: incomplete || cardsIncomplete
    };
};
/**
 * HB-1004 addendum 308: the reconciliation walk reads host
 * content directly, so a throwing accessor on that content
 * escaped the public reconcileMentions export as the raw
 * host error, with no code. Every non-structured fault of
 * the walk takes the unreadable-content verdict here;
 * buildOutgoing's fail-open catch still absorbs it (only
 * the invalid-format verdict propagates there).
 */
const reconcileOnce = (content, identity, format, depth = 0) => {
    try {
        return reconcileOnceInner(content, identity, format, depth);
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('content/invalid-content', 'content could not be read during mention reconciliation (an accessor threw)', {});
    }
};
/**
 * Single-pass PN<->LID mention reconciliation over one content value:
 * the mention list and the @digits in its text are rewritten to the
 * chosen form using the identity map; anyone unmapped keeps the form
 * supplied. No group refresh — use MentionReconciler when the caller
 * wants a group re-read on an incomplete mapping.
 */
const reconcileMentions = (content, identity, format = 'pn') => reconcileOnce(content, reqIdentity(identity), reqMentionFormat(format)).content;
exports.reconcileMentions = reconcileMentions;
/**
 * Observe a host thenable without orphaning either rejection
 * channel (HB-676 addendum 41): the thenable's own rejection and
 * a rejected promise RETURNED from its then() — the second used
 * to escape unhandled because the then() result was discarded,
 * and Promise.resolve(result) alone still ignores that return
 * value. The MessagesService.settleThenable pattern.
 */
const settleThenable = (result) => {
    const returned = result.then(undefined, () => { });
    if (returned !== null &&
        (typeof returned === 'object' || typeof returned === 'function') &&
        typeof returned.then === 'function') {
        void Promise.resolve(returned).then(undefined, () => { });
    }
};
/**
 * Stateful mention reconciler: the single-pass rewrite plus the
 * group-participant refresh, throttled to one refresh per group per
 * ten minutes. One instance per send path (no module-level state, per
 * the dual-package hazard rule); dispose() drops the throttle table.
 */
class MentionReconciler {
    identity;
    refreshGroupParticipants;
    now;
    lastRefresh;
    disposedFlag = false;
    constructor(options) {
        if (!options || typeof options !== 'object' || isArrayValue(options)) {
            throw new errors_js_1.ConfigError('invalid-mention-reconciler', 'MentionReconciler needs an options object with an identity map');
        }
        // HB-729 addendum 43: an unknown option key was
        // ignored silently, so a typo'd refresh key left
        // group refresh silently absent. The option set is
        // closed, like the tree's other option records.
        let optionKeys;
        try {
            optionKeys = Object.keys(options);
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-mention-reconciler', 'MentionReconciler options could not be read (an accessor threw)');
        }
        for (const key of optionKeys) {
            if (key !== 'identity' && key !== 'refreshGroupParticipants' && key !== 'now') {
                throw new errors_js_1.ConfigError('invalid-mention-reconciler', `MentionReconciler does not accept the option "${key}"`);
            }
        }
        // Snapshot each option once: a getter-backed options object
        // must not validate one refresh callback and store another.
        let identity;
        let refreshGroupParticipants;
        let now;
        try {
            identity = options.identity;
            refreshGroupParticipants = options.refreshGroupParticipants;
            now = options.now;
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-mention-reconciler', 'MentionReconciler options could not be read (an accessor threw)');
        }
        this.identity = reqIdentity(identity);
        // HB-1004 addendum 316: the ports take the live
        // verdict the media ports take — a revoked callable
        // answered typeof 'function', construction accepted
        // a dead port, and the failure only surfaced (or
        // silently degraded) at first use.
        const isLivePort = (value) => {
            try {
                Object.getPrototypeOf(value);
                return true;
            }
            catch {
                return false;
            }
        };
        if (refreshGroupParticipants !== undefined &&
            (typeof refreshGroupParticipants !== 'function' || !isLivePort(refreshGroupParticipants))) {
            throw new errors_js_1.ConfigError('invalid-mention-reconciler', 'refreshGroupParticipants must be a function when present');
        }
        if (now !== undefined && (typeof now !== 'function' || !isLivePort(now))) {
            throw new errors_js_1.ConfigError('invalid-mention-reconciler', 'now must be a function when present');
        }
        // fix2440: a refresh or clock slot carrying
        // definitive failure fields is a foundation declared
        // failed — the invalid-mention-reconciler verdict an
        // error-only options record earns, before either
        // slot is bound.
        if (hasDefinitiveFailureFields(refreshGroupParticipants) || hasDefinitiveFailureFields(now)) {
            throw new errors_js_1.ConfigError('invalid-mention-reconciler', 'refreshGroupParticipants/now carrying definitive failure fields cannot be used');
        }
        // HB-775 addendum 10 (fix1808): bind the host callbacks
        // to their options object — snapshotted bare, a
        // method-style refresh/clock ran with this reconciler
        // as `this` and its state never moved on options.
        if (refreshGroupParticipants !== undefined) {
            this.refreshGroupParticipants = refreshGroupParticipants.bind(options);
        }
        this.now = now === undefined ? Date.now : now.bind(options);
        this.lastRefresh = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_MENTION_REFRESH_GROUPS });
    }
    /**
     * Reconcile mentions to the target form ('pn' default). When the
     * mapping is incomplete for a group chat and a refresh callback was
     * supplied, the group is refreshed once (throttled) and the rewrite
     * runs again; anything still unmapped keeps its supplied form.
     */
    reconcile(content, chatJid, format = 'pn') {
        if (this.disposedFlag) {
            throw new errors_js_1.KernelError('content/mention-reconciler-disposed', 'this MentionReconciler was disposed');
        }
        const checked = reqMentionFormat(format);
        if (checked === 'keep') {
            return content;
        }
        const first = reconcileOnce(content, this.identity, checked);
        if (!first.incomplete) {
            return first.content;
        }
        if (chatJid === undefined || (0, identity_js_1.classifyAddress)(chatJid) !== 'group' || this.refreshGroupParticipants === undefined) {
            return first.content;
        }
        const stamp = this.safeNow();
        const last = this.lastRefresh.get(chatJid);
        if (last !== undefined && stamp - last < GROUP_REFRESH_MIN_MS) {
            return first.content;
        }
        this.lastRefresh.set(chatJid, stamp);
        try {
            // HB-676 addendum 24: the callback type is `=> void`, so
            // an async refresh is type-legal — its rejection used to
            // escape as an unhandled rejection (a host crash), which
            // is not the fail-open the option documents. Observe a
            // thenable result and swallow its failure the same way a
            // synchronous throw is swallowed.
            const result = this.refreshGroupParticipants(chatJid);
            if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
                const then = result.then;
                if (typeof then === 'function') {
                    settleThenable(result);
                }
            }
        }
        catch {
            return first.content;
        }
        return reconcileOnce(first.content, this.identity, checked).content;
    }
    /**
     * The injected clock, hardened (HB-676 addendum 14): the
     * constructor can only typeof-check the clock — one that THROWS
     * when called used to escape reconcile() as a raw host error.
     * Degrade to the wall clock, the MessagesService.safeNow
     * pattern; a non-finite reading degrades the same way.
     */
    safeNow() {
        let value;
        try {
            value = this.now();
        }
        catch {
            return Date.now();
        }
        // HB-974 addendum 65: a finite reading outside the
        // epoch-ms domain is not a time — a far-future
        // stamp stored in the throttle table made every
        // later sane reading look throttled, killing group
        // refresh until the stamp's year arrived. Outside
        // the domain the wall clock answers, as for a
        // non-finite reading.
        return Number.isFinite(value) && value >= 0 && value <= 4_102_444_800_000 ? value : Date.now();
    }
    /** Drops the refresh throttle table; further reconcile() calls are refused. */
    dispose() {
        this.lastRefresh.clear();
        this.disposedFlag = true;
    }
}
exports.MentionReconciler = MentionReconciler;
//# sourceMappingURL=content.js.map