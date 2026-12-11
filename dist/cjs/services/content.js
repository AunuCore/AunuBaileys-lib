"use strict";
// Shared outbound content building (spec/send-receive-pipeline.md Bagian 8
// and Bagian 9). Generate and relay pass through the ONE builder in this
// file: there is no relay path that copies a protobuf verbatim, so the
// <biz> requirement and the messageSecret stamp can never diverge between
// a freshly built message and a relayed one (the HB-502 class).
Object.defineProperty(exports, "__esModule", { value: true });
exports.MentionReconciler = exports.reconcileMentions = exports.assertAddressable = exports.groupStatusOf = exports.withGroupStatus = exports.mediaSpoilerOf = exports.withMediaSpoiler = exports.relayOutgoing = exports.buildOutgoing = exports.kindStampsMessageSecret = exports.snapshotPlainValue = exports.BIZ_REQUIRED_KINDS = void 0;
const node_crypto_1 = require("node:crypto");
const identity_js_1 = require("../identity/identity.js");
const errors_js_1 = require("../kernel/errors.js");
const jid_js_1 = require("../kernel/codec/jid.js");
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
const trueByteLength = (value) => typedArrayLengthGetter === undefined ? value.length : typedArrayLengthGetter.call(value);
const chargeSnapshot = (budget, nodes, bytes) => {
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
    if (value instanceof Uint8Array) {
        chargeSnapshot(budget, 0, trueByteLength(value));
        return new Uint8Array(value);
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
    if (Array.isArray(value)) {
        const copy = [];
        seen.set(value, copy);
        for (const entry of value) {
            copy.push((0, exports.snapshotPlainValue)(entry, seen, depth + 1, budget));
        }
        return copy;
    }
    const copy = {};
    seen.set(value, copy);
    // Keys first, then one value read per key with the budget
    // checked between reads: Object.entries would read every
    // getter before the first charge could refuse.
    for (const key of Object.keys(value)) {
        chargeSnapshot(budget, 0, key.length);
        copy[key] = (0, exports.snapshotPlainValue)(value[key], seen, depth + 1, budget);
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
const kindStampsMessageSecret = (kind, secureMetaServiceLabel) => BIZ_REQUIRED_KINDS_INTERNAL.has(kind) || secureMetaServiceLabel === true || kind === 'richTagCard';
exports.kindStampsMessageSecret = kindStampsMessageSecret;
const validateSecret = (secret) => {
    if (!(secret instanceof Uint8Array) || trueByteLength(secret) !== 32) {
        throw new errors_js_1.KernelError('content/invalid-message-secret', 'a message secret must be a 32-byte Uint8Array', {
            length: secret instanceof Uint8Array ? trueByteLength(secret) : -1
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
    if (!options || typeof options !== 'object') {
        throw new errors_js_1.KernelError('content/invalid-options', 'buildOutgoing options must be an object when supplied', {
            received: options === null ? 'null' : typeof options
        });
    }
    // Snapshot every option exactly once (HB-1004 addendum 28 /
    // HB-960 addendum 3): a getter-backed options object used to
    // answer the requiresBiz read with true and the secret-stamp
    // read with false, and a non-boolean legacyInteractive was
    // silently read as "keep legacy" here while send() converted.
    const legacyInteractive = options.legacyInteractive;
    const mentionReconciler = options.mentionReconciler;
    const chatJid = options.chatJid;
    const mentionFormat = options.mentionFormat;
    const secureMetaServiceLabel = options.secureMetaServiceLabel;
    const suppliedSecret = options.messageSecret;
    const viewOnce = options.viewOnce;
    const aiLabel = options.aiLabel;
    const ephemeral = options.ephemeral;
    for (const [name, value] of [
        ['legacyInteractive', legacyInteractive],
        ['secureMetaServiceLabel', secureMetaServiceLabel],
        ['aiLabel', aiLabel],
        ['ephemeral', ephemeral]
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
        effective = (0, native_flow_js_1.convertLegacyInteractive)(content);
    }
    if (mentionReconciler !== undefined) {
        try {
            effective = mentionReconciler.reconcile(effective, chatJid, mentionFormat ?? 'pn');
        }
        catch {
            // Fail-open: a reconciler fault must never fail a send — the
            // message leaves with its mentions as the caller supplied them.
        }
    }
    const kind = (0, message_proto_js_1.contentKindOf)(effective);
    const requiresBiz = BIZ_REQUIRED_KINDS_INTERNAL.has(kind) || secureMetaServiceLabel === true;
    let secret = suppliedSecret;
    if (secret !== undefined) {
        secret = validateSecret(secret);
    }
    else if ((0, exports.kindStampsMessageSecret)(kind, secureMetaServiceLabel)) {
        secret = new Uint8Array((0, node_crypto_1.randomBytes)(32));
    }
    const protoBytes = (0, message_proto_js_1.buildMessageProto)(effective, {
        ...(secret !== undefined ? { messageSecret: secret } : {}),
        ...(viewOnce !== undefined ? { viewOnce } : {}),
        ...(aiLabel !== undefined ? { aiLabel: aiLabel } : {}),
        ...(ephemeral !== undefined ? { ephemeral: ephemeral } : {})
    });
    const result = { protoBytes, requiresBiz };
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
    if (!options || typeof options !== 'object') {
        throw new errors_js_1.KernelError('content/invalid-options', 'relayOutgoing options must be an object when supplied', {
            received: options === null ? 'null' : typeof options
        });
    }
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
    // The ephemeral wrapper is envelope, like the view-once wrapper
    // (HB-697 addendum 1): a relayed disappearing-chat message keeps
    // its wrapper instead of throwing in the parser or silently
    // losing the disappearing semantics on the rebuild.
    const ephemeral = options.ephemeral ?? parsed.ephemeral;
    if (ephemeral !== undefined) {
        merged.ephemeral = ephemeral;
    }
    const secureMetaServiceLabel = options.secureMetaServiceLabel;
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
    merged.legacyInteractive = options.legacyInteractive ?? true;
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
    // HB-929: a null/undefined/non-record inner media value derefed
    // into a raw TypeError. An unreadable shape carries no spoiler
    // mark, so it answers false — the same tolerance
    // withMediaSpoiler shows the same shape (it spreads it into an
    // empty record instead of throwing).
    if (!isRecord(inner)) {
        return false;
    }
    return inner['spoiler'] === true;
};
exports.mediaSpoilerOf = mediaSpoilerOf;
/**
 * Mark a content value as a group status (D-2387-A): returns a NEW
 * content object whose input carries `groupStatus: true` — the
 * object-level form of the recorded `contextInfo.isGroupStatus`
 * flag stamped on the inner message of a group send. The flag's
 * byte encoding is PARTIAL (its context field number is recorded
 * nowhere), so a marked value that reaches the byte builder is
 * refused there by name rather than silently unmarked (see
 * spec/content-catalog.md D-2387-A).
 */
const withGroupStatus = (content) => {
    const kind = (0, message_proto_js_1.contentKindOf)(content);
    const inner = content[kind];
    if (!isRecord(inner)) {
        throw new errors_js_1.KernelError('content/invalid-group-status', `the group status flag needs a content input object, not "${kind}" with a non-object value`, { kind });
    }
    return { [kind]: { ...inner, groupStatus: true } };
};
exports.withGroupStatus = withGroupStatus;
/** True when a content value carries the group status mark (D-2387-A). */
const groupStatusOf = (content) => {
    const kind = (0, message_proto_js_1.contentKindOf)(content);
    const inner = content[kind];
    if (!isRecord(inner)) {
        return false;
    }
    return inner['groupStatus'] === true;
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
    if (!options || typeof options !== 'object') {
        throw new errors_js_1.KernelError('content/invalid-options', 'assertAddressable options must be an object when supplied', {
            received: options === null ? 'null' : typeof options
        });
    }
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
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const stripMentionDevice = (jid) => {
    const parsed = (0, jid_js_1.parseJid)(jid);
    if (parsed === undefined) {
        return jid;
    }
    return `${parsed.user}@${parsed.server}`;
};
/** Text fields per kind whose @digits are aligned with the mention list; kinds absent here carry mentions only. */
const MENTION_TEXT_FIELDS = {
    extendedText: ['text'],
    image: ['caption'],
    video: ['caption'],
    audio: ['caption'],
    document: ['caption'],
    sticker: ['caption'],
    interactive: ['bodyText', 'headerTitle'],
    buttons: ['contentText'],
    list: ['description', 'title'],
    a2ui: ['text']
};
const reqIdentity = (identity) => {
    const candidate = identity;
    if (typeof identity !== 'object' ||
        identity === null ||
        typeof candidate.pnFor !== 'function' ||
        typeof candidate.lidFor !== 'function') {
        throw new errors_js_1.KernelError('content/invalid-identity', 'mention reconciliation needs an identity map exposing pnFor/lidFor');
    }
    return identity;
};
const reqMentionFormat = (format) => {
    if (format !== 'pn' && format !== 'lid' && format !== 'keep') {
        throw new errors_js_1.KernelError('content/invalid-mention-format', `mention format must be "pn", "lid" or "keep", got ${String(format)}`, {
            format: String(format)
        });
    }
    return format;
};
const reconcileOnce = (content, identity, format, depth = 0) => {
    if (format === 'keep') {
        return { content, incomplete: false };
    }
    const kind = (0, message_proto_js_1.contentKindOf)(content);
    if (kind === 'forward') {
        if (depth >= MAX_MENTION_RECONCILE_DEPTH) {
            return { content, incomplete: false };
        }
        const forward = content['forward'];
        if (!isRecord(forward) || !isRecord(forward['content'])) {
            return { content, incomplete: false };
        }
        const inner = reconcileOnce(forward['content'], identity, format, depth + 1);
        if (inner.content === forward['content']) {
            return { content, incomplete: inner.incomplete };
        }
        const rebuilt = {
            forward: {
                content: inner.content,
                ...(typeof forward['score'] === 'number' ? { score: forward['score'] } : {})
            }
        };
        return { content: rebuilt, incomplete: inner.incomplete };
    }
    const inner = content[kind];
    if (!isRecord(inner)) {
        return { content, incomplete: false };
    }
    const mentionsRaw = inner['mentions'];
    // HB-982 addendum 21: snapshot at most cap+1 entries, one read
    // each, before any whole-list scan — every/filter over a
    // 100,000-entry getter-backed list read every element (three
    // times over, with the persons loop) before the encoder's
    // 256 cap refused it. Past the cap the refusal is the
    // encoder's own structured error; buildOutgoing stays
    // fail-open and the encoder then refuses the same list.
    let mentionsSnapshot;
    if (Array.isArray(mentionsRaw)) {
        mentionsSnapshot = [];
        const count = Math.min(mentionsRaw.length, MAX_RECONCILE_MENTIONS + 1);
        for (let index = 0; index < count; index += 1) {
            mentionsSnapshot.push(mentionsRaw[index]);
        }
        if (mentionsSnapshot.length > MAX_RECONCILE_MENTIONS) {
            throw new errors_js_1.KernelError('content/invalid-mentions', `mentions carries at most ${MAX_RECONCILE_MENTIONS} entries`, { what: 'mentions', count: mentionsSnapshot.length });
        }
    }
    const mentionsClean = mentionsRaw === undefined ||
        (mentionsSnapshot !== undefined && mentionsSnapshot.every((entry) => typeof entry === 'string'));
    const explicit = mentionsSnapshot === undefined
        ? []
        : mentionsSnapshot.filter((entry) => typeof entry === 'string');
    const textFields = MENTION_TEXT_FIELDS[kind] ?? [];
    const foundDigits = [];
    for (const field of textFields) {
        const text = inner[field];
        if (typeof text === 'string') {
            for (const hit of text.matchAll(MENTION_TEXT_PATTERN)) {
                const digits = hit[1];
                if (digits !== undefined) {
                    foundDigits.push(digits);
                }
            }
        }
    }
    if (explicit.length === 0 && foundDigits.length === 0) {
        return { content, incomplete: false };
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
            const pn = identity.pnFor(jid);
            if (pn !== undefined) {
                person.pn = pn;
            }
        }
        else if (parsed.server === 's.whatsapp.net' || parsed.server === 'hosted') {
            person.pn = jid;
            const lid = identity.lidFor(jid);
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
    for (const digits of new Set(foundDigits)) {
        if (explicitUsers.has(digits)) {
            continue;
        }
        const lidGuess = `${digits}@lid`;
        const pnGuess = `${digits}@s.whatsapp.net`;
        const knownPn = identity.pnFor(lidGuess);
        const knownLid = identity.lidFor(pnGuess);
        if (knownPn !== undefined) {
            const person = addPerson(lidGuess);
            person.lid = lidGuess;
            person.pn = knownPn;
            noteIncomplete(person);
            extras.push(person);
        }
        else if (knownLid !== undefined) {
            const person = addPerson(pnGuess);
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
            const person = addPerson(guess);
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
    let changed = false;
    const newInner = { ...inner };
    for (const field of textFields) {
        const text = inner[field];
        if (typeof text !== 'string') {
            continue;
        }
        const rewritten = text.replace(MENTION_TEXT_PATTERN, (whole, digits) => {
            const mapped = digitMap.get(digits);
            return mapped !== undefined && mapped !== digits ? `@${mapped}` : whole;
        });
        if (rewritten !== text) {
            newInner[field] = rewritten;
            changed = true;
        }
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
        const originalList = mentionsSnapshot ?? [];
        if (deduped.length !== originalList.length || deduped.some((value, index) => value !== originalList[index])) {
            newInner['mentions'] = deduped;
            changed = true;
        }
    }
    if (!changed) {
        return { content, incomplete };
    }
    // The kind key was validated by contentKindOf above, and the rebuilt
    // inner record is re-validated by the encoder; the computed key needs
    // the double cast because no static union member matches it.
    return { content: { [kind]: newInner }, incomplete };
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
        if (!options || typeof options !== 'object') {
            throw new errors_js_1.ConfigError('invalid-mention-reconciler', 'MentionReconciler needs an options object with an identity map');
        }
        // Snapshot each option once: a getter-backed options object
        // must not validate one refresh callback and store another.
        const identity = options.identity;
        const refreshGroupParticipants = options.refreshGroupParticipants;
        const now = options.now;
        this.identity = reqIdentity(identity);
        if (refreshGroupParticipants !== undefined && typeof refreshGroupParticipants !== 'function') {
            throw new errors_js_1.ConfigError('invalid-mention-reconciler', 'refreshGroupParticipants must be a function when present');
        }
        if (now !== undefined && typeof now !== 'function') {
            throw new errors_js_1.ConfigError('invalid-mention-reconciler', 'now must be a function when present');
        }
        if (refreshGroupParticipants !== undefined) {
            this.refreshGroupParticipants = refreshGroupParticipants;
        }
        this.now = now ?? Date.now;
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
        return Number.isFinite(value) ? value : Date.now();
    }
    /** Drops the refresh throttle table; further reconcile() calls are refused. */
    dispose() {
        this.lastRefresh.clear();
        this.disposedFlag = true;
    }
}
exports.MentionReconciler = MentionReconciler;
//# sourceMappingURL=content.js.map