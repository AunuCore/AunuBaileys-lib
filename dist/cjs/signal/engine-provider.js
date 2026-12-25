"use strict";
// Engine-backed SignalProvider (L3).
//
// A real signal engine (GPL-3.0, see NOTICE) is connected behind the
// SignalProvider contract through the narrow typings in engine-api.ts.
// Every engine error is wrapped in a structured SignalError before it
// can cross this boundary — raw dependency errors never leak.
//
// The installed engine covers identity, pre-keys and the 1:1 double
// ratchet, but ships no group sender-key API at all. The group half of
// the contract is therefore implemented in this file on top of the
// engine's own curve/crypto primitives, following the sender-key
// design: a per-sender symmetric chain (message key = HMAC(chain,0x01),
// next chain = HMAC(chain,0x02)), AES-256-CBC under keys derived from
// the message key, and a curve signature over header+ciphertext from
// the sender's signing key. Distribution messages and group ciphertext
// framing are this layer's own JSON envelope (version field `v: 1`).
Object.defineProperty(exports, "__esModule", { value: true });
exports.EngineSignalProvider = exports.parsePeerId = void 0;
const node_async_hooks_1 = require("node:async_hooks");
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const stored_json_js_1 = require("../kernel/stored-json.js");
const thenable_js_1 = require("../kernel/thenable.js");
const engine_api_js_1 = require("./engine-api.js");
const memory_store_js_1 = require("./memory-store.js");
const signal_store_js_1 = require("./signal-store.js");
const MAX_REGISTRATION_ID = 0x3fff;
const MAX_KEY_ID = 0x7fffffff;
const MAX_PRE_KEY_COUNT = 1_000;
const INITIAL_SIGNED_PRE_KEY_ID = 1;
const INITIAL_PRE_KEY_START_ID = 1;
const INITIAL_PRE_KEY_COUNT = 30;
const MAX_GROUP_ID_LENGTH = 256;
const MAX_SKIPPED_MESSAGE_KEYS = 200;
/** Enumeration caps mirroring the bundled store (HB-982 addendum 6). */
const MAX_PRE_KEY_ID_ENUMERATION = 10_000;
/** HB-974 addendum 82: the epoch-ms domain ceiling (year 2100) every stamp in the tree takes. */
const MAX_EPOCH_MS = 4_102_444_800_000;
/** HB-795 addendum 113: examined cap for the message-secret id enumeration, mirroring the bundled store's secret cap. */
const MAX_MESSAGE_SECRET_ID_ENUMERATION = 10_000;
/** HB-795 addendum 113: entry-key length ceiling for message-secret ids, mirroring the bundled stores. */
const MAX_MESSAGE_SECRET_ID_LENGTH = 1024;
const MAX_SIGNED_PRE_KEY_ID_ENUMERATION = 1_000;
/**
 * HB-982 addendum 23: a distribution envelope is fixed-size material
 * (~163 bytes on the wire); 4_096 matches the bundled store's
 * snapshot cap and bounds the copy + JSON.parse a peer-supplied
 * envelope may demand. The identity-bound sweep enumerations get
 * the same 10_000 ceiling the pre-key enumerations already carry.
 */
const MAX_DISTRIBUTION_ENVELOPE_BYTES = 4_096;
const MAX_SWEEP_ENUMERATION = 10_000;
/**
 * HB-982 addendum 72: hard ceiling on raw elements scanned per
 * sweep pass. The examined budget above counts only entries
 * that pass the basic filter (invalid entries never leave the
 * enumeration, so counting them starved every valid entry
 * behind them); this raw cap keeps a lying iterator bounded
 * without reintroducing that starvation for any plausible
 * enumeration.
 */
const MAX_SWEEP_RAW_SCAN = 1_000_000;
/** HB-982 addendum 72: pre-parse ceiling for stored session text, aligned with peerSessionInfo (addendum 29). */
const MAX_SESSION_RECORD_TEXT_LENGTH = 8 * 1024 * 1024;
/** Load-side session-record budgets (HB-1025 addendum 2). */
const MAX_SESSION_ENTRIES_PER_RECORD = 128;
const MAX_CHAINS_PER_SESSION_ENTRY = 256;
const MAX_MESSAGE_KEYS_PER_CHAIN_LOAD = 2_000;
const MAX_CHAIN_JUMP = 1_000;
/**
 * Stepping budget for verifying a same-chain distribution that
 * lands ahead of the stored chain (HB-1048): up to this many
 * chain steps the re-delivery is verified by stepping the
 * stored chain forward and comparing chain keys, exactly like
 * an in-window re-delivery; past it the distribution is
 * accepted as an unverified resync instead of being refused,
 * because a receiver more than one jump window behind could
 * otherwise never heal. The budget bounds the verification
 * work per distribution; it never refuses the resync itself.
 */
const MAX_DISTRIBUTION_RESYNC_STEPS = 100_000;
/**
 * HB-1048 addendum 3: chain-key mismatch refusals remembered
 * per (group, sender) state key. The verification walk is
 * budgeted per distribution, but a refused fork distribution
 * was re-walked in full on every redelivery — one stanza
 * shape could burn the whole stepping budget repeatedly
 * with no repetition bound (invariant A). Eight refusals per
 * state key cover the plausible fork shapes a sender can
 * redeliver; the memo key also names the stored chain the
 * refusal was proven against, so a chain that has since
 * advanced is re-verified, never answered from a stale memo.
 */
// HB-1048 addendum 11 (fix1576): the per-state-key slot
// counts are sized against cycling, not just repetition —
// with 8 slots, nine distinct refused targets evicted the
// first from both the refusal memo and the walk cache, so
// a peer cycling nine fork shapes re-walked the full
// chain on every lap (the addendum-10 ladder resume only
// bounded the tail of that re-walk). Refusal entries are
// short strings, so 64 slots cost little; walk results
// keep 32. The 1_000 state-key budget above still bounds
// the total, and the ladder resume still bounds any
// re-walk past the slots.
const MAX_DISTRIBUTION_REFUSALS_PER_STATE_KEY = 64;
/**
 * HB-1090 addendum 4: cross-session budget for the pre-check's
 * fresh-chain trial decryptions, in MAC steps (one DH counts
 * 100). One trial at counter 1999 costs ~2100 steps; the cap
 * admits roughly three full trials per stanza — the open
 * session plus the most recent archived lineages — instead
 * of one per stored session (up to 128).
 */
const MAX_FRESH_CHAIN_TRIAL_STEPS = 6_400;
/** HB-1048 addendum 3: state keys holding refusal memos, the sibling 1_000-key budget. */
const MAX_DISTRIBUTION_REFUSAL_STATE_KEYS = 1_000;
/** fix1323: verification-walk results remembered per state key (one per stored-chain/target-iteration pair). */
const MAX_DISTRIBUTION_WALKS_PER_STATE_KEY = 32;
/** fix1324: duplicate-slot sync walk checkpoints remembered across all copy chains. */
const MAX_SENDER_KEY_SYNC_WALKS = 1_000;
/** Per-group holder snapshot cap (HB-1044 addendum 1), aligned with the messaging layer's distribution-record bound. */
const MAX_GROUP_HOLDERS = 1_024;
/**
 * How many receiving chains one stored 1:1 session entry may hold
 * (HB-1025). Every direction switch is a ratchet step that adds a
 * receiving chain, and the engine only closes the previous one
 * (its key material is deleted) without ever removing it, so an
 * alternating conversation grew the stored record by ~105 bytes
 * per round forever — loaded, shape-checked and re-serialised
 * whole on every message, until the auth-state value cap refused
 * the save outright. Sixty-four direction switches is far beyond
 * any plausible redelivery lag for a delayed message, while the
 * retained chains cost only a few kilobytes per peer record.
 * Chains that can still decrypt something — the current receiving
 * chain and any chain holding skipped message keys — are kept
 * ahead of empty closed chains inside this budget (see
 * pruneSerializedReceivingChains), so the cap bounds the record
 * without shortening the delayed-message window that matters.
 */
const MAX_RECEIVING_CHAINS_PER_SESSION = 64;
/**
 * How many replaced sender-key ids are remembered per
 * (group, sender) state key (HB-695 addendum 3): the retired list
 * is the only thing standing between a delayed backlog
 * distribution and a rollback onto an abandoned chain, so it must
 * outlast any plausible rotation burst — a sender reinstalling
 * nine times in a row already overflowed the original eight, and
 * the ninth rotation forgot the first id permanently, in memory
 * AND in the persisted slot. Sixty-four stays small next to the
 * 1_000 state-key budget of the maps holding the lists, so the
 * total footprint stays bounded (invariant A).
 */
const MAX_RETIRED_SENDER_KEY_IDS = 64;
/** HB-627 addendum 9: prune tombstones retained per session address (one per pruned chain, newest last). */
const MAX_PRUNE_TOMBSTONES_PER_ADDRESS = 64;
/**
 * HB-1059: operations (running + queued) one serial chain
 * may hold. Each queued operation pins its caller's
 * snapshots, so an unbounded queue is unbounded memory
 * behind one slow store; past the cap a new operation is
 * refused with lock-timeout instead of queueing.
 */
const MAX_OP_CHAIN_DEPTH = 64;
/**
 * Bound on one serialised signal operation and on the identity
 * bootstrap (HB-577): the same 30s default the per-chat locks and
 * the handshake use elsewhere in this tree. A host store call that
 * never settles must surface as `signal/lock-timeout`, not wedge a
 * chain (or the whole provider, via the bootstrap memo) forever.
 */
const DEFAULT_OPERATION_TIMEOUT_MS = 30_000;
/** Largest delay a platform timer accepts without overflowing to ~1ms. */
const MAX_TIMER_MS = 2_147_483_647;
/**
 * fix2143-fix2146 / fix2173-fix2176 / fix2178: the one
 * definitive-refusal predicate every judged store answer is
 * assessed by — acknowledged === false, or a non-empty error
 * field beside whatever lawful material the answer carries.
 * It applies to records, arrays and byte arrays alike: the
 * store declaring its own read failed is the same verdict in
 * every container shape, and lawful stored material carries
 * neither field. A throwing field getter proves nothing and
 * is guarded, exactly as the record judgement always did.
 * fix2275 (HB-695 addendum 23): the errors spelling joins
 * the judgement under the same empty domain — the deep
 * sender-key arms carrying it still encrypted. fix2269
 * (HB-975 addendum 97): a callable carrying a definitive
 * field is judged too — a host hook is material like any
 * other, and typeof alone let it through.
 */
const hasDefinitiveRefusalFields = (value) => {
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
        return false;
    }
    try {
        const record = value;
        const error = record.error;
        const errors = record.errors;
        return (record.acknowledged === false ||
            (error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0)) ||
            (errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '' && !(Array.isArray(errors) && errors.length === 0)));
    }
    catch {
        return false;
    }
};
const adoptSignalStore = (store, pinned) => {
    if (store === null || (typeof store !== 'object' && typeof store !== 'function')) {
        return store;
    }
    const callSlot = (slot, read, invoke, write = false, refuseFalseNullCode, strictLoadAnswer = false, definitiveRecordRefusal = false) => {
        let fn;
        try {
            fn = read();
        }
        catch (err) {
            return Promise.reject(err);
        }
        if (typeof fn !== 'function') {
            return Promise.reject(new errors_js_1.SignalError('store-failed', `the store's ${slot} surface is no longer callable`, { slot }));
        }
        try {
            const rawAnswer = invoke(fn);
            // fix2587-fix2597 (HB-1015 addenda 171-173, HB-660
            // addenda 22-24, HB-625 addenda 49-50, HB-795
            // addendum 170, HB-913 addendum 11, HB-695 addendum
            // 27): the container verdict is taken BEFORE
            // adoption, not read off the container after
            // settlement — a definitive thenable whose then()
            // strips its own error/errors/acknowledged field
            // before fulfilling presented a clean container to
            // the post-settlement read, so identity, pre-key,
            // signed-pre-key, session, peer-identity,
            // enumeration, high-water, message-secret, removal
            // and retired-id answers the store declared failed
            // were trusted as durable/lawful. The snapshot is
            // the verdict; empty definitive fields stay lawful
            // under the same predicate.
            const judged = definitiveRecordRefusal || write || refuseFalseNullCode !== undefined;
            const containerDefinitive = judged && hasDefinitiveRefusalFields(rawAnswer);
            const adopted = (0, thenable_js_1.adoptThenable)(rawAnswer);
            if (!write && refuseFalseNullCode === undefined) {
                return adopted;
            }
            // HB-1015 addenda 50-56 (fix1851-fix1857): a write
            // slot answering false/null — synchronously or on
            // settlement — is the host store's definitive "not
            // written / not removed" verdict. It used to
            // resolve as stored on every write surface riding
            // this wrapper (identity, pre-keys, sessions, peer
            // identity pins, sender-key state, removals), so
            // records silently never landed. It rejects like a
            // throw, into each caller's structured wrapping;
            // a void or object ack stays lawful.
            // HB-1015 addenda 63-66 (fix1896-fix1899): the four
            // identity-material load slots (loadIdentity,
            // loadSignedPreKey, loadPreKey, loadSenderKeyState)
            // share the refusal: their absent answer is
            // undefined, so a false/null answer is malformed —
            // it used to read as absent and the provider minted
            // a replacement identity / signed pre-key / sender
            // chain over the stored one (or misdiagnosed a
            // stored one-time pre-key as missing). It rejects
            // like a throw, into each caller's structured
            // wrapping; undefined stays absent. Other read
            // slots keep their lawful null/false answers.
            // HB-1015 addendum 88 (fix1989): the write judgement
            // covers every primitive/array ack, not only
            // false/null — a store answering 0, '', 'ERR', true,
            // NaN or [] without writing read as written on all
            // sixteen write slots. Only a void or non-array
            // object ack is lawful, exactly as the comment above
            // always stated.
            // HB-1015 addendum 93 (fix2010): the four
            // identity-material load slots take the same strict
            // shape — undefined (absent) or a non-array object
            // record. A falsy primitive (0, '', NaN) used to fall
            // into the absent branch and mint a replacement over
            // the stored record, the loss addenda 63-66 closed
            // for false/null.
            // HB-1015 addendum 82 / HB-1044 addendum 19 /
            // HB-695 addendum 19 / HB-627 addendum 39
            // (fix1946-fix1949): the registration-id, group
            // holders, retired-ids and prune-tombstone loads
            // refuse false/null only. Their absent answer is
            // undefined, so false/null is a definitive refusal,
            // not a corrupt stored value — it used to take the
            // corrupt-slot heal (re-mint, chain rotation,
            // heal-overwrite) over the stored record. Other
            // out-of-domain answers keep that heal, which is
            // what it exists for.
            return adopted.then((ack) => {
                const answer = ack;
                let answerIsArray = false;
                try {
                    answerIsArray = Array.isArray(answer);
                }
                catch {
                    answerIsArray = false;
                }
                const lawfulObject = typeof answer === 'object' && answer !== null && !answerIsArray;
                // fix2107 (HB-1015 addendum 108) / fix2108
                // (HB-1015 addendum 109) / fix2109 (HB-1044
                // addendum 22) / fix2110 (HB-660 addendum 17) /
                // fix2111 (HB-660 addendum 18): the definitive
                // record judgement below covers every judged
                // slot, not only the opt-in one — a write ack
                // in record form read as written (pre-keys
                // handed out over private keys that never
                // landed), a registration-id / group-holders
                // load in record form took the corrupt heal
                // over the stored record, and loadSession /
                // loadPeerIdentity (now judged below) read a
                // definitive failed read, false/null included,
                // as corrupt-session / corrupt-peer-identity
                // instead of store-failed. Lawful stored
                // records carry neither definitive field, and
                // other out-of-domain answers keep their heal /
                // corrupt verdicts.
                // fix2112 (HB-625 addendum 26): the pre-key
                // high-water load also refuses a definitive
                // record answer (acknowledged === false, or a
                // non-empty error field) — it used to fall into
                // the corrupt-mark verdict and lock pre-key
                // replenishment as if the stored mark were
                // corrupt, instead of the store-failed verdict
                // a refused read takes. A throwing field
                // getter proves nothing and is guarded.
                // fix2173 (HB-625 addendum 29) / fix2174
                // (HB-695 addendum 20) / fix2178 (HB-913
                // addendum 10): the judgement covers array
                // answers too — a lawful enumeration carrying
                // a definitive field was trusted as the store
                // inventory (bootstrap, rotation, the retired
                // set, the identity sweep and the secret
                // purge all acted on a read the store
                // declared failed), because arrays are not
                // lawfulObjects and skipped the record arm.
                // fix2515-fix2524 (HB-1015 addenda 152-156,
                // HB-625 addendum 48, HB-660 addendum 21,
                // HB-695 addendum 26, HB-1044 addendum 26,
                // HB-795 addendum 169): the judgement also
                // covers the answer's Promise container — a
                // lawful identity / registration id /
                // enumeration / signed pre-key / session /
                // sender-key state / holders snapshot / id
                // list, or a write ack, inside a Promise
                // carrying a definitive field was trusted,
                // because only the settled answer was judged
                // and adoption discards the container. The
                // store declaring its own call failed is the
                // same verdict on the container as on the
                // record or array inside it; every judged
                // slot riding this wrapper takes it, and a
                // plain container with empty definitive
                // fields stays lawful.
                const definitiveRecord = judged && (((lawfulObject || answerIsArray) && hasDefinitiveRefusalFields(answer)) || containerDefinitive);
                const refused = definitiveRecord || (write || strictLoadAnswer ? !(answer === undefined || lawfulObject) : answer === false || answer === null);
                if (refused) {
                    throw new errors_js_1.SignalError(refuseFalseNullCode ?? 'store-failed', write ? `the store's ${slot} write was refused` : `the store's ${slot} answer was refused`, { slot });
                }
                return ack;
            });
        }
        catch (err) {
            return Promise.reject(err);
        }
    };
    // HB-975 addendum 53: the required slots ride the same
    // guarded live read as the optional ones — a slot getter
    // that answered a function to the constructor's validation
    // read and throws (or stops being callable) afterwards must
    // surface as a rejected promise the callers' structured
    // wrapping handles, never a raw synchronous throw.
    return {
        loadIdentity: () => callSlot('loadIdentity', () => store.loadIdentity, (fn) => fn.call(store), false, 'identity-failed', true),
        saveIdentity: (identity) => callSlot('saveIdentity', () => store.saveIdentity, (fn) => fn.call(store, identity), true),
        loadRegistrationId: () => callSlot('loadRegistrationId', () => store.loadRegistrationId, (fn) => fn.call(store), false, 'identity-failed'),
        saveRegistrationId: (registrationId) => callSlot('saveRegistrationId', () => store.saveRegistrationId, (fn) => fn.call(store, registrationId), true),
        loadPreKey: (keyId) => callSlot('loadPreKey', () => store.loadPreKey, (fn) => fn.call(store, keyId), false, 'store-failed', true),
        savePreKey: (record) => callSlot('savePreKey', () => store.savePreKey, (fn) => fn.call(store, record), true),
        removePreKey: (keyId) => callSlot('removePreKey', () => store.removePreKey, (fn) => fn.call(store, keyId), true),
        // fix2143 (HB-625 addendum 27): judged like the other
        // refusal loads — false/null and definitive answers
        // (record or array, fix2173) refuse store-failed; a
        // lawful id array stays lawful and other shapes keep
        // corrupt-pre-key.
        preKeyIds: () => callSlot('preKeyIds', () => store.preKeyIds, (fn) => fn.call(store), false, 'store-failed'),
        loadSignedPreKey: (keyId) => callSlot('loadSignedPreKey', () => store.loadSignedPreKey, (fn) => fn.call(store, keyId), false, 'store-failed', true),
        saveSignedPreKey: (record) => callSlot('saveSignedPreKey', () => store.saveSignedPreKey, (fn) => fn.call(store, record), true),
        // fix2110 (HB-660 addendum 17): judged like the other
        // refusal loads — false/null and definitive records
        // refuse store-failed; a stored string / undefined
        // stays lawful and other shapes keep corrupt-session.
        loadSession: (address) => callSlot('loadSession', () => store.loadSession, (fn) => fn.call(store, address), false, 'store-failed'),
        saveSession: (address, serialized) => callSlot('saveSession', () => store.saveSession, (fn) => fn.call(store, address, serialized), true),
        // fix2111 (HB-660 addendum 18): judged like the other
        // refusal loads — false/null and definitive records
        // refuse store-failed; stored pin bytes / undefined
        // stay lawful, other shapes keep corrupt-peer-identity.
        loadPeerIdentity: (identifier) => callSlot('loadPeerIdentity', () => store.loadPeerIdentity, (fn) => fn.call(store, identifier), false, 'store-failed'),
        savePeerIdentity: (identifier, identityKey) => callSlot('savePeerIdentity', () => store.savePeerIdentity, (fn) => fn.call(store, identifier, identityKey), true),
        loadSenderKeyState: (stateKey) => callSlot('loadSenderKeyState', () => store.loadSenderKeyState, (fn) => fn.call(store, stateKey), false, 'store-failed', true),
        saveSenderKeyState: (stateKey, state) => callSlot('saveSenderKeyState', () => store.saveSenderKeyState, (fn) => fn.call(store, stateKey, state), true),
        ...(typeof pinned.signedPreKeyIds === 'function'
            // fix2144 (HB-625 addendum 28): judged like preKeyIds
            // (fix2143) — a definitive enumeration refuses
            // store-failed, not corrupt-signed-pre-key.
            ? { signedPreKeyIds: () => callSlot('signedPreKeyIds', () => pinned.signedPreKeyIds, (fn) => fn.call(store), false, 'store-failed') }
            : {}),
        ...(typeof pinned.sessionAddresses === 'function'
            // fix2178 (HB-913 addendum 10): judged like the other
            // enumerations — a definitive answer refuses
            // store-failed on the sweep seam, so no session is
            // removed on a list the store declared failed.
            ? { sessionAddresses: () => callSlot('sessionAddresses', () => pinned.sessionAddresses, (fn) => fn.call(store), false, 'store-failed') }
            : {}),
        ...(typeof pinned.peerIdentityIds === 'function'
            // fix2178 (HB-913 addendum 10): judged like
            // sessionAddresses — a definitive pin enumeration
            // refuses store-failed and removes no pin.
            ? { peerIdentityIds: () => callSlot('peerIdentityIds', () => pinned.peerIdentityIds, (fn) => fn.call(store), false, 'store-failed') }
            : {}),
        ...(typeof pinned.removeSession === 'function'
            ? { removeSession: (address) => callSlot('removeSession', () => pinned.removeSession, (fn) => fn.call(store, address), true) }
            : {}),
        ...(typeof pinned.removePeerIdentity === 'function'
            ? { removePeerIdentity: (identifier) => callSlot('removePeerIdentity', () => pinned.removePeerIdentity, (fn) => fn.call(store, identifier), true) }
            : {}),
        ...(typeof pinned.loadPreKeyHighWater === 'function'
            ? { loadPreKeyHighWater: () => callSlot('loadPreKeyHighWater', () => pinned.loadPreKeyHighWater, (fn) => fn.call(store), false, 'store-failed', false, true) }
            : {}),
        ...(typeof pinned.savePreKeyHighWater === 'function'
            ? { savePreKeyHighWater: (mark) => callSlot('savePreKeyHighWater', () => pinned.savePreKeyHighWater, (fn) => fn.call(store, mark), true) }
            : {}),
        ...(typeof pinned.loadRetiredSenderKeyIds === 'function'
            // fix2174 (HB-695 addendum 20): the array arm of the
            // definitive judgement covers this slot too — a
            // retired-id list carrying a definitive field
            // refuses store-failed, never distribution-stale.
            ? { loadRetiredSenderKeyIds: (stateKey) => callSlot('loadRetiredSenderKeyIds', () => pinned.loadRetiredSenderKeyIds, (fn) => fn.call(store, stateKey), false, 'store-failed') }
            : {}),
        ...(typeof pinned.saveRetiredSenderKeyIds === 'function'
            ? { saveRetiredSenderKeyIds: (stateKey, keyIds) => callSlot('saveRetiredSenderKeyIds', () => pinned.saveRetiredSenderKeyIds, (fn) => fn.call(store, stateKey, keyIds), true) }
            : {}),
        ...(typeof pinned.loadGroupSenderKeyHolders === 'function'
            ? { loadGroupSenderKeyHolders: (groupId) => callSlot('loadGroupSenderKeyHolders', () => pinned.loadGroupSenderKeyHolders, (fn) => fn.call(store, groupId), false, 'store-failed') }
            : {}),
        ...(typeof pinned.saveGroupSenderKeyHolders === 'function'
            ? { saveGroupSenderKeyHolders: (groupId, holders) => callSlot('saveGroupSenderKeyHolders', () => pinned.saveGroupSenderKeyHolders, (fn) => fn.call(store, groupId, holders), true) }
            : {}),
        ...(typeof pinned.loadSessionPruneTombstones === 'function'
            ? { loadSessionPruneTombstones: (address) => callSlot('loadSessionPruneTombstones', () => pinned.loadSessionPruneTombstones, (fn) => fn.call(store, address), false, 'store-failed') }
            : {}),
        ...(typeof pinned.saveSessionPruneTombstones === 'function'
            ? { saveSessionPruneTombstones: (address, tombstones) => callSlot('saveSessionPruneTombstones', () => pinned.saveSessionPruneTombstones, (fn) => fn.call(store, address, tombstones), true) }
            : {}),
        // HB-975 addendum 87: senderKeyStateKeys rides the
        // pinned optional slots like its siblings — adoption
        // used to drop it, so the constructor never judged
        // a misconfigured slot and the adopted store lost
        // the enumeration the migration emptiness proof
        // reads through the raw store.
        ...(typeof pinned.senderKeyStateKeys === 'function'
            // fix2173 (HB-625 addendum 29): judged like the other
            // enumerations — a definitive key list refuses
            // store-failed instead of reading as the inventory.
            ? { senderKeyStateKeys: () => callSlot('senderKeyStateKeys', () => pinned.senderKeyStateKeys, (fn) => fn.call(store), false, 'store-failed') }
            : {}),
        // HB-795 addendum 93: the message-secret slot and
        // the ids-only enumeration ride the pinned
        // optional slots like their siblings.
        ...(typeof pinned.saveMessageSecret === 'function'
            // HB-795 addendum 107: forward the expiry too —
            // the wrapper used to drop the fourth argument,
            // so even a store that enforces expiry retained
            // the secret past it.
            ? { saveMessageSecret: (chatId, messageId, secret, expiresAtMs) => callSlot('saveMessageSecret', () => pinned.saveMessageSecret, (fn) => fn.call(store, chatId, messageId, secret, expiresAtMs), true) }
            : {}),
        ...(typeof pinned.loadMessageSecret === 'function'
            // fix2145 (HB-795 addendum 147): judged like the other
            // refusal loads — false/null and definitive answers
            // refuse store-failed; undefined stays absent and a
            // malformed secret keeps corrupt-message-secret.
            ? { loadMessageSecret: (chatId, messageId) => callSlot('loadMessageSecret', () => pinned.loadMessageSecret, (fn) => fn.call(store, chatId, messageId), false, 'store-failed') }
            : {}),
        ...(typeof pinned.removeMessageSecret === 'function'
            ? { removeMessageSecret: (chatId, messageId) => callSlot('removeMessageSecret', () => pinned.removeMessageSecret, (fn) => fn.call(store, chatId, messageId), true) }
            : {}),
        ...(typeof pinned.listIds === 'function'
            // fix2146 (HB-795 addendum 148): judged like the other
            // enumerations — a definitive id list refuses
            // store-failed, not corrupt-message-secret, and the
            // purge removes nothing on it (fix2173).
            ? { listIds: (type) => callSlot('listIds', () => pinned.listIds, (fn) => fn.call(store, type), false, 'store-failed') }
            : {})
    };
};
// HB-1004 addendum 165: both predicates must survive a revoked
// Proxy — `Array.isArray` and `instanceof` run the proxy's
// getPrototypeOf trap, which throws a raw TypeError once the
// proxy is revoked. A value that cannot even answer its own
// shape is simply not the shape: false here lets every caller's
// structured refusal speak instead of the raw throw.
const isRecord = (value) => {
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    catch {
        return false;
    }
};
const isBytes = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
// fix2452 (HB-660 addendum 19) / fix2453 (addendum 20): a
// lawful stored session entry whose nested records — the
// entry itself, indexInfo, currentRatchet, its
// ephemeralKeyPair, pendingPreKey, each chain entry and its
// chainKey record — carried a definitive field still
// encrypted, decrypted and answered peerSessionInfo,
// because deserialisation drops the foreign field before
// the shape guard reads the record. Judged on the parsed
// stored spelling, mirroring the save boundary (fix2385);
// an unreadable nested shape keeps the shape guard's
// verdict, not a definitive one. The chain scan takes the
// per-entry chain budget: past it the shape guard refuses
// the record as corrupt anyway.
const sessionEntryHasDefinitiveNested = (entry) => {
    try {
        if (!isRecord(entry))
            return hasDefinitiveRefusalFields(entry);
        const ratchet = entry['currentRatchet'];
        const nested = [
            entry,
            entry['indexInfo'],
            ratchet,
            isRecord(ratchet) ? ratchet['ephemeralKeyPair'] : undefined,
            entry['pendingPreKey']
        ];
        const chains = entry['_chains'];
        if (isRecord(chains)) {
            let examinedChains = 0;
            for (const chainKeyText in chains) {
                examinedChains += 1;
                if (examinedChains > MAX_CHAINS_PER_SESSION_ENTRY)
                    break;
                const chain = chains[chainKeyText];
                nested.push(chain);
                if (isRecord(chain))
                    nested.push(chain['chainKey']);
            }
        }
        return nested.some((value) => hasDefinitiveRefusalFields(value));
    }
    catch {
        return false;
    }
};
// HB-795 addendum 113: the message-secret boundary judges its
// ids and secret itself, like every sibling provider surface —
// a host store is not asked to judge them, and a permissive one
// let a ':'-carrying chat id store a secret another chat's
// purge then deleted. The id domain mirrors the bundled
// stores' entry keys: non-empty, bounded, no whitespace or
// control characters, no lone surrogates, and no ':' (the
// composite-id separator).
const MESSAGE_SECRET_ID_FORBIDDEN = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const reqMessageSecretId = (value, what) => {
    if (typeof value !== 'string' ||
        value.length === 0 ||
        value.length > MAX_MESSAGE_SECRET_ID_LENGTH ||
        value.trim().length === 0 ||
        value.includes(':') ||
        MESSAGE_SECRET_ID_FORBIDDEN.test(value)) {
        throw new errors_js_1.SignalError('invalid-record', `${what} must be a non-empty string of at most ${MAX_MESSAGE_SECRET_ID_LENGTH} characters without ":" or whitespace/control characters`);
    }
    return value;
};
// HB-795 addendum 116 (fix1628): the secret was judged by the
// shadowable `value.length` and returned live — a 5-byte
// subclass claiming 32 was accepted and stored short (load
// then refused it as corrupt), and a post-call mutation
// reached the store through the queued save. The intrinsic
// byte length judges, and the store receives a snapshot.
// HB-795 addendum 124 (fix1727): length alone let a zero or
// erased-flash fill through as a genuine secret — publicly
// derivable material every other 32-byte key boundary in
// the tree refuses. The fill refuses here too.
const reqMessageSecretBytes = (value, what) => {
    // fix2218 (HB-795 addendum 150): lawful secret bytes
    // carrying a definitive field are material declared
    // failed, not a secret to retain.
    if (!isBytes(value) || byteLengthOf(value) !== 32 || hasDefinitiveRefusalFields(value)) {
        throw new errors_js_1.SignalError('invalid-record', `${what} must be a 32-byte Uint8Array`);
    }
    let snapshot;
    try {
        snapshot = new Uint8Array(value);
    }
    catch {
        throw new errors_js_1.SignalError('invalid-record', `${what} must be a 32-byte Uint8Array`);
    }
    if ((0, signal_store_js_1.isZeroOrErasedFillBytes)(snapshot)) {
        throw new errors_js_1.SignalError('invalid-record', `${what} must not be a zero or erased-flash fill`);
    }
    return snapshot;
};
// HB-1004 addendum 165: `err instanceof SignalError` in a catch
// block throws raw when the caught value is a revoked Proxy (a
// host store may throw one). The classification every catch
// wants is "already structured, pass it through" — a value that
// cannot answer the prototype question is not structured, so
// it takes the wrapping branch like any other host throw.
const isSignalError = (err) => {
    try {
        return err instanceof errors_js_1.SignalError;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 379 (fix1629): the err.code reads after
// isSignalError ran without the addendum-230 guard — a
// numeric code reached startsWith as a raw TypeError and a
// throwing code getter escaped raw from the classification
// sites. The code is read through this one guarded door: a
// SignalError whose code cannot be read as a string states
// no structured verdict, so it answers undefined and takes
// the raw-throw branch like any other host throw.
const signalCodeOf = (err) => {
    try {
        if (err instanceof errors_js_1.SignalError) {
            const code = err.code;
            return typeof code === 'string' ? code : undefined;
        }
    }
    catch {
        return undefined;
    }
    return undefined;
};
// HB-1004 addenda 222/229: the same revoked-proxy guard for the
// bare `Array.isArray` shape probes that still ran outside a try
// (constructors, ownPreKeyBundle, the sender-key state assert,
// the group-holders validator). A value that cannot answer
// IsArray is not an array: false lets the site's structured
// refusal speak instead of the raw TypeError.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 223: `typeof fn === 'function'` accepts a
// revoked callable proxy — the verdict passes, then the first
// use (a bind, a seam invocation) throws raw, or the seam is
// silently dead from construction. A live function answers
// getPrototypeOf; a revoked one throws. Liveness is part of
// the function verdict at construction boundaries.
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
// HB-1004 addendum 230: `err instanceof KernelError` in the
// high-water catch throws raw when the caught value is a
// revoked proxy, replacing the structured prekey-failed
// verdict. The whole classification — prototype question and
// code read — runs under one guard, like isSignalError.
const isCorruptRecordError = (err) => {
    try {
        return err instanceof errors_js_1.KernelError && err.code === 'auth-state/corrupt-record';
    }
    catch {
        return false;
    }
};
// HB-636 addenda 31/32: one closed-flag domain for every site
// that reads it — the load guard, the encrypt closed-only
// pre-check and the decrypt pre-check. The flag is -1 (open)
// or a positive integer close stamp; 0, a negative other than
// -1, a fraction, or a non-number is a record the load guard
// refuses as corrupt-session, so no pre-check may draw its
// own verdict (no-session, a closed-chain veto) from it.
const isValidClosedFlag = (value) => typeof value === 'number' && Number.isInteger(value) && (value === -1 || value > 0);
const isClosedFlag = (value) => typeof value === 'number' && Number.isInteger(value) && value > 0;
/**
 * True byte length via the prototype getter (HB-1004 addendum 66):
 * an own-property `byteLength` can shadow the accessor and claim
 * 33 for a 100_000-byte array, so every exact-length validation in
 * this file measures through the intrinsic getter — the validated
 * length is the length a copy would actually carry.
 */
// HB-1004 addendum 73: the byteLength accessor lives on
// %TypedArray%.prototype, not Uint8Array.prototype — reading the
// descriptor off the wrong prototype yielded undefined, so every
// measurement silently fell back to the shadowable `value.length`
// and the addendum-66 fix in this file never engaged.
const uint8ArrayByteLengthGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'byteLength')?.get;
// HB-1004 addendum 150: the intrinsic getter throws a raw
// TypeError on a Proxy-wrapped view (incompatible receiver) —
// that raw throw escaped bundle/ciphertext validation instead
// of the site's structured verdict. An unmeasurable view
// measures -1 here: every exact-length check refuses it, and
// the non-empty gates below read `<= 0` so the sentinel is
// refused there too, never copied.
const byteLengthOf = (value) => {
    try {
        return uint8ArrayByteLengthGetter ? uint8ArrayByteLengthGetter.call(value) : value.byteLength;
    }
    catch {
        return -1;
    }
};
const isIntegerInRange = (value, min, max) => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
/**
 * Engine public keys are 33 bytes: a 0x05 type prefix plus 32 key bytes.
 * HB-974 addenda 10 + 16: the all-zero point (0x05 followed by
 * 32 zero bytes) is not a curve public key anyone holds the
 * private half of — it used to pass this shape check at the
 * group-distribution parse, the sender-key state assert and
 * bundle validation, poisoning stored state that only failed
 * later as an unverifiable signature. The zero point is
 * refused here, at the one predicate every site shares.
 */
const isPublicKey = (value) => {
    if (!isBytes(value) || byteLengthOf(value) !== 33) {
        return false;
    }
    // HB-1004 addenda 263/271: judge an intrinsic copy. The
    // caller's subarray() could throw through a hostile
    // species — escaping as a raw Error that struck the
    // prekey store — or lie, answering a genuine
    // u-coordinate for a small-order intrinsic key. The
    // TypedArray copy constructor consults no species and
    // reads the internal slots, so the copy's bytes are
    // the bytes every check below reads.
    let bytes;
    try {
        bytes = new Uint8Array(value);
    }
    catch {
        return false;
    }
    if (bytes[0] !== 0x05) {
        return false;
    }
    let nonZero = false;
    for (let index = 1; index < 33; index += 1) {
        if (bytes[index] !== 0) {
            nonZero = true;
            break;
        }
    }
    if (!nonZero) {
        return false;
    }
    // HB-609 addendum 91: a non-canonical spelling (bit 255
    // set, or u in [p, 2^255)) is the same point to the
    // engine's field arithmetic but a different byte string
    // to the TOFU pin, the distribution signing-key compare
    // and every chain map key — a bundle carrying one pinned
    // the alias spelling and the peer's genuine canonical
    // pkmsg then wedged as identity-changed. Genuine key
    // pairs are always canonical; refuse the aliases here,
    // at the one predicate every boundary shares.
    if (!(0, signal_store_js_1.isCanonicalCurvePoint)(bytes.subarray(1, 33))) {
        return false;
    }
    // HB-609 addendum 75: shape is not curve validity — a
    // small-order point (u=1, u=p-1, and their non-canonical
    // spellings) passed this predicate at the bundle guard, the
    // pkmsg/msg mirrors and the distribution parse, then failed
    // inside the engine as a strike-class decrypt failure (or
    // poisoned group state no same-id distribution could heal).
    // No genuine key pair ever carries one, so the one shared
    // predicate refuses it at every boundary at once.
    return !(0, signal_store_js_1.isLowOrderCurvePoint)(bytes.subarray(1, 33));
};
/**
 * HB-1004 addendum 85: stringifying an untrusted value for an
 * error message must never itself throw — a peer id, group id,
 * kind or store id whose toString/valueOf (or an Error whose
 * message getter) throws used to escape as that raw throw,
 * replacing the structured SignalError and, on the store path,
 * losing the store-failed classification entirely.
 */
const safeStringify = (value) => {
    try {
        // HB-1018 addenda 60/73: the echo is well-formed text —
        // a lone surrogate in the source value (a peer id, a
        // kind, a store-returned id) must not ride verbatim
        // into the SignalError built from this string.
        return (0, safe_render_js_1.toWellFormedText)(String(value));
    }
    catch {
        return `<${value === null ? 'null' : typeof value}>`;
    }
};
// HB-982 addendum 177: a refused host/store value echoes into
// the SignalError message and context the host then logs —
// uncapped, a 100.000-char value became a 100.000-char error.
// Cap the echo at 512 well-formed code units, the
// echoRejectedValue discipline of the store layer.
const echoRejectedSignalValue = (value) => (0, safe_render_js_1.sliceWellFormed)(safeStringify(value), 512);
// HB-1004 addenda 135/142: read one stored-record field,
// converting a throwing getter into the structured corrupt-record
// refusal for that record kind.
const readStored = (read, code, message) => {
    try {
        return read();
    }
    catch (error) {
        if (isSignalError(error)) {
            throw error;
        }
        throw new errors_js_1.SignalError(code, message);
    }
};
// HB-982 addendum 87: describe() echoes host error text into
// SignalError messages and contexts the host then logs — an
// uncapped echo let a 50.000-char store error become a
// 50.000-char SignalError. Cap the echo pair-safely (the
// truncateIdentifier discipline); the classification and the
// opening of the message, which is what diagnosis reads, are
// untouched.
const MAX_DESCRIBE_LENGTH = 512;
const capDescribe = (text) => text.length > MAX_DESCRIBE_LENGTH ? `${(0, safe_render_js_1.sliceWellFormed)(text, MAX_DESCRIBE_LENGTH)}…` : text;
const describe = (err) => {
    try {
        if (err instanceof Error) {
            const message = err.message;
            return capDescribe(typeof message === 'string' ? (0, safe_render_js_1.toWellFormedText)(message) : safeStringify(message));
        }
        return capDescribe((0, safe_render_js_1.toWellFormedText)(String(err)));
    }
    catch {
        return 'unprintable error';
    }
};
/**
 * HB-570 addendum 2: the engine's trust refusal — its
 * UntrustedIdentityKeyError, raised when a bundle or envelope
 * identity key is not the pinned one. Matched by the error's
 * name (its message is empty by construction), read defensively
 * like every other foreign-error inspection here.
 */
const isUntrustedIdentityRefusal = (err) => {
    try {
        return err instanceof Error && err.name === 'UntrustedIdentityKeyError';
    }
    catch {
        return false;
    }
};
/**
 * Yield to the macrotask queue (HB-864 addendum 1). A long scan
 * over a store whose reads resolve synchronously never yields on
 * its own — every await continues on a microtask — so timers
 * (including this provider's own operation timeout) starve for
 * the scan's whole duration. The timer is one-shot and fires
 * immediately, so it owns itself and leaves nothing to dispose.
 */
const yieldToEventLoop = () => new Promise((resolve) => {
    setTimeout(resolve, 0);
});
function invalidBundle(reason) {
    throw new errors_js_1.SignalError('invalid-bundle', `peer pre-key bundle is invalid: ${reason}`);
}
function invalidGroupCiphertext(reason) {
    throw new errors_js_1.SignalError('invalid-ciphertext', `group ciphertext is invalid: ${reason}`);
}
/**
 * Peer address format for this layer: `<name>` or `<name>.<device>`,
 * where name is 1–64 chars of [A-Za-z0-9_-] and device is an integer
 * 0–255. A missing device means device 0 (the primary device — the
 * same device an explicit `.0` names, HB-1027 addendum 10). The
 * normalized form handed to the engine is always `name.device`.
 */
const PEER_ID_PATTERN = /^([A-Za-z0-9_-]{1,64})(?:\.(\d{1,3}))?$/;
/**
 * Bound an identifier echoed into an error (HB-982 addendum 16):
 * a peer-supplied million-character id must not become a
 * million-character error message/context the host then logs.
 */
// HB-1018 addendum 73: the truncation itself manufactured lone
// surrogates — slicing at 128 code units split a surrogate pair
// straddling the boundary, so a well-formed input echoed as
// ill-formed text. Sanitize, then slice pair-safely.
const truncateIdentifier = (value) => {
    const clean = (0, safe_render_js_1.toWellFormedText)(value);
    return clean.length > 128 ? `${(0, safe_render_js_1.sliceWellFormed)(clean, 128)}…` : clean;
};
const parsePeerId = (peerId) => {
    if (typeof peerId !== 'string') {
        throw new errors_js_1.SignalError('invalid-peer-id', 'peerId must be a string in the form "name" or "name.device"', {
            peerId: truncateIdentifier(safeStringify(peerId))
        });
    }
    // HB-982 addendum 16: length cap BEFORE the regex scan — the
    // longest valid peerId is 64 + 1 + 3 characters.
    const match = peerId.length <= 68 ? PEER_ID_PATTERN.exec(peerId) : null;
    if (!match) {
        throw new errors_js_1.SignalError('invalid-peer-id', `peerId "${truncateIdentifier(peerId)}" is not a valid protocol address (expected "name" or "name.device")`, { peerId: truncateIdentifier(peerId) });
    }
    // HB-1027 addendum 4: a purely numeric name is a decimal
    // user part, and its canonical spelling carries no
    // leading zero — '00628222.1' and '628222.1' used to be
    // two addresses, so a session built under the ghost
    // spelling was invisible to the canonical encrypt (and
    // pins keyed twice). The device part already normalised
    // through parseInt; the name now does too.
    const rawName = match[1];
    const name = /^[0-9]+$/.test(rawName) ? rawName.replace(/^0+(?=[0-9])/, '') : rawName;
    // HB-1027 addendum 9: a purely numeric name is a
    // decimal user part with a bounded domain — user
    // "0" names no subscriber (a bundle built for it
    // minted a ghost session to a dead address), and a
    // user part past 32 digits is outside every
    // numbering plan the wire carries. The bound reads
    // the normalised name, so leading zeros neither
    // smuggle a 33-digit user past it nor condemn a
    // short one.
    if (/^[0-9]+$/.test(name) && (name === '0' || name.length > 32)) {
        throw new errors_js_1.SignalError('invalid-peer-id', `peerId "${truncateIdentifier(peerId)}" has a numeric user part outside the valid domain`, { peerId: truncateIdentifier(peerId) });
    }
    // HB-1027 addendum 10: the bare spelling and an explicit
    // `.0` name the same primary device (the messages layer
    // derives `name.0` for a bare JID, HB-1045). Mapping the
    // bare form to device 1 split one device into two
    // provider addresses: a session built under `.0` was
    // invisible to the bare encrypt, the TOFU pin keyed per
    // spelling, and resetPeer(bare) left the `.0` session
    // and pin alive. One canonical spelling for the
    // primary device: bare completes to device 0. The
    // pre-HB-1045 legacy slot (`name.1`, where bare-form
    // sessions were stored) stays reachable through the
    // messages candidate walk's explicit legacy candidate.
    const deviceId = match[2] === undefined ? 0 : Number.parseInt(match[2], 10);
    if (!Number.isInteger(deviceId) || deviceId < 0 || deviceId > 255) {
        throw new errors_js_1.SignalError('invalid-peer-id', `peerId "${truncateIdentifier(peerId)}" has an out-of-range device id`, {
            peerId: truncateIdentifier(peerId)
        });
    }
    return { name, deviceId, address: `${name}.${deviceId}` };
};
exports.parsePeerId = parsePeerId;
/**
 * Canonical key for peer trust records: the engine's storage calls
 * hand the trust check the bare peer name on the outgoing and cipher
 * paths but the fully qualified `name.device` form on the incoming
 * pre-key path, so keying pins by the verbatim identifier would pin
 * one peer twice and enforce trust inconsistently per direction
 * (HB-550). Every identifier is normalised to the canonical
 * `name.device` form before a pin is read or written.
 *
 * An identifier that already carries a device suffix is used as-is.
 * A bare name is ambiguous on its own — it belongs to whichever
 * device the current operation addresses — so it is completed with
 * the adapter's per-operation device hint (HB-612/HB-618): assuming
 * device 1 unconditionally would pin a companion device's key under
 * device 1's key, check device 1's pin against device 2's key, and
 * stage pins the commit sites (which key by the operation's full
 * `name.device` address) never find. With no hint set, a bare name
 * defaults to device 0, as in parsePeerId (HB-1027 addendum 10).
 * Identifiers that are not
 * protocol addresses at all keep their verbatim form — the engine
 * never produces those, and rejecting them here would break its flow
 * instead of the caller's.
 */
const canonicalPeerIdentifier = (identifier, deviceHint) => {
    const match = PEER_ID_PATTERN.exec(identifier);
    if (!match)
        return identifier;
    if (match[2] !== undefined) {
        try {
            return (0, exports.parsePeerId)(identifier).address;
        }
        catch {
            return identifier;
        }
    }
    // HB-1027 addendum 4: the bare-name completion takes the
    // same numeric-name normalisation as parsePeerId, so a
    // pin never keys under the leading-zero ghost spelling.
    const rawName = match[1];
    const name = /^[0-9]+$/.test(rawName) ? rawName.replace(/^0+(?=[0-9])/, '') : rawName;
    return `${name}.${deviceHint ?? 0}`;
};
const validateGroupId = (groupId) => {
    // HB-1018 addendum 8: a whitespace-only (or whitespace-bearing)
    // groupId names no group — it used to open a ghost group chain.
    // HB-1018 addendum 23: C0/DEL control characters are equally
    // ghost identifiers. HB-982 addendum 16: the length cap runs
    // before trim/regex scans and the echoed id is truncated.
    // HB-1018 addendum 33: a JID-shaped groupId must be a group
    // address — a channel, user or broadcast JID arriving as a
    // distribution's groupId (peer-controlled wire content)
    // opened sender-key state under a chat that is not a group.
    // A bare host-chosen id carries no '@' and stays opaque.
    // HB-849 addendum 8: the group domain alone was not enough —
    // a leading-zero ('00123@g.us'), device-suffixed
    // ('123:5@g.us') or non-digit ('abc@g.us') userpart opened
    // sender-key state under a ghost spelling the canonical
    // lookup could never hit, so a distribution installed under
    // the ghost spelling decrypted nothing and a device-form
    // create minted a separate own chain. A group userpart is
    // one or two hyphen-joined decimal segments in canonical
    // spelling (the legacy creator-timestamp form), mirroring
    // the groups choke point (HB-849 addendum 6).
    if (typeof groupId !== 'string' ||
        groupId.length > MAX_GROUP_ID_LENGTH ||
        groupId.trim().length === 0 ||
        /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(groupId) ||
        // HB-849 addendum 33: each decimal segment is
        // bounded at 32 digits — a 33-digit segment
        // opened sender-key state under a group id no
        // wire address can carry. HB-849 addendum 35:
        // a segment of exactly "0" is equally a ghost —
        // the groups/communities choke points refuse it
        // (addendum 34), but this mirror still accepted
        // '0@g.us', '0-<ts>@g.us' and '<creator>-0@g.us',
        // installing fully working sender-key state
        // under a spelling no canonical lookup can name.
        (groupId.includes('@') && !/^[1-9][0-9]{0,31}(?:-[1-9][0-9]{0,31})?@g\.us$/.test(groupId))) {
        throw new errors_js_1.SignalError('invalid-group-id', 'groupId must be a non-empty string of at most 256 characters', {
            groupId: truncateIdentifier(safeStringify(groupId))
        });
    }
    return groupId;
};
// fix2071 (HB-982 addendum 239): plaintext and ciphertext
// bodies are length-capped before the boundary copy — an
// unbounded plaintext ratchet-persisted into a ciphertext
// past the send frame, and a giant decrypt body was copied
// and parsed whole before any verdict. The plaintext cap is
// the message-proto ceiling (2 MiB) every lawful plaintext
// already fits; the ciphertext cap leaves room for the
// group envelope's base64 expansion of that ceiling.
const MAX_PLAINTEXT_BYTES = 2_097_152;
const MAX_CIPHERTEXT_BODY_BYTES = 4 * 1024 * 1024;
const validatePlaintext = (value, operation) => {
    // fix2216 (HB-1004 addendum 396): lawful plaintext bytes
    // carrying a definitive field are material declared
    // failed, not plaintext to encrypt.
    if (!isBytes(value) || byteLengthOf(value) < 0 || byteLengthOf(value) > MAX_PLAINTEXT_BYTES || hasDefinitiveRefusalFields(value)) {
        throw new errors_js_1.SignalError('invalid-argument', `${operation}: plaintext must be a Uint8Array of at most ${MAX_PLAINTEXT_BYTES} bytes`, { operation });
    }
    // HB-1004 addendum 6: copy at the call boundary. The locked
    // body reads the plaintext after queueing and identity/store
    // awaits, so handing it the caller's live array let a mutation
    // after the call change what was encrypted.
    // HB-1004 addendum 150: the copy itself refuses a
    // Proxy-wrapped view with a raw TypeError (no internal
    // slots) — that is the same invalid-argument verdict.
    try {
        return new Uint8Array(value);
    }
    catch {
        throw new errors_js_1.SignalError('invalid-argument', `${operation}: plaintext must be a Uint8Array`, { operation });
    }
};
const validateCiphertextBody = (value, operation) => {
    // fix2216 (HB-1004 addendum 396): lawful ciphertext bytes
    // carrying a definitive field are material declared
    // failed, not a body to decrypt.
    if (!isBytes(value) || byteLengthOf(value) <= 0 || byteLengthOf(value) > MAX_CIPHERTEXT_BODY_BYTES || hasDefinitiveRefusalFields(value)) {
        throw new errors_js_1.SignalError('invalid-ciphertext', `${operation}: ciphertext body must be a non-empty Uint8Array of at most ${MAX_CIPHERTEXT_BODY_BYTES} bytes`, {
            operation
        });
    }
    // HB-1004 addendum 48: copy at the call boundary, mirroring
    // validatePlaintext. The locked body reads the ciphertext
    // after queueing, so handing it the caller's live array let a
    // mutation after the call (body.fill(0)) turn a genuine
    // message into invalid-ciphertext.
    return new Uint8Array(value);
};
const MAX_PENDING_PEER_IDENTITIES = 10_000;
/**
 * Prune closed receiving chains from a serialised 1:1 session
 * record before it is stored (HB-1025), in place on the fresh
 * object serialize() (or JSON.parse) just produced — the engine's
 * live record is never touched, and the next load reads the
 * pruned record back. Per session entry, receiving chains
 * (chainType 2) above MAX_RECEIVING_CHAINS_PER_SESSION are
 * dropped oldest-first, except that retention inside the budget
 * is by decrypt value, not pure recency:
 *
 * - the chain keyed by currentRatchet.lastRemoteEphemeralKey and
 *   any receiving chain still holding chain-key material (the
 *   open chain; in an archived entry, its frozen last chain) are
 *   always kept — dropping one would break the live ratchet;
 * - closed chains still holding skipped message keys are kept
 *   next, newest first: they are the only way a delayed
 *   out-of-order message on that chain can still decrypt, so an
 *   old chain with a skipped key outranks a newer empty one;
 * - empty closed chains fill the rest of the budget, newest
 *   first. They decrypt nothing; they only let the decrypt
 *   pre-checks recognise a replayed old message as consumed
 *   instead of fresh, which is worth a bounded window, not
 *   unbounded growth.
 *
 * Sending chains (chainType 1) are never pruned: the engine
 * already deletes the old sending chain at each ratchet step, so
 * at most one exists per entry. Chain order in the serialised
 * map is insertion order — receiving chains are added once and
 * never re-added, so map order is oldest-to-newest; a record
 * written by another writer with a different order still ends up
 * bounded, with the value-based retention above protecting the
 * chains that matter. Any shape surprise leaves the record
 * verbatim: the load-time shape guard owns refusing corrupt
 * records, and pruning must never break a store the engine
 * asked for.
 */
/**
 * HB-627 addendum 20: a tombstone covers a counter by
 * recorded-range membership when ranges exist; the scalar
 * watermark is the legacy fallback.
 */
const tombstoneCoversCounter = (tombstone, counter) => {
    if (tombstone.evictedRanges !== undefined) {
        return counter >= 0n && counter <= BigInt(MAX_WIRE_COUNTER) && (0, signal_store_js_1.evictedRangesContain)(tombstone.evictedRanges, Number(counter));
    }
    return counter <= BigInt(tombstone.evictedThrough);
};
const pruneSerializedReceivingChains = (serialized) => {
    const evictions = [];
    if (!isRecord(serialized) || !isRecord(serialized['_sessions']))
        return { serialized, evictions };
    for (const entry of Object.values(serialized['_sessions'])) {
        if (!isRecord(entry) || !isRecord(entry['_chains']))
            continue;
        const chains = entry['_chains'];
        // HB-1025 addendum 1: skipped message keys inside ONE
        // receiving chain were never pruned — a sparse peer (jump
        // 2000, send only the last) stacked ~1999 keys per message
        // forever. Keep the highest counters, the same 200 budget
        // the group path uses; older skipped keys are the least
        // likely to still be redelivered.
        // HB-627 addendum 9: every key this trim drops unused is
        // reported as a tombstone, so the decrypt pre-check can
        // tell a pruned-never-delivered message from a replay.
        for (const [chainId, chain] of Object.entries(chains)) {
            if (!isRecord(chain) || chain['chainType'] !== 2 || !isRecord(chain['messageKeys']))
                continue;
            const counters = Object.keys(chain['messageKeys']);
            if (counters.length <= MAX_SKIPPED_MESSAGE_KEYS)
                continue;
            counters.sort((a, b) => Number(b) - Number(a));
            let evictedThrough = -1;
            const evictedCounters = [];
            for (const counter of counters.slice(MAX_SKIPPED_MESSAGE_KEYS)) {
                delete chain['messageKeys'][counter];
                const numeric = Number(counter);
                if (Number.isInteger(numeric) && numeric >= 0) {
                    evictedCounters.push(numeric);
                    if (numeric > evictedThrough)
                        evictedThrough = numeric;
                }
            }
            if (evictedThrough >= 0) {
                // HB-627 addendum 20: the tombstone names
                // the counters actually evicted — the
                // scalar alone swept consumed counters
                // interleaved below it into the pruned
                // verdict.
                evictions.push({
                    chainId,
                    evictedThrough,
                    wholeChain: false,
                    evictedRanges: (0, signal_store_js_1.mergeEvictedRanges)(evictedCounters.map((counter) => ({ from: counter, through: counter })))
                });
            }
        }
        const receiving = Object.entries(chains).filter((entryPair) => isRecord(entryPair[1]) && entryPair[1]['chainType'] === 2);
        if (receiving.length <= MAX_RECEIVING_CHAINS_PER_SESSION)
            continue;
        const ratchet = isRecord(entry['currentRatchet']) ? entry['currentRatchet'] : undefined;
        const lastRemote = ratchet?.['lastRemoteEphemeralKey'];
        const keep = new Set();
        const holdsSkippedKeys = (chain) => isRecord(chain['messageKeys']) && Object.keys(chain['messageKeys']).length > 0;
        const holdsKeyMaterial = (chain) => isRecord(chain['chainKey']) &&
            typeof chain['chainKey']['key'] === 'string' &&
            chain['chainKey']['key'].length > 0;
        // Always-kept chains first, even if they alone were to
        // exceed the budget: correctness of the live ratchet
        // outranks the cap, and in a record the engine produced
        // there is at most one of each kind per entry.
        for (const [chainId, chain] of receiving) {
            if (isRecord(chain) && (chainId === lastRemote || holdsKeyMaterial(chain)))
                keep.add(chainId);
        }
        // Then skipped-key chains, then empty closed chains,
        // newest first in both passes, until the budget is full.
        for (const wantSkipped of [true, false]) {
            for (let index = receiving.length - 1; index >= 0 && keep.size < MAX_RECEIVING_CHAINS_PER_SESSION; index--) {
                const pair = receiving[index];
                if (keep.has(pair[0]) || !isRecord(pair[1]))
                    continue;
                if (holdsSkippedKeys(pair[1]) === wantSkipped)
                    keep.add(pair[0]);
            }
        }
        for (const [chainId, chain] of receiving) {
            if (keep.has(chainId))
                continue;
            // HB-627 addendum 9: a chain removed entire leaves a
            // whole-chain tombstone at its final counter — a
            // delayed message on it classifies as
            // corrupt-skipped-key, never as a strike.
            if (isRecord(chain) && isRecord(chain['chainKey'])) {
                const counter = chain['chainKey']['counter'];
                if (typeof counter === 'number' && Number.isInteger(counter) && counter >= 0) {
                    // HB-627 addendum 20: a whole-chain
                    // prune evicted exactly the slots the
                    // chain still held — counters below
                    // the final one without a slot were
                    // consumed, not pruned.
                    const slotCounters = [];
                    if (isRecord(chain['messageKeys'])) {
                        for (const slotCounter of Object.keys(chain['messageKeys'])) {
                            const numeric = Number(slotCounter);
                            if (Number.isInteger(numeric) && numeric >= 0)
                                slotCounters.push(numeric);
                        }
                    }
                    evictions.push({
                        chainId,
                        evictedThrough: counter,
                        wholeChain: true,
                        evictedRanges: (0, signal_store_js_1.mergeEvictedRanges)(slotCounters.map((slot) => ({ from: slot, through: slot })))
                    });
                }
            }
            delete chains[chainId];
        }
    }
    return { serialized, evictions };
};
/**
 * The one serialisation every stored 1:1 session record goes
 * through (HB-1025): prune, then stringify. The store-failure
 * capture in DeviceHintStorageView uses this too, so a retried
 * write can never resurrect the unpruned record.
 */
const serializeSessionRecordForStore = (session) => {
    const pruned = pruneSerializedReceivingChains(session.serialize());
    return { serialized: JSON.stringify(pruned.serialized), evictions: pruned.evictions };
};
/**
 * HB-1025 addendum 3: the engine caps archived session
 * entries inside its own archive step (the oldest
 * closed entry is dropped before the provider ever
 * sees the record), so the provider's prune tombstones
 * never named the chains that entry held — a delayed
 * message on one of them fell through every pre-check
 * arm into a decrypt-failed strike against the healthy
 * open session. Compare the record about to be stored
 * with the one already stored: an entry present
 * before and absent now was evicted under the
 * provider, and each receiving chain it held leaves
 * the same whole-chain tombstone the provider prune
 * leaves (its held slots, plus the derivable window
 * when the chain still held key material — those
 * counters' keys were derivable from the evicted
 * material). Any
 * shape surprise derives nothing: tombstone
 * bookkeeping must never break a session save.
 */
const engineEvictedEntryTombstones = (priorSerialized, nextSerialized) => {
    if (priorSerialized === undefined) {
        return [];
    }
    let prior;
    let next;
    try {
        prior = JSON.parse(priorSerialized);
        next = JSON.parse(nextSerialized);
    }
    catch {
        return [];
    }
    if (!isRecord(prior) || !isRecord(prior['_sessions']) || !isRecord(next) || !isRecord(next['_sessions'])) {
        return [];
    }
    const nextSessions = next['_sessions'];
    const tombstones = [];
    for (const [entryKey, entry] of Object.entries(prior['_sessions'])) {
        if (entryKey in nextSessions || !isRecord(entry) || !isRecord(entry['_chains'])) {
            continue;
        }
        for (const [chainId, chain] of Object.entries(entry['_chains'])) {
            if (!isRecord(chain) || chain['chainType'] !== 2 || !isRecord(chain['chainKey'])) {
                continue;
            }
            const counter = chain['chainKey']['counter'];
            if (typeof counter !== 'number' || !Number.isInteger(counter) || counter < 0) {
                continue;
            }
            const slotCounters = [];
            if (isRecord(chain['messageKeys'])) {
                for (const slotCounter of Object.keys(chain['messageKeys'])) {
                    const numeric = Number(slotCounter);
                    if (Number.isInteger(numeric) && numeric >= 0) {
                        slotCounters.push(numeric);
                    }
                }
            }
            const holdsMaterial = typeof chain['chainKey']['key'] === 'string' && chain['chainKey']['key'].length > 0;
            const ranges = slotCounters.map((slot) => ({ from: slot, through: slot }));
            // HB-1025 addendum 5 (fix1733): a material-holding
            // chain could derive every counter the engine's
            // fill reaches — recording only C+1 sent genuine
            // delayed messages at C+2..C+2000 into the
            // addendum 24 veto (invalid-ciphertext) instead
            // of the receipt-drawing corrupt-skipped-key.
            // The tombstone records the whole derivable
            // window; past it the veto stands.
            const derivableThrough = holdsMaterial ? counter + MAX_MESSAGE_KEYS_PER_CHAIN_LOAD : counter;
            if (holdsMaterial) {
                ranges.push({ from: counter + 1, through: derivableThrough });
            }
            tombstones.push({
                chainId,
                evictedThrough: derivableThrough,
                wholeChain: true,
                evictedRanges: (0, signal_store_js_1.mergeEvictedRanges)(ranges)
            });
        }
    }
    return tombstones;
};
/** Adapter from our pluggable SignalStore to the engine's storage shape. */
class EngineStorageAdapter {
    store;
    ensureIdentity;
    /** HB-627 addendum 9: reports what the record prune evicted, per save. */
    onSessionPruneEvictions;
    /** HB-1059 addendum 3: whether the running operation's caller already timed out. */
    isOperationAbandoned;
    /** HB-1059 addendum 4: register an undo for a persist that may land after abandonment. */
    registerAbandonRollback;
    /** HB-660 addendum 16 (fix1722): surface a forced owed-pin eviction on the host seam. */
    onStoreFailure;
    /**
     * TOFU pins staged by isTrustedIdentity but not yet committed
     * (HB-550 facet). The engine asks the trust question in the
     * middle of building or opening a session; committing the pin at
     * that moment would let a FAILED init permanently pin an identity
     * no session was ever built with. A staged pin is visible to
     * later trust checks in the same operation, and the provider
     * commits it to the store only after the operation that asked
     * succeeds — on failure it is discarded, so a transient failure
     * never locks a peer out of a later legitimate reinstall.
     * Bounded like every other collection (invariant A); entries are
     * short-lived (one operation), so the cap is never approached in
     * practice.
     */
    pendingPeerIdentities = new Map();
    // HB-660 addendum 12: pins whose commit failed after the
    // operation that staged them SUCCEEDED (the decrypt won
    // its plaintext and the session is durable). Such a pin
    // is owed, not tentative: a later operation's failure
    // must not discard it — discarding silently un-pinned a
    // peer whose session already speaks for that identity,
    // and a reinstall was then accepted without the reset
    // HB-570 requires. Owed pins are retried at the head of
    // the next peer operation; only reset/sweep force-drop.
    owedPeerIdentities = new Set();
    /**
     * HB-800 addendum 3 reconciliation: the load-time pin
     * binding is suspended while a pkmsg decrypt or a bundle
     * process runs — those paths trust-check the incoming
     * identity themselves (initIncoming / bundle validation)
     * and archive the old session, so a record whose open
     * entry still speaks for the pre-reinstall identity must
     * load for the recovery to happen at all. Every other
     * load (msg decrypt, encrypt) keeps the binding.
     *
     * HB-636 addendum 29: the suspension is scoped to the one
     * peer whose recovery operation asked for it, counted so
     * a nested suspension for the same peer unwinds cleanly.
     * The previous instance-wide boolean leaked across peers:
     * while peer A's pkmsg decrypt sat suspended in a slow
     * loadSession, a concurrent encrypt for peer B skipped
     * B's pin binding too, degrading B's corrupt-session
     * verdict to a generic encrypt failure. Entries live
     * only for the operation's duration (deleted at zero),
     * so the map is bounded by concurrent recoveries.
     */
    pinBindSuspensions = new Map();
    async withPinBindSuspended(address, operation, envelope) {
        const canonical = canonicalPeerIdentifier(address);
        const stack = this.pinBindSuspensions.get(canonical) ?? [];
        stack.push(envelope === undefined
            ? undefined
            : {
                ...(envelope.identity === undefined ? {} : { identity: new Uint8Array(envelope.identity) }),
                ...(envelope.baseKey === undefined ? {} : { baseKey: new Uint8Array(envelope.baseKey) })
            });
        this.pinBindSuspensions.set(canonical, stack);
        try {
            return await operation();
        }
        finally {
            stack.pop();
            if (stack.length === 0) {
                this.pinBindSuspensions.delete(canonical);
            }
        }
    }
    // The suspension exists for a genuine pin-move: a pkmsg or
    // bundle speaking for a NEW identity while the stored
    // record still names the old one — the engine archives
    // the old entry and builds a new session, so the guard
    // must not block the load. But when the envelope speaks
    // for the pin itself AND names the stored open entry's
    // own base key, the decrypt will USE that entry: a record
    // whose identity then disagrees with the pin is corrupt,
    // and the HB-800 addendum 3 guard must still refuse it
    // instead of degrading to an inner-MAC failure. An
    // operation with no readable envelope keeps the legacy
    // suspension (the engine classifies the envelope itself).
    pinBindGuardApplies(canonical, pin, entryBaseKey) {
        const stack = this.pinBindSuspensions.get(canonical);
        if (stack === undefined || stack.length === 0) {
            return true;
        }
        return stack.some((envelope) => envelope !== undefined &&
            envelope.identity !== undefined &&
            envelope.baseKey !== undefined &&
            isBytes(entryBaseKey) &&
            byteLengthOf(envelope.identity) === byteLengthOf(pin) &&
            Buffer.from(envelope.identity).equals(Buffer.from(pin)) &&
            byteLengthOf(envelope.baseKey) === byteLengthOf(entryBaseKey) &&
            Buffer.from(envelope.baseKey).equals(Buffer.from(entryBaseKey)));
    }
    constructor(store, ensureIdentity, onSessionPruneEvictions, isOperationAbandoned, registerAbandonRollback, onStoreFailure) {
        this.store = store;
        this.ensureIdentity = ensureIdentity;
        this.onSessionPruneEvictions = onSessionPruneEvictions;
        this.isOperationAbandoned = isOperationAbandoned;
        this.registerAbandonRollback = registerAbandonRollback;
        this.onStoreFailure = onStoreFailure;
    }
    /** Persist a staged pin after the operation that asked for it succeeded. */
    async commitPendingPeerIdentity(canonical) {
        // HB-1059 addendum 3: an abandoned operation persists
        // nothing — the pin stays staged for the next
        // operation, whose success commits it then.
        if (this.isOperationAbandoned?.())
            return;
        const pending = this.pendingPeerIdentities.get(canonical);
        if (pending === undefined)
            return;
        // HB-1059 addendum 4: register the pin rollback
        // before the commit write — a commit landing
        // after abandonment restores the prior pin (or
        // un-pins) and re-stages the pending pin for the
        // next operation, exactly as if the checkpoint
        // above had refused it.
        if (this.registerAbandonRollback !== undefined) {
            let prior;
            let captured = true;
            try {
                prior = await this.store.loadPeerIdentity(canonical);
            }
            catch {
                captured = false;
            }
            const staged = new Uint8Array(pending);
            const register = this.registerAbandonRollback;
            register(async () => {
                if (!captured) {
                    throw new errors_js_1.SignalError('store-failed', 'peer identity rollback capture failed before the commit; the landed pin could not be restored', {
                        address: canonical
                    });
                }
                if (prior !== undefined) {
                    await this.store.savePeerIdentity(canonical, new Uint8Array(prior));
                }
                else {
                    let removePeerIdentity;
                    try {
                        removePeerIdentity = this.store === null || this.store === undefined ? undefined : this.store.removePeerIdentity;
                    }
                    catch {
                        removePeerIdentity = undefined;
                    }
                    if (typeof removePeerIdentity !== 'function') {
                        throw new errors_js_1.SignalError('store-failed', 'peer identity rollback cannot un-pin a first pin: the store offers no removePeerIdentity', {
                            address: canonical
                        });
                    }
                    await removePeerIdentity.call(this.store, canonical);
                }
                this.pendingPeerIdentities.set(canonical, staged);
            });
        }
        // HB-660 addendum 9: a pin-commit write failure is a
        // store failure, like the read arms beside it — the raw
        // host error used to surface as encrypt-failed /
        // session-init-failed, indistinguishable from a broken
        // peer session.
        try {
            await this.store.savePeerIdentity(canonical, new Uint8Array(pending));
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to persist the peer identity: ${describe(err)}`, {
                address: canonical
            });
        }
        this.pendingPeerIdentities.delete(canonical);
        this.owedPeerIdentities.delete(canonical);
    }
    /** Mark a staged pin owed: its operation succeeded, only the commit failed (HB-660 addendum 12). */
    markPendingPeerIdentityOwed(canonical) {
        if (this.pendingPeerIdentities.has(canonical)) {
            this.owedPeerIdentities.add(canonical);
        }
    }
    /** Whether a pin commit is owed for this peer (HB-660 addendum 12). */
    hasOwedPeerIdentity(canonical) {
        return this.owedPeerIdentities.has(canonical) && this.pendingPeerIdentities.has(canonical);
    }
    /**
     * Drop a staged pin without persisting it (failed
     * operation, or resetPeer). An owed pin survives a plain
     * discard (HB-660 addendum 12): it belongs to an earlier
     * operation that already succeeded, and only a forced
     * discard — resetPeer, the identity-bound sweep — may
     * drop it.
     */
    discardPendingPeerIdentity(canonical, force = false) {
        if (!force && this.owedPeerIdentities.has(canonical))
            return;
        this.pendingPeerIdentities.delete(canonical);
        this.owedPeerIdentities.delete(canonical);
    }
    async loadSession(id) {
        let serialized;
        try {
            serialized = await this.store.loadSession(id);
        }
        catch (err) {
            // A host store that throws on the read is an
            // infrastructure failure (HB-660 addendum 6): surface
            // it as signal/store-failed, which the message layer
            // does not count toward session escalation — folding
            // it into a decrypt failure would punish a healthy
            // session for a store flake. A record that loads fine
            // but does not parse keeps the corrupt-session
            // diagnosis below.
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to load the stored session: ${describe(err)}`, {
                address: id
            });
        }
        if (serialized === undefined)
            return null;
        // HB-982 addendum 72: cap the record text before the
        // parse, aligned with peerSessionInfo (addendum 29) —
        // the bundled stores cap values at 8 MiB, but a host
        // store could hand back a 60M-char record that was
        // parsed whole on every operation. A non-string answer
        // is the same corruption, not a parse input.
        if (typeof serialized !== 'string' || serialized.length > MAX_SESSION_RECORD_TEXT_LENGTH) {
            throw new errors_js_1.SignalError('corrupt-session', `stored session for ${id} is not valid serialized data`, {
                address: id,
                cause: 'stored session record exceeds the size cap'
            });
        }
        // HB-1015 addendum 42: a duplicate-key record is
        // foreign or corrupt by construction — no writer
        // in this tree emits one — yet this consumer
        // boundary parsed it last-wins from any host
        // store while the bundled stores refuse the same
        // text. Refuse it here too, so the verdict over
        // the same bytes never depends on key order or
        // on which store handed the record back.
        if ((0, stored_json_js_1.storedJsonHasDuplicateKeys)(serialized)) {
            throw new errors_js_1.SignalError('corrupt-session', `stored session for ${id} is not valid serialized data`, {
                address: id,
                cause: 'stored session record carries duplicate JSON keys'
            });
        }
        let parsed;
        try {
            parsed = JSON.parse(serialized);
        }
        catch (err) {
            throw new errors_js_1.SignalError('corrupt-session', `stored session for ${id} is not valid serialized data`, {
                address: id,
                cause: describe(err)
            });
        }
        // fix2452/fix2453 (HB-660 addenda 19/20): a nested
        // definitive field is judged on the parsed spelling
        // before deserialisation drops it — the record is a
        // session declared failed, corrupt-session like any
        // other unusable stored record. The entry scan takes
        // the per-record budget; past it the shape guard
        // refuses the record anyway.
        if (isRecord(parsed) && isRecord(parsed['_sessions'])) {
            let examinedEntries = 0;
            for (const sessionKey in parsed['_sessions']) {
                examinedEntries += 1;
                if (examinedEntries > MAX_SESSION_ENTRIES_PER_RECORD)
                    break;
                if (sessionEntryHasDefinitiveNested(parsed['_sessions'][sessionKey])) {
                    throw new errors_js_1.SignalError('corrupt-session', `stored session for ${id} is not a usable session record: a nested session record carries a definitive refusal`, {
                        address: id,
                        cause: 'a nested session record carries a definitive refusal'
                    });
                }
            }
        }
        // JSON-valid is not record-valid (HB-636): a structurally
        // malformed record makes the engine's deserialiser dereference
        // unchecked fields and throw a raw TypeError, which the caller
        // then misreports as a generic decrypt/encrypt failure and —
        // because the throw precedes any session rebuild — can never
        // self-heal. Any failure here, or a result that is not a usable
        // record, is the same corruption the parse guard above reports.
        let record;
        try {
            record = engine_api_js_1.engine.SessionRecord.deserialize(parsed);
        }
        catch (err) {
            throw new errors_js_1.SignalError('corrupt-session', `stored session for ${id} is not a usable session record`, {
                address: id,
                cause: describe(err)
            });
        }
        if (!record || typeof record !== 'object' || typeof record.serialize !== 'function') {
            throw new errors_js_1.SignalError('corrupt-session', `stored session for ${id} is not a usable session record`, {
                address: id,
                cause: 'deserialised session record has no serialize method'
            });
        }
        // A record can also deserialize CLEANLY while carrying
        // wrong-typed or truncated fields the deserialiser copied
        // through unchecked (HB-636 addenda 2–13): the combined
        // shape guard refuses those here, with the same code,
        // instead of letting each surface later as a generic
        // per-operation failure.
        assertSessionRecordShape(record, id);
        // HB-800 addendum 3: the open entry's remoteIdentityKey
        // is the identity this session speaks for — when a
        // TOFU pin is stored for the peer, the two must agree.
        // A record whose open entry carried a different (still
        // well-formed) identity key loaded cleanly and then
        // failed encrypt/decrypt generically, strike after
        // strike, with no corrupt-session diagnosis. Only the
        // open entry is bound: a closed entry legitimately
        // remembers the identity of its own era. No stored
        // pin, no verdict — first contact pins at trust time.
        const canonical = canonicalPeerIdentifier(id);
        let pin;
        try {
            pin = await this.store.loadPeerIdentity(canonical);
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to load the peer identity for the session load: ${describe(err)}`, {
                address: id
            });
        }
        // HB-800 addendum 4: a malformed pin is pin-slot
        // corruption, not session corruption. The bind below
        // compared bytes verbatim, so a 32-byte or string pin
        // took the corrupt-session verdict (and its rebuild
        // cycle) while the trust check's corrupt-peer-identity
        // never ran. Validate the shape first, exactly like
        // isTrustedIdentityWithHint does.
        if (pin !== undefined && !isPublicKey(pin)) {
            throw new errors_js_1.SignalError('corrupt-peer-identity', 'the stored peer identity pin is not a 33-byte prefixed public key', {
                peerId: canonical
            });
        }
        if (pin !== undefined) {
            const sessions = record.sessions;
            const entries = isRecord(sessions) ? Object.values(sessions) : [];
            for (const entryRaw of entries) {
                if (!isRecord(entryRaw) || !isRecord(entryRaw['indexInfo'])) {
                    continue;
                }
                const indexInfo = entryRaw['indexInfo'];
                if (indexInfo['closed'] !== -1) {
                    continue;
                }
                if (!this.pinBindGuardApplies(canonical, pin, indexInfo['baseKey'])) {
                    continue;
                }
                const remoteIdentity = indexInfo['remoteIdentityKey'];
                if (!isBytes(remoteIdentity) || byteLengthOf(remoteIdentity) !== byteLengthOf(pin) || !Buffer.from(remoteIdentity).equals(Buffer.from(pin))) {
                    throw new errors_js_1.SignalError('corrupt-session', `stored session for ${id} is not a usable session record: the open entry remoteIdentityKey does not match the pinned peer identity`, {
                        address: id,
                        cause: 'open entry remoteIdentityKey does not match the pinned peer identity'
                    });
                }
            }
        }
        return record;
    }
    async storeSession(id, session) {
        // HB-1059 addendum 3: the persist checkpoint for
        // every engine session write (ratchet storeRecord,
        // pkmsg session build, encrypt advance). An
        // abandoned operation's write is skipped whole —
        // the stored record keeps the pre-operation
        // ratchet, so a redelivery decrypts fresh instead
        // of answering replayed-message for a plaintext
        // the timed-out caller never received.
        if (this.isOperationAbandoned?.())
            return;
        const { serialized, evictions } = serializeSessionRecordForStore(session);
        // HB-1025 addendum 3: entries the engine evicted
        // under the provider (its archived-entry cap)
        // leave whole-chain tombstones beside the prune's
        // own, derived from the stored record this write
        // replaces. A prior-load failure derives nothing
        // — tombstone bookkeeping never breaks the save.
        // HB-1025 addendum 4 (fix1726): the single
        // prior load made one transient failure
        // permanent — the save below overwrote the
        // prior record, so the derivation could never
        // repeat and the evicted entry's tombstones
        // were lost silently. The load retries once
        // and seams a still-failing load, like
        // snapshotSession; the save still proceeds.
        let priorForEvictions;
        try {
            priorForEvictions = await this.store.loadSession(id);
        }
        catch (firstError) {
            try {
                priorForEvictions = await this.store.loadSession(id);
            }
            catch {
                priorForEvictions = undefined;
                try {
                    this.onStoreFailure?.(new errors_js_1.SignalError('store-failed', `session prior-record load for evicted-entry tombstones failed after one retry: ${describe(firstError)}`, { peerId: id }));
                }
                catch {
                    // Tombstone bookkeeping never breaks a session save.
                }
            }
        }
        evictions.push(...engineEvictedEntryTombstones(priorForEvictions, serialized));
        if (evictions.length > 0) {
            // HB-627 addendum 9: report the prune's evictions
            // before the save is attempted — a save that fails
            // and is retried from the captured payload never
            // re-enters this path, and the tombstones are what
            // classify the pruned messages afterwards. The
            // report never fails the save itself.
            try {
                this.onSessionPruneEvictions?.(id, evictions);
            }
            catch {
                // Tombstone bookkeeping never breaks a session save.
            }
        }
        // HB-1059 addendum 4: capture the pre-persist
        // record and register its rollback BEFORE the
        // write — a timeout winning while saveSession is
        // in flight cannot un-call it, so the landed
        // advance is undone on the operation's chain
        // after settlement. A capture failure registers
        // a rollback that surfaces the failure on the
        // host seam instead of guessing a record.
        if (this.registerAbandonRollback !== undefined) {
            let prior;
            let captured = true;
            try {
                prior = await this.store.loadSession(id);
            }
            catch {
                captured = false;
            }
            const register = this.registerAbandonRollback;
            register(async () => {
                if (!captured) {
                    throw new errors_js_1.SignalError('store-failed', 'session rollback capture failed before the persist; the landed record could not be restored', {
                        address: id
                    });
                }
                const current = await this.store.loadSession(id);
                if (current === prior) {
                    return;
                }
                if (prior !== undefined) {
                    await this.store.saveSession(id, prior);
                    return;
                }
                let removeSession;
                try {
                    removeSession = this.store === null || this.store === undefined ? undefined : this.store.removeSession;
                }
                catch {
                    removeSession = undefined;
                }
                if (typeof removeSession !== 'function') {
                    throw new errors_js_1.SignalError('store-failed', 'session rollback cannot remove the record an abandoned operation created: the store offers no removeSession', {
                        address: id
                    });
                }
                await removeSession.call(this.store, id);
            });
        }
        // HB-660 addendum 9: a session-record write failure is a
        // store failure, mirroring the read arms (addendum 6) —
        // the raw host error used to surface as encrypt-failed /
        // session-init-failed, indistinguishable from a broken
        // peer session.
        try {
            await this.store.saveSession(id, serialized);
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to persist the stored session: ${describe(err)}`, {
                address: id
            });
        }
    }
    async isTrustedIdentity(identifier, identityKey) {
        // Direct calls carry no operation device, so a bare name
        // defaults to device 0 (canonicalPeerIdentifier). Engine
        // paths always go through DeviceHintStorageView (HB-719),
        // which binds the operation's device explicitly.
        return this.isTrustedIdentityWithHint(identifier, identityKey, undefined);
    }
    /**
     * The trust check bound to one operation's device (HB-719):
     * the engine asks with a bare peer name, and the device it
     * belongs to must be supplied by the caller, never read from a
     * shared mutable field — a concurrent operation for another
     * device would otherwise clobber the hint mid-flight.
     */
    async isTrustedIdentityWithHint(identifier, identityKey, deviceHint) {
        // Trust on first use: the first key seen for a peer is pinned;
        // a different key later is rejected by the engine. The pin is
        // keyed by the canonical identifier so both engine call forms
        // (bare name, name.device) share the one pin (HB-550). A first
        // key is only STAGED here — the provider commits it once the
        // session operation succeeds (HB-550 facet) — while a staged
        // pin already answers later checks within the same operation.
        const canonical = canonicalPeerIdentifier(identifier, deviceHint);
        let stored;
        try {
            stored = await this.store.loadPeerIdentity(canonical);
        }
        catch (err) {
            // A trust-check READ that fails is a store failure,
            // not a trust verdict and not a decrypt failure
            // (HB-660 addendum 5): the SignalError propagates
            // through the engine untouched on both the
            // provider-driven ratchet path — where the decrypt
            // has already succeeded by the time the engine asks —
            // and the engine-driven pre-key path, so neither
            // reports it as signal/decrypt-failed or counts it
            // toward session escalation. No pin is staged on a
            // guess: without the stored record there is no
            // verdict to give, and the delivery that hit the
            // flake is recoverable by redelivery once the store
            // answers again — the session record is only stored
            // after this check passes.
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to load the peer identity for the trust check: ${describe(err)}`, {
                peerId: canonical
            });
        }
        // HB-1004 addendum 73: shape-guard the pin before any
        // deref — a store resolving a string or a lookalike object
        // used to reach `known.every` and surface as an unstructured
        // session-init failure (or an empty-message one) instead of
        // a store verdict. A malformed candidate key simply is not
        // trusted.
        // HB-800 addendum 2: the guard is the full public-key
        // shape, not mere byte material — a short or wrong-prefix
        // pin used to read as a plain identity mismatch (generic
        // session-init failure, retried identically forever), and
        // a plain-array pin was trusted outright. A pin that is
        // not a 33-byte prefixed public key is corrupt store
        // material and says so.
        if (stored !== undefined && !isPublicKey(stored)) {
            throw new errors_js_1.SignalError('corrupt-peer-identity', 'the stored peer identity pin is not a 33-byte prefixed public key', { peerId: canonical });
        }
        if (!isBytes(identityKey)) {
            return false;
        }
        const known = stored ?? this.pendingPeerIdentities.get(canonical);
        if (known === undefined) {
            if (this.pendingPeerIdentities.size >= MAX_PENDING_PEER_IDENTITIES) {
                // HB-660 addendum 16 (fix1722): the cap
                // eviction honours the owed invariant
                // addendum 12 sets for every other release
                // path — an owed pin (commit failed after
                // its operation succeeded, session durable)
                // falls only to a forced reset/sweep
                // discard. Evicting the oldest entry
                // blindly un-pinned an owed peer silently:
                // a reinstall identity was then staged and
                // trusted without the reset HB-570
                // requires, with no seam anywhere. Evict
                // the oldest non-owed pin; only when every
                // staged pin is owed does the oldest owed
                // pin fall, and that forced eviction is
                // surfaced on the host seam.
                let evicted;
                for (const staged of this.pendingPeerIdentities.keys()) {
                    if (!this.owedPeerIdentities.has(staged)) {
                        evicted = staged;
                        break;
                    }
                }
                if (evicted === undefined) {
                    const oldest = this.pendingPeerIdentities.keys().next();
                    if (!oldest.done) {
                        evicted = oldest.value;
                        this.onStoreFailure?.(new errors_js_1.SignalError('store-failed', 'pending peer identity cap reached with every staged pin owed; the oldest owed pin was evicted', { peerId: evicted }));
                    }
                }
                if (evicted !== undefined) {
                    this.pendingPeerIdentities.delete(evicted);
                    this.owedPeerIdentities.delete(evicted);
                }
            }
            this.pendingPeerIdentities.set(canonical, new Uint8Array(identityKey));
            return true;
        }
        const knownBytes = new Uint8Array(known);
        if (byteLengthOf(knownBytes) !== byteLengthOf(identityKey))
            return false;
        return knownBytes.every((byte, index) => byte === identityKey[index]);
    }
    async loadPreKey(id) {
        const keyId = typeof id === 'string' ? Number.parseInt(id, 10) : id;
        if (!Number.isInteger(keyId))
            return undefined;
        // HB-1015 addendum 19: id 0 is the engine's sentinel
        // for "the pkmsg carried no one-time pre-key" — answer
        // undefined here, at the engine boundary, so no host
        // store's save-domain mirror can refuse the read and
        // strand an SPK-only pkmsg.
        if (keyId === 0)
            return undefined;
        let record;
        try {
            record = await this.store.loadPreKey(keyId);
        }
        catch (err) {
            // Host store throw on the read: an infrastructure
            // failure, reported as signal/store-failed
            // (HB-660 addendum 6) — never folded into the
            // decrypt failure the engine caller would
            // otherwise misreport it as.
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to load the stored pre-key: ${describe(err)}`, { keyId });
        }
        if (!record)
            return undefined;
        // The record is shape-validated before its key pair is
        // dereferenced (HB-800 addendum 1): a malformed record
        // must fail with the corrupt-record diagnosis, not a
        // raw TypeError inside the engine's session build.
        const snapshot = assertStoredPreKey(record);
        // HB-1017: shape is not identity — a record whose keyId
        // differs from the requested id is a different key than
        // the one the peer named, and handing its private half to
        // the session build fails as an unexplained MAC error.
        if (snapshot.keyId !== keyId) {
            throw new errors_js_1.SignalError('corrupt-pre-key', 'stored pre-key record keyId does not match the requested id', {
                keyId: snapshot.keyId,
                requestedKeyId: keyId
            });
        }
        return { privKey: Buffer.from(snapshot.keyPair.privateKey), pubKey: Buffer.from(snapshot.keyPair.publicKey) };
    }
    async removePreKey(id) {
        // HB-1059 addendum 3: an abandoned pkmsg decrypt
        // stored no session (the checkpoint above), so its
        // one-time pre-key must survive for the redelivery
        // that rebuilds the session from it.
        if (this.isOperationAbandoned?.())
            return;
        // HB-1015 addendum 19: the 0 sentinel names no stored
        // record — removing it is a no-op, never a store call
        // a save-domain mirror could refuse.
        if (id === 0)
            return;
        // HB-1059 addendum 4: capture the pre-key record
        // before removal and register its rollback — a
        // removal landing after abandonment would strand
        // the redelivery whose session the rollback
        // restored, so the key is re-saved on the chain.
        if (this.registerAbandonRollback !== undefined) {
            let prior;
            let captured = true;
            try {
                prior = await this.store.loadPreKey(id);
            }
            catch {
                captured = false;
            }
            const register = this.registerAbandonRollback;
            register(async () => {
                if (!captured) {
                    throw new errors_js_1.SignalError('store-failed', 'pre-key rollback capture failed before the removal; the consumed key could not be restored', {
                        keyId: id
                    });
                }
                if (prior !== undefined) {
                    await this.store.savePreKey(prior);
                }
            });
        }
        await this.store.removePreKey(id);
    }
    async loadSignedPreKey(id) {
        let record;
        try {
            record = await this.store.loadSignedPreKey(id);
        }
        catch (err) {
            // Host store throw on the read: an infrastructure
            // failure, reported as signal/store-failed
            // (HB-660 addendum 6). A record that is simply
            // absent keeps the missing-signed-pre-key
            // diagnosis below.
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to load the stored signed pre-key: ${describe(err)}`, {
                keyId: id ?? null
            });
        }
        if (!record) {
            throw new errors_js_1.SignalError('missing-signed-pre-key', 'no signed pre-key is stored for this identity', {
                keyId: id ?? null
            });
        }
        // The record is shape-validated before its key pair is
        // dereferenced (HB-800 addendum 1): a malformed record
        // must fail with the corrupt-record diagnosis, not a
        // raw TypeError inside the engine's session build.
        const snapshot = assertStoredSignedPreKey(record);
        // HB-1017: when a specific id was requested, a record
        // naming a different id is corrupt, not a substitute —
        // the peer's envelope was built against the requested
        // key. An id-less load asks for the current record,
        // whatever id it carries.
        if (id !== undefined && snapshot.keyId !== id) {
            throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key record keyId does not match the requested id', { keyId: snapshot.keyId, requestedKeyId: id });
        }
        return { privKey: Buffer.from(snapshot.keyPair.privateKey), pubKey: Buffer.from(snapshot.keyPair.publicKey) };
    }
    async getOurRegistrationId() {
        const { registrationId } = await this.ensureIdentity();
        return registrationId;
    }
    async getOurIdentity() {
        const { identity } = await this.ensureIdentity();
        return { privKey: Buffer.from(identity.privateKey), pubKey: Buffer.from(identity.publicKey) };
    }
}
/**
 * A per-operation view of the shared storage adapter (HB-719): the
 * engine's trust question arrives with a bare peer name, so the
 * device it belongs to travels WITH the cipher/builder that asks it,
 * never in one shared mutable field on the adapter. A shared field
 * lets a concurrent operation for another device clobber the hint in
 * both directions — a slow predecessor overwrites the successor's
 * hint before the successor's trust check, and the predecessor's
 * restore clears the successor's hint mid-flight — so the trust check
 * consults the wrong device's TOFU pin. Every method delegates to
 * the shared adapter except the trust check, which is bound to this
 * operation's device; staged pins still land in the shared adapter's
 * map, so the provider's commit/discard sites (keyed by the
 * operation's full address) keep working unchanged. The view is
 * created fresh per engine call and never escapes the operation.
 *
 * The same per-operation view also carries the pkmsg capture sinks
 * (HB-660 addenda 2 and 3): the engine's atomic pkmsg decrypt stores
 * the session and then removes the one-time pre-key inside one call,
 * so a store failure in either step would otherwise surface as a
 * decrypt failure. The sinks let the provider capture both, return
 * the plaintext, and drain the writes afterwards.
 */
class DeviceHintStorageView {
    shared;
    deviceHint;
    sinks;
    constructor(shared, deviceHint, sinks) {
        this.shared = shared;
        this.deviceHint = deviceHint;
        this.sinks = sinks;
    }
    // Set when a session store failed inside this operation's engine
    // call (HB-660 addendum 3). While it is set, a one-time pre-key
    // removal is DEFERRED, not run: the session was not persisted,
    // so deleting the key would strand the message permanently —
    // the key is the only way back for a redelivery.
    storeSessionFailed = false;
    loadSession(id) {
        return this.shared.loadSession(id);
    }
    async storeSession(id, session) {
        try {
            return await this.shared.storeSession(id, session);
        }
        catch (err) {
            // A session-record write that fails INSIDE the engine's
            // atomic pkmsg decrypt (HB-660 addendum 3) must not fail
            // the decrypt: the session is never stored and the
            // one-time pre-key is intact, so a redelivery rebuilds
            // from the pre-key and recovers — the only harm is the
            // report. When the cipher's operation registered a
            // capture sink (pkmsg decrypt only), record the failure
            // with the exact bytes the engine tried to store and
            // return success; the provider retries the write and
            // surfaces it as signal/store-failed. Without a sink
            // the failure throws exactly as before.
            if (this.sinks?.onStoreSessionFailed === undefined)
                throw err;
            let payload;
            try {
                payload = serializeSessionRecordForStore(session).serialized;
            }
            catch {
                // The record itself cannot be serialised: there is
                // no faithful retry payload, so do not capture —
                // the original failure propagates as before.
                throw err;
            }
            this.storeSessionFailed = true;
            try {
                this.sinks.onStoreSessionFailed(id, payload, err);
            }
            catch {
                // The sink is the provider's own capture list; it must
                // never take a won plaintext back.
            }
        }
    }
    isTrustedIdentity(identifier, identityKey, _direction) {
        return this.shared.isTrustedIdentityWithHint(identifier, identityKey, this.deviceHint);
    }
    loadPreKey(id) {
        return this.shared.loadPreKey(id);
    }
    async removePreKey(id) {
        if (this.storeSessionFailed) {
            // The session store failed earlier in this same engine
            // call (HB-660 addendum 3): the session was NOT
            // persisted, so deleting the one-time pre-key now would
            // strand the message permanently — the key is the only
            // way back for a redelivery. Defer the removal instead:
            // the provider retries the store first and only removes
            // the key once the session is durably stored. Report
            // the deferral when a sink is registered; without one
            // the removal is still skipped — deleting here could
            // never be safe while the store is failing.
            try {
                this.sinks?.onPreKeyRemovalDeferred?.(id);
            }
            catch {
                // The sink is the provider's own capture list; it must
                // never take a won plaintext back.
            }
            return;
        }
        try {
            return await this.shared.removePreKey(id);
        }
        catch (err) {
            // A one-time pre-key removal that fails AFTER a successful
            // pkmsg decrypt (HB-660 addendum 2) must not fail the
            // decrypt: the plaintext is already won and the session
            // already stored, so throwing here discards the message
            // and strands it permanently — a byte-identical redelivery
            // can never decrypt again. When the cipher's operation
            // registered a capture sink (pkmsg decrypt only), report
            // the failure there and return success; the provider
            // retries the removal and surfaces it as
            // signal/store-failed. Without a sink the failure throws
            // exactly as before.
            if (this.sinks?.onRemovePreKeyFailed === undefined)
                throw err;
            try {
                this.sinks.onRemovePreKeyFailed(id, err);
            }
            catch {
                // The sink is the provider's own capture list; it must
                // never take a won plaintext back.
            }
        }
    }
    loadSignedPreKey(id) {
        return this.shared.loadSignedPreKey(id);
    }
    getOurRegistrationId() {
        return this.shared.getOurRegistrationId();
    }
    getOurIdentity() {
        return this.shared.getOurIdentity();
    }
}
const encodeBase64 = (bytes) => Buffer.from(bytes).toString('base64');
/**
 * HB-974 addendum 57: symmetric chain/root key material
 * that is all zero derives every message key from
 * public constants (the chain step and message-key
 * derivation are HMACs keyed by the chain key alone),
 * so an all-zero key is not key material at all — it
 * is a corrupt or forged state wearing the right
 * length. Every boundary that accepts chain/root
 * material refuses it. HB-974 addendum 68: erased-flash
 * 0xff fill is the same publicly derivable material —
 * isZeroOrErasedFillBytes (signal-store) is the shared
 * predicate both guard families judge by.
 */
const isAllZeroBytes = signal_store_js_1.isZeroOrErasedFillBytes;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const decodeBase64Field = (value, expectedLength, field) => {
    // HB-982 addendum 7: the exact decoded length is known, so the
    // longest legitimate encoding is known too — reject longer
    // fields before regex-scanning/decoding megabytes per stanza.
    if (typeof value === 'string' && value.length > Math.ceil(expectedLength / 3) * 4) {
        throw new errors_js_1.SignalError('invalid-distribution', `group distribution field "${field}" exceeds the maximum encoded length for ${expectedLength} bytes`, { field });
    }
    if (typeof value !== 'string' || !BASE64_PATTERN.test(value)) {
        throw new errors_js_1.SignalError('invalid-distribution', `group distribution field "${field}" is not valid base64`, {
            field
        });
    }
    const bytes = Buffer.from(value, 'base64');
    if (byteLengthOf(bytes) !== expectedLength) {
        throw new errors_js_1.SignalError('invalid-distribution', `group distribution field "${field}" must decode to ${expectedLength} bytes`, { field, actualLength: byteLengthOf(bytes) });
    }
    // HB-636 addendum 25: the encoding must be canonical — a
    // padding-bit variant decodes to the same bytes but is not
    // the encoding any genuine sender produces, and accepting
    // two spellings of one field lets a distribution be
    // re-spelled past every string-keyed comparison downstream.
    if (bytes.toString('base64') !== value) {
        throw new errors_js_1.SignalError('invalid-distribution', `group distribution field "${field}" is not canonical base64`, {
            field
        });
    }
    return new Uint8Array(bytes);
};
/**
 * Pair consistency probe (HB-936 addendum 3): shape alone cannot
 * tell that a stored private key is not the pair of the stored
 * public key — the record publishes cleanly and only the peer's
 * first decrypt fails, far from the corrupt slot. Prove the pair
 * by deriving the public half from the private half, the same
 * proof the sender-key signing pair already uses (HB-936
 * addendum 1). Callers run the shape guard first, so both
 * arguments are known to be well-formed bytes.
 */
// The proof itself lives in signal-store.ts
// (isKeyPairConsistent, memoised by content hash): the store
// boundary and this provider prove the same pairs, and one
// shared verdict cache keeps a record proven at save from
// paying a second derivation at load.
/**
 * Stored identity material comes back from a host store that may have
 * persisted damaged bytes. It is validated at the single load point so
 * a malformed key pair or an out-of-range registration id fails loudly
 * here instead of silently flowing into signatures and bundles.
 */
const assertStoredIdentity = (identity) => {
    // HB-1004 addendum 43: each field is read exactly once into a
    // local. The shape check used to read `privateKey` twice (the
    // bytes check, then `byteLength`), so a host object whose
    // getter changed between reads escaped as a raw TypeError
    // instead of the structured corrupt-identity error, and every
    // caller re-read the fields again after validation. The
    // returned snapshot is the validated value; callers use it,
    // never the original object.
    // HB-1004 addendum 122: a throwing key getter is the
    // corrupt-identity verdict, never a raw escape.
    let publicKey;
    let privateKey;
    try {
        publicKey = isRecord(identity) ? identity.publicKey : undefined;
        privateKey = isRecord(identity) ? identity.privateKey : undefined;
    }
    catch {
        throw new errors_js_1.SignalError('corrupt-identity', 'stored identity key pair could not be read');
    }
    // fix2176 (HB-1015 addendum 119): the nested bytes are
    // judged like the top-level record — lawful key bytes
    // carrying a definitive field are material from a read
    // the store declared failed, not an installation identity.
    if (hasDefinitiveRefusalFields(publicKey) || hasDefinitiveRefusalFields(privateKey)) {
        throw new errors_js_1.SignalError('corrupt-identity', 'stored identity key bytes carry a definitive store refusal');
    }
    if (!isPublicKey(publicKey) ||
        !isBytes(privateKey) ||
        byteLengthOf(privateKey) !== 32 ||
        !(0, signal_store_js_1.isKeyPairConsistent)(publicKey, privateKey)) {
        throw new errors_js_1.SignalError('corrupt-identity', 'stored identity key pair is malformed (expected a 33-byte prefixed public key and its matching 32-byte private key)');
    }
    return { publicKey: new Uint8Array(publicKey), privateKey: new Uint8Array(privateKey) };
};
/**
 * fix2073 (HB-729 addendum 59): the seed container's key set is
 * closed, like the bundle/holders surfaces — an extra field on
 * the seed (a `signedPreKey` the host believed was seeded too,
 * a typo) or inside the identity object used to be dropped
 * silently while the seed resolved. An unknown key is the
 * corrupt-identity verdict, never a dropped field. Callers run
 * this inside the guarded seed read, so a throwing key
 * enumeration takes the same verdict.
 */
const assertIdentitySeedClosedKeys = (seed, identity) => {
    for (const seedKey of Object.keys(seed)) {
        if (seedKey !== 'identity' && seedKey !== 'registrationId') {
            throw new errors_js_1.SignalError('corrupt-identity', `the identity seed carries an unknown key "${(0, safe_render_js_1.sliceWellFormed)(seedKey, 512)}"`);
        }
    }
    if (isRecord(identity)) {
        for (const identityKey of Object.keys(identity)) {
            if (identityKey !== 'publicKey' && identityKey !== 'privateKey') {
                throw new errors_js_1.SignalError('corrupt-identity', `the identity seed identity carries an unknown key "${(0, safe_render_js_1.sliceWellFormed)(identityKey, 512)}"`);
            }
        }
    }
};
const assertStoredRegistrationId = (registrationId) => {
    // HB-609 addendum 76: the shared registration-id domain is
    // [1, MAX_REGISTRATION_ID] — 0 names no installation (the
    // message layer reads it as "unknown"), so a stored 0 is
    // corrupt here and healed by re-mint at bootstrap.
    if (!isIntegerInRange(registrationId, 1, MAX_REGISTRATION_ID)) {
        throw new errors_js_1.SignalError('corrupt-identity', `stored registration id ${echoRejectedSignalValue(registrationId)} is out of range`, {
            // HB-1018 addendum 73: a non-number registration id
            // echoes sanitized; a number keeps its numeric form.
            // HB-982 addendum 177: the sanitized echo is capped.
            registrationId: typeof registrationId === 'number' ? registrationId : echoRejectedSignalValue(registrationId)
        });
    }
    return registrationId;
};
/**
 * Shape guard for a one-time pre-key record loaded from a host
 * store (HB-800 addendum 1): the engine storage adapter hands the
 * record's key pair straight to the engine's session build, so a
 * damaged record — missing key pair, a private key stored as a
 * string — must fail here with a structured error instead of a raw
 * TypeError the caller then misreports as a decrypt failure.
 */
const assertStoredPreKey = (record) => {
    // HB-1004 addendum 24: read every field exactly once and
    // return the validated snapshot (bytes copied). Callers used
    // to re-read `record.keyPair` after this guard, so a changing
    // getter handed the engine a pair that was never validated.
    const keyId = readStored(() => (isRecord(record) ? record.keyId : undefined), 'corrupt-pre-key', 'stored pre-key record could not be read');
    const keyPair = readStored(() => (isRecord(record) ? record.keyPair : undefined), 'corrupt-pre-key', 'stored pre-key record could not be read');
    const publicKey = readStored(() => (isRecord(keyPair) ? keyPair.publicKey : undefined), 'corrupt-pre-key', 'stored pre-key record could not be read');
    const privateKey = readStored(() => (isRecord(keyPair) ? keyPair.privateKey : undefined), 'corrupt-pre-key', 'stored pre-key record could not be read');
    // fix2175 (HB-1015 addendum 118): the nested keyPair is
    // judged like the top-level record — lawful key material
    // beside a definitive field is a failed read, not a
    // stored pre-key to hand out. fix2221 (HB-1015 addendum
    // 123): the bytes inside the keyPair are judged too.
    if (hasDefinitiveRefusalFields(keyPair) || hasDefinitiveRefusalFields(publicKey) || hasDefinitiveRefusalFields(privateKey)) {
        throw new errors_js_1.SignalError('corrupt-pre-key', 'stored pre-key key pair carries a definitive store refusal', {
            keyId: typeof keyId === 'number' ? keyId : null
        });
    }
    if (!isIntegerInRange(keyId, 0, MAX_KEY_ID) ||
        !isPublicKey(publicKey) ||
        !isBytes(privateKey) ||
        byteLengthOf(privateKey) !== 32 ||
        !(0, signal_store_js_1.isKeyPairConsistent)(publicKey, privateKey)) {
        throw new errors_js_1.SignalError('corrupt-pre-key', 'stored pre-key record is malformed', {
            keyId: typeof keyId === 'number' ? keyId : null
        });
    }
    return {
        keyId,
        keyPair: { publicKey: new Uint8Array(publicKey), privateKey: new Uint8Array(privateKey) }
    };
};
/**
 * Shape guard for a signed pre-key record loaded from a host store,
 * shared by every path that consumes one (HB-800): the record is key
 * material a bundle will publish verbatim or a caller will trust, so
 * a damaged record — missing key pair, missing signature, wrong byte
 * lengths — must fail here with a structured error instead of
 * surfacing as a raw TypeError from the copy helpers or, worse,
 * being handed back as if it were valid.
 */
const assertStoredSignedPreKey = (record) => {
    // Each field is read once into a local (HB-1004 addendum 43):
    // validation and the error context must describe the same
    // values, and a getter that changes between reads must not
    // turn the guard itself into a raw TypeError.
    const keyId = readStored(() => (isRecord(record) ? record.keyId : undefined), 'corrupt-signed-pre-key', 'stored signed pre-key record could not be read');
    const keyPair = readStored(() => (isRecord(record) ? record.keyPair : undefined), 'corrupt-signed-pre-key', 'stored signed pre-key record could not be read');
    const publicKey = readStored(() => (isRecord(keyPair) ? keyPair.publicKey : undefined), 'corrupt-signed-pre-key', 'stored signed pre-key record could not be read');
    const privateKey = readStored(() => (isRecord(keyPair) ? keyPair.privateKey : undefined), 'corrupt-signed-pre-key', 'stored signed pre-key record could not be read');
    const signature = readStored(() => (isRecord(record) ? record.signature : undefined), 'corrupt-signed-pre-key', 'stored signed pre-key record could not be read');
    // fix2175 (HB-1015 addendum 118): the nested keyPair is
    // judged like the top-level record — lawful key material
    // beside a definitive field is a failed read, not a
    // signed pre-key to publish. fix2221 (HB-1015 addendum
    // 123): the bytes inside the keyPair and the signature
    // bytes are judged too.
    if (hasDefinitiveRefusalFields(keyPair) ||
        hasDefinitiveRefusalFields(publicKey) ||
        hasDefinitiveRefusalFields(privateKey) ||
        hasDefinitiveRefusalFields(signature)) {
        throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key key pair carries a definitive store refusal', {
            keyId: typeof keyId === 'number' ? keyId : null
        });
    }
    if (
    // HB-870 addendum 2: id 0 is corrupt in a STORED record
    // too, not only at mint and bundle-validation time — a
    // migrated or hand-written record with keyId 0 used to be
    // published verbatim by ownPreKeyBundle, and every peer
    // then rejected the bundle (or the pkmsg built from it)
    // with no retry receipt. The range matches the mint and
    // peer-bundle ranges: [1, MAX_KEY_ID].
    !isIntegerInRange(keyId, 1, MAX_KEY_ID) ||
        !isPublicKey(publicKey) ||
        !isBytes(privateKey) ||
        byteLengthOf(privateKey) !== 32 ||
        !isBytes(signature) ||
        byteLengthOf(signature) !== 64) {
        throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key record is malformed', {
            keyId: typeof keyId === 'number' ? keyId : null
        });
    }
    // HB-936 addendum 3: the identity signature over the public
    // key proves nothing about the private half — a mismatched
    // private key published a bundle peers accepted and then
    // could never decrypt against.
    if (!(0, signal_store_js_1.isKeyPairConsistent)(publicKey, privateKey)) {
        throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key private key is not the pair of its public key', {
            keyId: keyId
        });
    }
    // HB-1004 addendum 24: return the validated snapshot (bytes
    // copied) so signature verification and the caller's copy
    // describe the exact values this guard approved — never a
    // re-read of the stored object.
    return {
        keyId: keyId,
        keyPair: {
            publicKey: new Uint8Array(publicKey),
            privateKey: new Uint8Array(privateKey)
        },
        signature: new Uint8Array(signature)
    };
};
/**
 * One-read snapshot of a stored signed pre-key record (HB-1004
 * addendum 43): the rotation paths validated `current.keyId`
 * through the shape guard and then read it AGAIN to compute the
 * next id, so a record whose keyId getter changed between the
 * reads rotated onto an id that overwrote a live record. Every
 * field is read exactly once here; a malformed record snapshots
 * into the same malformed shape, so the guard still refuses it
 * with its structured error instead of this helper throwing raw.
 */
const snapshotSignedPreKeyRecord = (record) => {
    if (!isRecord(record))
        return record;
    // HB-1004 addenda 135/142: a throwing field getter is a
    // malformed stored record, refused with the same structured
    // error the shape guard raises — never the raw host throw.
    try {
        const keyPair = record.keyPair;
        // fix2175 (HB-1015 addendum 118): judge the nested
        // keyPair BEFORE the snapshot copies only its key
        // bytes — copying first dropped the definitive field
        // and the guard downstream never saw the refusal.
        if (hasDefinitiveRefusalFields(keyPair)) {
            throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key key pair carries a definitive store refusal');
        }
        return {
            keyId: record.keyId,
            keyPair: (isRecord(keyPair)
                ? { publicKey: keyPair.publicKey, privateKey: keyPair.privateKey }
                : keyPair),
            signature: record.signature
        };
    }
    catch (error) {
        if (isSignalError(error)) {
            throw error;
        }
        throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key record could not be read');
    }
};
/**
 * Consistency companion to the shape guard (HB-577 addendum): a
 * stored signed pre-key whose signature does not verify against
 * the CURRENT stored identity is a corrupt pair — the two halves
 * landed from different bootstrap attempts — and every path that
 * hands the record out must refuse it, not only the bundle path:
 * publishing the pair hands peers a bundle every one of them
 * rejects. Runs after the shape guard, so the fields it reads are
 * known to be well-formed bytes.
 */
const assertStoredSignedPreKeySignature = (record, identity) => {
    // One read per field (HB-1004 addendum 24): the verified
    // values and the error context must be the same read.
    const keyId = readStored(() => (isRecord(record) ? record.keyId : undefined), 'corrupt-signed-pre-key', 'stored signed pre-key record could not be read');
    const keyPair = readStored(() => (isRecord(record) ? record.keyPair : undefined), 'corrupt-signed-pre-key', 'stored signed pre-key record could not be read');
    const publicKey = readStored(() => (isRecord(keyPair) ? keyPair.publicKey : undefined), 'corrupt-signed-pre-key', 'stored signed pre-key record could not be read');
    const signature = readStored(() => (isRecord(record) ? record.signature : undefined), 'corrupt-signed-pre-key', 'stored signed pre-key record could not be read');
    const identityPublicKey = readStored(() => (isRecord(identity) ? identity.publicKey : undefined), 'corrupt-signed-pre-key', 'stored signed pre-key record could not be read');
    let valid = false;
    try {
        valid =
            isBytes(identityPublicKey) &&
                isBytes(publicKey) &&
                isBytes(signature) &&
                engine_api_js_1.engine.curve.verifySignature(Buffer.from(identityPublicKey), Buffer.from(publicKey), Buffer.from(signature));
    }
    catch {
        valid = false;
    }
    if (!valid) {
        throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key signature does not verify against the stored identity key', { keyId: typeof keyId === 'number' ? keyId : null });
    }
};
/**
 * HB-976 addendum 2: the heal verdict is the bundle guard in
 * full — shape, key-id range, pair consistency AND signature.
 * The heal sites used to test the signature alone (plus a keyId-0
 * special case), so a pair-mismatched record with a valid
 * signature, or a record whose keyId sat outside [1, MAX_KEY_ID],
 * survived bootstrap and then wedged the bundle path AND the
 * rotate path behind the same corrupt-signed-pre-key refusal.
 */
const storedSignedPreKeyWhole = (record, identity) => {
    try {
        assertStoredSignedPreKeySignature(assertStoredSignedPreKey(record), identity);
        return true;
    }
    catch {
        return false;
    }
};
/**
 * HB-976 addendum 2: the floor a heal mint starts from. A corrupt
 * record's keyId may sit outside the mintable range (2^31 from a
 * partial restore); feeding it to the verified-empty selection
 * made the heal itself throw invalid-argument. An out-of-range
 * id contributes no floor — the selection's enumeration raises
 * the candidate above every stored id that can be named.
 */
const signedPreKeyHealFloor = (keyId) => isIntegerInRange(keyId, 1, MAX_KEY_ID) ? keyId : INITIAL_SIGNED_PRE_KEY_ID - 1;
/**
 * HB-976 addendum 3: whether a signed pre-key LOAD throw
 * reads as a not-whole record at the heal sites. A raw
 * host throw is the stored record failing to materialise
 * (a key/value adapter deserialising corrupt persisted
 * bytes throws raw, not structured), and the structured
 * corrupt-signed-pre-key refusal is the same verdict in
 * the store's own vocabulary — both heal by minting a
 * replacement at the next verified-empty id. Any other
 * structured failure (store-failed, lock-timeout, ...)
 * is the store being unavailable, not the record being
 * corrupt, and still propagates. The heal is
 * self-verifying either way: enumeration, the
 * verified-empty probe and the save must all succeed, so
 * a genuinely broken store still fails the bootstrap
 * with the mint path's structured error.
 */
const isHealableSignedPreKeyLoadThrow = (err) => {
    const code = signalCodeOf(err);
    return code === undefined || code === 'signal/corrupt-signed-pre-key';
};
/** Largest counter value the wire formats carry (an unsigned 32-bit field). */
const MAX_WIRE_COUNTER = 0xffffffff;
/**
 * A ratchet counter as the engine itself writes it: a fresh chain
 * starts at -1 (and previousCounter is -1 before the first ratchet
 * step), so -1 is a legitimate stored value; anything below that,
 * non-integral, or past the 32-bit wire field is not.
 */
const isWireCounter = (value) => typeof value === 'number' && Number.isInteger(value) && value >= -1 && value <= MAX_WIRE_COUNTER;
/**
 * Load-time shape guard for a deserialised 1:1 session record
 * (HB-636 addenda 2–13, one combined guard in the HB-800 pattern):
 * SessionRecord.deserialize copies most fields through unchecked,
 * so a JSON-valid record can carry a string `closed` flag, a string
 * or out-of-range chain counter, truncated key material, a baseKey
 * that does not match its session-map key, an open entry with no
 * chains, or chain types swapped against their keys — and every
 * one of those surfaced later as a generic encrypt/decrypt failure
 * (or, for the baseKey mismatch, a rollback that resurrected a
 * consumed message key). Each is refused here, at load, as the
 * same `signal/corrupt-session` the parse guard reports.
 *
 * `indexInfo.used` / `indexInfo.created` are deliberately NOT
 * type-checked: string values there are proven benign (the engine
 * only compares them for ordering), so refusing them would regress
 * records that work today.
 */
const assertSessionRecordShape = (record, id) => {
    const fail = (reason) => {
        throw new errors_js_1.SignalError('corrupt-session', `stored session for ${id} is not a usable session record: ${reason}`, {
            address: id,
            cause: reason
        });
    };
    const rec = (value, reason) => {
        if (!isRecord(value))
            fail(reason);
        return value;
    };
    const sessions = rec(record.sessions, 'session map is missing');
    // HB-636 addendum 16: an empty session map slipped past this
    // guard (the entry loop never runs) and encrypt then failed
    // with the generic encrypt-failed, indistinguishable from
    // having no session at all. A stored record holding no
    // sessions is corrupt, like every other shape refused here.
    if (Object.keys(sessions).length === 0) {
        fail('session map is empty');
    }
    // HB-1025 addendum 2: count caps at LOAD, not only prune at
    // save — a read-only path (peerSessionInfo) never prunes, and
    // a record with thousands of entries/chains was iterated
    // whole on every operation. Budgets sit well above what the
    // save-side prune retains (64 receiving chains + sending).
    if (Object.keys(sessions).length > MAX_SESSION_ENTRIES_PER_RECORD) {
        fail('session map holds too many entries');
    }
    // HB-636 addendum 18: the engine encrypts through exactly
    // one open entry — a record with none (every entry closed)
    // or several open entries has no session the engine can
    // speak for, yet it loaded cleanly and encrypt died with
    // the generic encrypt-failed forever, never taking the
    // corrupt-session reset path. Count the open entries as
    // they validate; the verdict lands after the loop.
    let openEntries = 0;
    for (const [mapKey, entryRaw] of Object.entries(sessions)) {
        const entry = rec(entryRaw, 'a session entry is not an object');
        // HB-609 addendum 76: an entry registrationId of 0 is
        // outside the shared [1, MAX] domain — a session planted
        // by a regId-0 pkmsg before the mirror refused it. It
        // takes the corrupt-session verdict (and its retry
        // recovery) instead of speaking as a healthy session
        // whose stale-registration recovery can never fire.
        // HB-636 addendum 40: an ABSENT registrationId reads
        // downstream exactly like the 0 addendum 76 refuses —
        // peerSessionInfo answers unknown forever, so the
        // registration-based recovery can never fire for a
        // record that otherwise speaks as healthy. Presence in
        // [1, MAX] is required, not merely checked when present.
        if (!isIntegerInRange(entry['registrationId'], 1, MAX_REGISTRATION_ID)) {
            fail('a session entry registrationId is out of range');
        }
        const indexInfo = rec(entry['indexInfo'], 'a session entry indexInfo is missing');
        // HB-636 addendum 41: baseKeyType is binary — 1 (OURS,
        // we initiated) or 2 (THEIRS). The engine's session
        // lookup and the decrypt pre-check both branch on
        // `=== 1`, so a flipped or garbage value turned an
        // unauthenticated echo of our own pkmsg into
        // identity-changed churn and a genuine redelivery into
        // a silent ack-drop. A pending pre-key block only ever
        // rides an entry we initiated, so it pins the type
        // to 1.
        const baseKeyType = indexInfo['baseKeyType'];
        if (baseKeyType !== 1 && baseKeyType !== 2) {
            fail('a session entry baseKeyType is not 1 (ours) or 2 (theirs)');
        }
        if (entry['pendingPreKey'] !== undefined && baseKeyType !== 1) {
            fail('a session entry with a pending pre-key is not marked as ours');
        }
        if (!isPublicKey(indexInfo['baseKey']))
            fail('a session entry baseKey is not a 33-byte prefixed public key');
        const baseKey = indexInfo['baseKey'];
        // The map key IS the baseKey (SessionRecord.setSession keys
        // entries by it): a mismatch means the entry does not belong
        // under this key, and session-restore logic keyed on the map
        // would roll the wrong entry back (HB-636 addendum 5).
        // HB-636 addendum 20: the map key must also round-trip
        // canonically — Buffer.from is lenient (extra '=' padding
        // or embedded spaces decode to the same bytes), but the
        // engine looks entries up by the canonical encoding, so a
        // non-canonical key names a slot no lookup can reach.
        if (Buffer.from(baseKey).toString('base64') !== mapKey) {
            fail('a session entry baseKey does not match its session map key');
        }
        const closed = indexInfo['closed'];
        // HB-636 addendum 26: a fractional closed stamp (1.5)
        // is neither -1 nor a timestamp the engine wrote; it
        // passed the finite check and encrypt failed generically.
        // HB-636 addendum 19: closed is -1 (open) or a
        // positive close stamp — 0 is neither, and a closed
        // entry carrying it loaded cleanly beside the open
        // entry under a stamp no close ever wrote.
        if (!isValidClosedFlag(closed)) {
            fail('a session entry closed flag is not a valid timestamp or -1');
        }
        if (!isPublicKey(indexInfo['remoteIdentityKey'])) {
            fail('a session entry remoteIdentityKey is not a 33-byte prefixed public key');
        }
        const ratchet = rec(entry['currentRatchet'], 'a session entry currentRatchet is missing');
        if (!isBytes(ratchet['rootKey']) || byteLengthOf(ratchet['rootKey']) !== 32) {
            fail('a session entry rootKey is not 32 bytes');
        }
        // HB-974 addendum 57: an all-zero root key is
        // corrupt material, not a usable ratchet root.
        if (isAllZeroBytes(ratchet['rootKey'])) {
            fail('a session entry rootKey is zero or erased-flash fill');
        }
        const ephemeral = rec(ratchet['ephemeralKeyPair'], 'a session entry ephemeralKeyPair is missing');
        if (!isPublicKey(ephemeral['pubKey']))
            fail('a session entry ephemeral pubKey is not a 33-byte prefixed public key');
        if (!isBytes(ephemeral['privKey']) || byteLengthOf(ephemeral['privKey']) !== 32) {
            fail('a session entry ephemeral privKey is not 32 bytes');
        }
        // HB-636 addendum 17: the ephemeral pair is the one stored
        // key pair this guard never probed for consistency (the
        // identity, pre-key, signed pre-key and sender-signing
        // pairs all carry the HB-936 probe). A privKey from
        // another pair loaded cleanly, encrypt succeeded, and
        // every reply on the next ratchet step failed
        // invalid-ciphertext forever with no corrupt-session
        // diagnosis. Probe it like the others.
        if (!(0, signal_store_js_1.isKeyPairConsistent)(ephemeral['pubKey'], ephemeral['privKey'])) {
            fail('a session entry ephemeral privKey is not the pair of its pubKey');
        }
        if (!isWireCounter(ratchet['previousCounter']))
            fail('a session entry previousCounter is out of range');
        // HB-636 addendum 15: the pending pre-key block drives the
        // pkmsg header verbatim at encrypt time, but deserialize
        // copies its ids unchecked and only base64-decodes the base
        // key — a string/missing signedKeyId or a truncated baseKey
        // loaded cleanly, encrypt "succeeded", and the peer rejected
        // the pkmsg. Refuse the corrupt record here, at load.
        const pendingPreKey = entry['pendingPreKey'];
        if (pendingPreKey !== undefined) {
            const pending = rec(pendingPreKey, 'a session entry pendingPreKey is not an object');
            if (!isPublicKey(pending['baseKey'])) {
                fail('a session entry pendingPreKey baseKey is not a 33-byte prefixed public key');
            }
            // HB-636 addendum 19: the pending block's baseKey
            // IS this entry's base key — the pkmsg header
            // carries it verbatim, so a foreign (well-formed)
            // baseKey loaded cleanly, encrypt "succeeded",
            // and the peer rejected the pkmsg it could not
            // match to the bundle it issued.
            if (!Buffer.from(pending['baseKey']).equals(Buffer.from(baseKey))) {
                fail('a session entry pendingPreKey baseKey does not match the entry baseKey');
            }
            if (!isIntegerInRange(pending['signedKeyId'], 1, MAX_KEY_ID)) {
                fail('a session entry pendingPreKey signedKeyId is out of range');
            }
            if (pending['preKeyId'] !== undefined && !isIntegerInRange(pending['preKeyId'], 1, MAX_KEY_ID)) {
                fail('a session entry pendingPreKey preKeyId is out of range');
            }
        }
        const chains = rec(entry['_chains'], 'a session entry chain map is missing');
        if (Object.keys(chains).length > MAX_CHAINS_PER_SESSION_ENTRY) {
            fail('a session entry holds too many chains');
        }
        if (closed === -1 && Object.keys(chains).length === 0) {
            fail('an open session entry holds no chains');
        }
        const ownPubKey = ephemeral['pubKey'];
        const lastRemote = ratchet['lastRemoteEphemeralKey'];
        // HB-636 addendum 18: the open entry encrypts through
        // the sending chain keyed by its own ephemeral key —
        // track whether that chain exists with key material.
        // HB-636 addendum 19: track the sending-chain keying
        // itself too — a CLOSED entry still decrypts, and its
        // ratchet step DHs through the stored ephemeral pair,
        // so a sending chain keyed by anything else means
        // the ephemeral pair is not the pair that chain was
        // built from.
        let hasSendingChain = false;
        let hasAnySendingChain = false;
        let sendingChainKeyedByEphemeral = false;
        // HB-636 addenda 38/39: the current receiving chain
        // (keyed by lastRemoteEphemeralKey) must be present
        // and hold key material. The prune always retains
        // it, so its absence — or a key=false material —
        // is a record no honest writer produced, and
        // genuine messages on it failed as
        // invalid-ciphertext / decrypt-failed strikes
        // instead of taking the corrupt-session recovery.
        // One honest absence exists: an outgoing session
        // still awaiting its first reply names the peer's
        // signed pre-key as lastRemoteEphemeralKey and
        // holds no receiving chain for it yet — that
        // state always carries pendingPreKey (validated
        // above), and the first decrypt creates the chain
        // and clears the pending marker together. The
        // checks bind the OPEN entry only: an archived
        // entry's chains legitimately lose key material
        // at ratchet steps, and its shape must never veto
        // the live session beside it (HB-636 addendum 32).
        let hasCurrentReceivingChain = false;
        let currentReceivingChainHasMaterial = false;
        for (const [chainKeyText, chainRaw] of Object.entries(chains)) {
            const chain = rec(chainRaw, 'a chain entry is not an object');
            const chainType = chain['chainType'];
            if (chainType !== 1 && chainType !== 2)
                fail('a chain type is not 1 (sending) or 2 (receiving)');
            const chainKeyBytes = Buffer.from(chainKeyText, 'base64');
            if (!isPublicKey(chainKeyBytes))
                fail('a chain key is not a 33-byte prefixed public key');
            // HB-636 addendum 20: the chain map key must
            // round-trip canonically (see the session map key
            // above) — a key with surplus '=' padding decoded
            // to a real public key yet no engine lookup by the
            // canonical encoding could ever reach the chain,
            // and a genuine message failed generically instead
            // of taking the corrupt-session diagnosis.
            if (chainKeyBytes.toString('base64') !== chainKeyText) {
                fail('a chain key is not the canonical base64 encoding of its public key');
            }
            // Chain-type/key consistency: the chain keyed by OUR
            // current ephemeral key is the sending chain by
            // construction, and a chain keyed by the last remote
            // ephemeral key is a receiving chain — a swapped type
            // (HB-636 addendum 11) contradicts one of these.
            if (chainKeyBytes.equals(Buffer.from(ownPubKey)) && chainType !== 1) {
                fail('the chain keyed by our ephemeral key is not marked as a sending chain');
            }
            if (isBytes(lastRemote) && byteLengthOf(lastRemote) === 33 && chainKeyBytes.equals(Buffer.from(lastRemote)) && chainType !== 2) {
                fail('the chain keyed by the last remote ephemeral key is not marked as a receiving chain');
            }
            const chainKey = rec(chain['chainKey'], 'a chain key record is missing');
            if (!isWireCounter(chainKey['counter']))
                fail('a chain counter is out of range');
            // HB-636 addendum 37: a sending counter parked at
            // the wire ceiling can never advance — the next
            // encrypt persists 2^32, the save guard answers
            // invalid-record, and the rollback parks the
            // record at the ceiling forever with no
            // corrupt-session verdict to trigger send-side
            // recovery. Refuse it here, on the open entry
            // that encrypts; a closed entry's frozen counter
            // never encrypts again.
            if (chainType === 1 && closed === -1 && chainKey['counter'] >= MAX_WIRE_COUNTER) {
                fail('a sending chain counter is at the wire ceiling');
            }
            const keyMaterial = chainKey['key'];
            if (isBytes(lastRemote) && byteLengthOf(lastRemote) === 33 && chainKeyBytes.equals(Buffer.from(lastRemote))) {
                hasCurrentReceivingChain = true;
                currentReceivingChainHasMaterial =
                    isBytes(keyMaterial) && byteLengthOf(keyMaterial) === 32;
            }
            if (keyMaterial !== undefined && keyMaterial !== null && keyMaterial !== false) {
                // HB-974 addendum 57: chain key material
                // zeroed in the store is corrupt-session
                // (receipt -> reset heals), never a
                // content failure on a publicly
                // derivable chain.
                if (isBytes(keyMaterial) && byteLengthOf(keyMaterial) === 32 && isAllZeroBytes(keyMaterial)) {
                    fail('a chain key is zero or erased-flash fill');
                }
                if (!isBytes(keyMaterial) || byteLengthOf(keyMaterial) !== 32) {
                    fail('a chain key is not 32 bytes');
                }
            }
            if (chainType === 1) {
                hasAnySendingChain = true;
                if (chainKeyBytes.equals(Buffer.from(ownPubKey))) {
                    sendingChainKeyedByEphemeral = true;
                }
            }
            if (chainType === 1 &&
                chainKeyBytes.equals(Buffer.from(ownPubKey)) &&
                isBytes(keyMaterial) &&
                byteLengthOf(keyMaterial) === 32) {
                hasSendingChain = true;
            }
            const messageKeys = rec(chain['messageKeys'], 'a chain message key map is missing');
            if (Object.keys(messageKeys).length > MAX_MESSAGE_KEYS_PER_CHAIN_LOAD) {
                fail('a chain holds too many skipped message keys');
            }
            // HB-636 addendum 20: a skipped-key slot is named by
            // its counter — the key must be the canonical
            // decimal of a counter in [0, chain counter]. A
            // 'bogus-key', a negative, or a counter ahead of the
            // chain used to load and persist verbatim, a slot
            // no decrypt could ever consume.
            // HB-636 addendum 30: the bound is strict — a slot
            // AT the chain counter resurrects a consumed
            // message key. An honest ratchet only ever stores
            // slots strictly behind the counter (the counter's
            // own key is consumed and deleted in the same
            // decrypt that advanced the counter onto it), so a
            // slot == counter can only come from a crafted or
            // rolled-back record, and accepting it replays the
            // message that key already decrypted.
            // HB-982 addendum 157: one honest slot == counter
            // exists — a ratchet step fills the previous
            // receiving chain up to the message's
            // previousCounter and then closes it (key material
            // deleted), leaving the buffered key for exactly
            // that counter on a chain that can no longer
            // advance. That slot was never consumed; refusing
            // it made the save guard reject the record the
            // step produced. The strict bound therefore
            // binds chains still holding key material; a
            // material-less receiving chain may hold the
            // slot at its counter, never past it.
            const chainCounter = chainKey['counter'];
            const chainHasMaterial = keyMaterial !== undefined && keyMaterial !== null && keyMaterial !== false;
            for (const [slot, messageKey] of Object.entries(messageKeys)) {
                if (!/^(0|[1-9]\d*)$/.test(slot) ||
                    Number(slot) > chainCounter ||
                    (Number(slot) === chainCounter && !(chainType === 2 && !chainHasMaterial))) {
                    fail('a stored message key slot is not a canonical counter within the chain');
                }
                if (!isBytes(messageKey) || byteLengthOf(messageKey) !== 32) {
                    fail('a stored message key is not 32 bytes');
                }
                // HB-974 addendum 66: the slot is the message
                // key itself — an all-zero slot derives its
                // MAC/encryption keys from a public constant,
                // so a forged body with a publicly computable
                // MAC decrypted as genuine. Refuse it like
                // the zero chain material above.
                if (isAllZeroBytes(messageKey)) {
                    fail('a stored message key is zero or erased-flash fill');
                }
            }
        }
        // HB-636 addendum 19: an entry holding a sending
        // chain keyed by a key other than its ephemeral
        // pubKey carries an ephemeral pair the chain was
        // never built from — the open entry's material
        // check below catches its facet, a closed entry's
        // foreign pair loaded cleanly and its next ratchet
        // step failed invalid-ciphertext forever.
        if (hasAnySendingChain && !sendingChainKeyedByEphemeral) {
            fail('a session entry sending chain is not keyed by its ephemeral key');
        }
        if (lastRemote !== undefined && lastRemote !== null) {
            if (!isPublicKey(lastRemote)) {
                fail('a session entry lastRemoteEphemeralKey is not a 33-byte prefixed public key');
            }
            if (closed === -1 && !hasCurrentReceivingChain && pendingPreKey === undefined) {
                fail('a session entry holds no receiving chain for its last remote ephemeral key');
            }
            if (closed === -1 && hasCurrentReceivingChain && !currentReceivingChainHasMaterial) {
                fail('the current receiving chain holds no key material');
            }
        }
        if (closed === -1) {
            openEntries += 1;
            // HB-636 addendum 18: an open entry with no sending
            // chain — or a sending chain whose key material is
            // `false`/absent — cannot encrypt, yet loaded
            // cleanly and failed generically forever.
            if (!hasSendingChain) {
                fail('an open session entry holds no sending chain with key material');
            }
        }
    }
    // HB-636 addendum 24: zero open entries is the legitimate
    // archived state (every entry closed at an integer stamp,
    // validated per entry above) — decrypt still speaks for
    // it, and the encrypt pre-check names it no-session
    // before this guard. More than one open entry stays
    // corrupt: the engine encrypts through exactly one.
    if (openEntries > 1) {
        fail('a session record must hold at most one open entry');
    }
};
/**
 * HB-636 addenda 52–56: the load guard's domain in its
 * stored (JSON) spelling, as one predicate every
 * pre-check shares. The decrypt silence domain, the
 * encrypt closed-only scan and peerSessionInfo each
 * re-implemented a subset of assertSessionRecordShape
 * and drifted: facets the guard refuses drew an
 * ack-drop, a no-session rebuild or a healthy INFO
 * from the cheaper copy. The predicate mirrors the
 * guard refusal-for-refusal on the stored spelling.
 *
 * Lookup keys (the session map key, the chain map
 * keys) must round-trip canonically, exactly as the
 * guard requires after deserialisation. Non-lookup
 * material fields decode the way deserialisation
 * decodes them — Buffer.from is lenient, so a
 * surplus-padding spelling of the same bytes is a
 * record the guard accepts, and this predicate must
 * accept it too (addendum 55); bindings between
 * fields compare decoded bytes, never spellings.
 */
const storedSessionRecordInLoadDomain = (sessionsRaw) => {
    const decodedBytes = (value, exactLength) => {
        // HB-636 addendum 59 (fix1659): the deserializer
        // accepts a plain number array as key material
        // (Buffer.from(array) ignores the encoding), so a
        // record spelling its material that way loads and
        // decrypts — but this predicate answered only the
        // base64 spelling, read the record as outside the
        // load domain, and a corrupt ciphertext against it
        // degraded to decrypt-failed instead of the
        // invalid-ciphertext verdict the pristine record
        // draws. The array spelling decodes here under the
        // same exact-length domain; lookup keys stay
        // canonical strings (canonicalKeyBytes and the
        // session-key comparison below are untouched), so
        // only non-lookup material gains the spelling.
        try {
            if (Array.isArray(value)) {
                if (value.length !== exactLength)
                    return undefined;
                for (const entry of value) {
                    if (!Number.isInteger(entry) || entry < 0 || entry > 255)
                        return undefined;
                }
                return Uint8Array.from(value);
            }
        }
        catch {
            return undefined;
        }
        if (typeof value !== 'string')
            return undefined;
        const bytes = Buffer.from(value, 'base64');
        return bytes.length === exactLength ? new Uint8Array(bytes) : undefined;
    };
    const decodedPublicKey = (value) => {
        const bytes = decodedBytes(value, 33);
        return bytes !== undefined && isPublicKey(bytes) ? bytes : undefined;
    };
    const canonicalKeyBytes = (keyText) => {
        const bytes = decodedPublicKey(keyText);
        return bytes !== undefined && Buffer.from(bytes).toString('base64') === keyText ? bytes : undefined;
    };
    let entryCount = 0;
    let openEntries = 0;
    for (const sessionKey in sessionsRaw) {
        entryCount += 1;
        if (entryCount > MAX_SESSION_ENTRIES_PER_RECORD)
            return false;
        const entry = sessionsRaw[sessionKey];
        if (!isRecord(entry) || !isRecord(entry['indexInfo']))
            return false;
        // fix2452 (HB-660 addendum 19): the load guard refuses
        // a nested definitive field as corrupt-session, so the
        // shared domain predicate refuses it too — peerSessionInfo
        // answered a healthy session, and the encrypt/decrypt
        // pre-checks spoke for one, over a record the load
        // itself rejects.
        if (sessionEntryHasDefinitiveNested(entry))
            return false;
        if (!isIntegerInRange(entry['registrationId'], 1, MAX_REGISTRATION_ID))
            return false;
        const indexInfo = entry['indexInfo'];
        const baseKeyType = indexInfo['baseKeyType'];
        if (baseKeyType !== 1 && baseKeyType !== 2)
            return false;
        if (entry['pendingPreKey'] !== undefined && baseKeyType !== 1)
            return false;
        const baseKey = decodedPublicKey(indexInfo['baseKey']);
        if (baseKey === undefined || Buffer.from(baseKey).toString('base64') !== sessionKey)
            return false;
        const closed = indexInfo['closed'];
        if (!isValidClosedFlag(closed))
            return false;
        if (decodedPublicKey(indexInfo['remoteIdentityKey']) === undefined)
            return false;
        if (!isRecord(entry['currentRatchet']))
            return false;
        const ratchet = entry['currentRatchet'];
        const rootKey = decodedBytes(ratchet['rootKey'], 32);
        if (rootKey === undefined || isAllZeroBytes(rootKey))
            return false;
        if (!isRecord(ratchet['ephemeralKeyPair']))
            return false;
        const ephemeral = ratchet['ephemeralKeyPair'];
        const ephemeralPub = decodedPublicKey(ephemeral['pubKey']);
        const ephemeralPriv = decodedBytes(ephemeral['privKey'], 32);
        if (ephemeralPub === undefined || ephemeralPriv === undefined)
            return false;
        if (!(0, signal_store_js_1.isKeyPairConsistent)(ephemeralPub, ephemeralPriv))
            return false;
        if (!isWireCounter(ratchet['previousCounter']))
            return false;
        const pendingPreKey = entry['pendingPreKey'];
        if (pendingPreKey !== undefined) {
            if (!isRecord(pendingPreKey))
                return false;
            const pendingBaseKey = decodedPublicKey(pendingPreKey['baseKey']);
            if (pendingBaseKey === undefined ||
                !Buffer.from(pendingBaseKey).equals(Buffer.from(baseKey)) ||
                !isIntegerInRange(pendingPreKey['signedKeyId'], 1, MAX_KEY_ID) ||
                (pendingPreKey['preKeyId'] !== undefined && !isIntegerInRange(pendingPreKey['preKeyId'], 1, MAX_KEY_ID))) {
                return false;
            }
        }
        const chainsRaw = entry['_chains'];
        if (!isRecord(chainsRaw))
            return false;
        let chainCount = 0;
        for (const chainKeyText in chainsRaw) {
            void chainKeyText;
            chainCount += 1;
            if (chainCount > MAX_CHAINS_PER_SESSION_ENTRY)
                return false;
        }
        if (closed === -1 && chainCount === 0)
            return false;
        const lastRemote = ratchet['lastRemoteEphemeralKey'];
        const lastRemoteBytes = lastRemote === undefined || lastRemote === null ? undefined : decodedPublicKey(lastRemote);
        if (lastRemote !== undefined && lastRemote !== null && lastRemoteBytes === undefined)
            return false;
        let hasSendingChain = false;
        let hasAnySendingChain = false;
        let sendingChainKeyedByEphemeral = false;
        let hasCurrentReceivingChain = false;
        let currentReceivingChainHasMaterial = false;
        for (const chainKeyText in chainsRaw) {
            const chain = chainsRaw[chainKeyText];
            if (!isRecord(chain) || !isRecord(chain['chainKey']))
                return false;
            const chainType = chain['chainType'];
            if (chainType !== 1 && chainType !== 2)
                return false;
            const chainKeyBytes = canonicalKeyBytes(chainKeyText);
            if (chainKeyBytes === undefined)
                return false;
            const keyedByEphemeral = Buffer.from(chainKeyBytes).equals(Buffer.from(ephemeralPub));
            const keyedByLastRemote = lastRemoteBytes !== undefined && Buffer.from(chainKeyBytes).equals(Buffer.from(lastRemoteBytes));
            if (keyedByEphemeral && chainType !== 1)
                return false;
            if (keyedByLastRemote && chainType !== 2)
                return false;
            if (!isWireCounter(chain['chainKey']['counter']))
                return false;
            const chainCounter = chain['chainKey']['counter'];
            if (chainType === 1 && closed === -1 && chainCounter >= MAX_WIRE_COUNTER)
                return false;
            const keyMaterial = chain['chainKey']['key'];
            let materialBytes;
            if (keyMaterial !== undefined && keyMaterial !== null && keyMaterial !== false) {
                materialBytes = decodedBytes(keyMaterial, 32);
                if (materialBytes === undefined || isAllZeroBytes(materialBytes))
                    return false;
            }
            if (keyedByLastRemote) {
                hasCurrentReceivingChain = true;
                currentReceivingChainHasMaterial = materialBytes !== undefined;
            }
            if (chainType === 1) {
                hasAnySendingChain = true;
                if (keyedByEphemeral) {
                    sendingChainKeyedByEphemeral = true;
                    if (materialBytes !== undefined)
                        hasSendingChain = true;
                }
            }
            if (!isRecord(chain['messageKeys']))
                return false;
            let slotCount = 0;
            for (const slotKey in chain['messageKeys']) {
                slotCount += 1;
                if (slotCount > MAX_MESSAGE_KEYS_PER_CHAIN_LOAD)
                    return false;
                if (!/^(0|[1-9]\d*)$/.test(slotKey))
                    return false;
                const slotCounter = Number(slotKey);
                // HB-982 addendum 157: a slot AT the counter of
                // a receiving chain whose key material is gone
                // is the honest residue of a ratchet-step fill
                // (the buffered key for that counter on a chain
                // the step closed), not a resurrected consumed
                // key; the load and save guards draw the same
                // line.
                if (slotCounter > chainCounter)
                    return false;
                if (slotCounter === chainCounter && !(chainType === 2 && materialBytes === undefined))
                    return false;
                const slotBytes = decodedBytes(chain['messageKeys'][slotKey], 32);
                if (slotBytes === undefined || isAllZeroBytes(slotBytes))
                    return false;
            }
        }
        if (hasAnySendingChain && !sendingChainKeyedByEphemeral)
            return false;
        if (lastRemote !== undefined && lastRemote !== null && closed === -1) {
            if (!hasCurrentReceivingChain && pendingPreKey === undefined)
                return false;
            if (hasCurrentReceivingChain && !currentReceivingChainHasMaterial)
                return false;
        }
        if (closed === -1) {
            openEntries += 1;
            if (!hasSendingChain)
                return false;
        }
    }
    return entryCount > 0 && openEntries <= 1;
};
/**
 * Parse a sender-key distribution envelope (the wire/store shape
 * produced by encodeDistribution). Shared by the receive path and
 * by the sender-key state guard (HB-936): a stored snapshot that
 * does not parse through this exact function is not a distribution
 * a peer could ever accept.
 */
const parseDistributionEnvelope = (bytes) => {
    // HB-982 addendum 23: refuse oversize envelopes before the
    // decode + JSON.parse — a multi-megabyte pad field used to
    // be parsed in full only to yield the same fixed-size state.
    if (byteLengthOf(bytes) > MAX_DISTRIBUTION_ENVELOPE_BYTES) {
        throw new errors_js_1.SignalError('invalid-distribution', 'group distribution message exceeds the envelope size cap');
    }
    let parsed;
    try {
        parsed = JSON.parse(new TextDecoder().decode(bytes));
    }
    catch (err) {
        throw new errors_js_1.SignalError('invalid-distribution', `group distribution message is not valid data: ${describe(err)}`);
    }
    if (!isRecord(parsed) || parsed['v'] !== 1) {
        throw new errors_js_1.SignalError('invalid-distribution', 'group distribution message has an unsupported shape or version');
    }
    // HB-982 addendum 148: the envelope field set is closed,
    // like the group message envelope's. An unknown field —
    // a smuggled signingPrivateKey, a future field an older
    // receiver would silently ignore — is not a distribution
    // this version can vouch for.
    for (const envelopeKey of Object.keys(parsed)) {
        if (envelopeKey !== 'v' &&
            envelopeKey !== 'keyId' &&
            envelopeKey !== 'iteration' &&
            envelopeKey !== 'chainKey' &&
            envelopeKey !== 'signingPublicKey') {
            throw new errors_js_1.SignalError('invalid-distribution', 'group distribution message carries an unknown field');
        }
    }
    if (!isIntegerInRange(parsed['keyId'], 0, 0xffffffff)) {
        throw new errors_js_1.SignalError('invalid-distribution', 'group distribution keyId is out of range');
    }
    // HB-751: iteration == MAX_KEY_ID is rejected, not merely
    // out-of-range values — a chain parked at MAX can never
    // advance, because the first decrypt past it would persist
    // MAX + 1, a value the state loader itself refuses, bricking
    // the (group, sender) chain with no in-API recovery.
    if (!isIntegerInRange(parsed['iteration'], 0, MAX_KEY_ID - 1)) {
        throw new errors_js_1.SignalError('invalid-distribution', 'group distribution iteration is out of range');
    }
    const chainKey = decodeBase64Field(parsed['chainKey'], 32, 'chainKey');
    // HB-974 addendum 57: an all-zero chain key installs
    // a group chain anyone can derive message keys for
    // from public constants — refuse the distribution.
    if (isAllZeroBytes(chainKey)) {
        throw new errors_js_1.SignalError('invalid-distribution', 'group distribution chainKey is zero or erased-flash fill');
    }
    const signingField = parsed['signingPublicKey'];
    // HB-982 addendum 7: 33 bytes encode to at most 44 chars.
    if (typeof signingField !== 'string' || signingField.length > 44 || !BASE64_PATTERN.test(signingField)) {
        throw new errors_js_1.SignalError('invalid-distribution', 'group distribution signingPublicKey is not valid base64');
    }
    const signingPublicKey = new Uint8Array(Buffer.from(signingField, 'base64'));
    // HB-636 addendum 25: canonical encoding, like decodeBase64Field.
    if (encodeBase64(signingPublicKey) !== signingField) {
        throw new errors_js_1.SignalError('invalid-distribution', 'group distribution signingPublicKey is not canonical base64');
    }
    if (!isPublicKey(signingPublicKey)) {
        throw new errors_js_1.SignalError('invalid-distribution', 'group distribution signingPublicKey is not a valid curve public key');
    }
    return {
        keyId: parsed['keyId'],
        iteration: parsed['iteration'],
        chainKey,
        signingPublicKey,
        skippedMessageKeys: []
    };
};
/**
 * HB-627 addendum 8: advance a sender-key state's skipped-key
 * eviction watermark over one iteration whose message key was
 * dropped unused. Monotonic by construction — the watermark
 * never moves backwards, so a consumed iteration above it keeps
 * its replay verdict.
 */
const noteSkippedEviction = (state, evictedIteration) => {
    noteSkippedEvictionRange(state, evictedIteration, evictedIteration);
};
/**
 * HB-627 addendum 19: note one evicted-unused range. The
 * range records exactly what was shed; the scalar
 * watermark is then re-synced to the largest range end
 * still behind the oldest retained slot (the addendum 18
 * coherence both guards enforce), so a range noted past a
 * retained slot — a corrupt slot evicted mid-window —
 * never drags the scalar over a held key.
 */
const noteSkippedEvictionRange = (state, from, through) => {
    if (from > through)
        return;
    const base = state.skippedEvictedRanges ?? (0, signal_store_js_1.legacyEvictedRanges)(state.skippedEvictedThrough);
    state.skippedEvictedRanges = (0, signal_store_js_1.noteEvictedRange)(base, from, through);
    syncSkippedEvictionScalar(state);
};
const syncSkippedEvictionScalar = (state) => {
    const ranges = state.skippedEvictedRanges;
    if (ranges === undefined)
        return;
    const oldestRetained = state.skippedMessageKeys[0]?.iteration;
    let scalar = state.skippedEvictedThrough;
    if (scalar !== undefined && oldestRetained !== undefined && scalar >= oldestRetained) {
        scalar = undefined;
    }
    for (const range of ranges) {
        if (oldestRetained === undefined || range.through < oldestRetained) {
            scalar = scalar === undefined ? range.through : Math.max(scalar, range.through);
        }
    }
    if (scalar === undefined) {
        delete state.skippedEvictedThrough;
    }
    else {
        state.skippedEvictedThrough = scalar;
    }
};
/** Carry an existing state's eviction record onto its successor. */
const carrySkippedEvictions = (state, existing) => {
    const carried = existing.skippedEvictedRanges ?? (0, signal_store_js_1.legacyEvictedRanges)(existing.skippedEvictedThrough);
    if (carried.length === 0)
        return;
    const base = state.skippedEvictedRanges ?? (0, signal_store_js_1.legacyEvictedRanges)(state.skippedEvictedThrough);
    state.skippedEvictedRanges = (0, signal_store_js_1.mergeEvictedRanges)([...base, ...carried]);
    syncSkippedEvictionScalar(state);
};
/**
 * Same guard for sender-key states: every field the group paths are
 * about to feed into curve/HMAC primitives is shape-checked at load,
 * so damaged store data produces a structured error instead of a raw
 * TypeError from a Buffer helper or, worse, a silently wrong chain.
 * Shape is not consistency (HB-936 addenda 1-2): the distribution
 * snapshot must belong to this state, the signing private key must
 * be the pair of the public key, and skipped message keys must be
 * unique and behind the chain. Returns the validated one-read
 * snapshot (HB-1004 addendum 43); callers use it, never the stored
 * object they loaded.
 */
const assertSenderKeyState = (state, stateKey) => {
    // HB-1018 addendum 66: the state key is echoed into the
    // message and the context — sanitize the echo so a key
    // carrying a lone surrogate cannot make the error itself
    // ill-formed text.
    const echoedStateKey = (0, safe_render_js_1.toWellFormedText)(stateKey);
    const fail = (reason) => {
        throw new errors_js_1.SignalError('corrupt-sender-key-state', `stored sender-key state "${echoedStateKey}" is malformed: ${reason}`, {
            stateKey: echoedStateKey
        });
    };
    if (!isRecord(state))
        fail('state is not an object');
    // HB-1004 addendum 43: every field is read exactly once into a
    // local and the validated snapshot is RETURNED for the caller
    // to use. Callers used to re-read `existing.signingPublicKey`,
    // `existing.skippedMessageKeys`, `existing.keyId` and
    // `existing.signingPrivateKey` after this guard, so a stored
    // object whose getters changed between reads escaped as a raw
    // TypeError, retired the wrong sender-key id (reopening the
    // rollback guard), or minted over a live own state.
    // HB-1004 addendum 142: a throwing field getter is a
    // malformed stored state, refused through fail() like every
    // other shape violation here.
    const readState = (read) => {
        try {
            return read();
        }
        catch {
            return fail('state could not be read (an accessor threw)');
        }
    };
    // HB-729 addendum 50: the load guard read named fields
    // without closing the key set, so a typo'd key
    // (signingPrivatekey, skippedEvictedRange) was silently
    // dropped by the snapshot rebuild — an own state lost
    // its signing key and createGroupSession minted over
    // the live chain with no corrupt verdict. Close the
    // set at load, mirroring the save guard: an unknown
    // key is a corrupt state, never a dropped field.
    const assertClosedKeys = (record, allowed, what) => {
        for (const recordKey of readState(() => Object.keys(record))) {
            if (!allowed.has(recordKey)) {
                fail(`${what} carries an unknown key`);
            }
        }
    };
    assertClosedKeys(state, new Set([
        'keyId',
        'iteration',
        'chainKey',
        'signingPublicKey',
        'skippedMessageKeys',
        'skippedEvictedThrough',
        'skippedEvictedRanges',
        'signingPrivateKey',
        'distributionMessage'
    ]), 'state');
    const keyId = readState(() => state.keyId);
    const iteration = readState(() => state.iteration);
    const chainKey = readState(() => state.chainKey);
    const signingPublicKey = readState(() => state.signingPublicKey);
    const signingPrivateKey = readState(() => state.signingPrivateKey);
    const skippedRaw = readState(() => state.skippedMessageKeys);
    const distributionMessage = readState(() => state.distributionMessage);
    const skippedEvictedThrough = readState(() => state.skippedEvictedThrough);
    const skippedEvictedRangesRaw = readState(() => state.skippedEvictedRanges);
    // fix2220 (HB-695 addendum 22): the nested bytes and
    // arrays are judged like the top-level record — lawful
    // chain material beside a definitive field is a failed
    // read, not a sender-key state to encrypt under.
    if (hasDefinitiveRefusalFields(chainKey) ||
        hasDefinitiveRefusalFields(signingPublicKey) ||
        hasDefinitiveRefusalFields(signingPrivateKey) ||
        hasDefinitiveRefusalFields(distributionMessage) ||
        hasDefinitiveRefusalFields(skippedRaw) ||
        hasDefinitiveRefusalFields(skippedEvictedRangesRaw)) {
        fail('nested key material carries a definitive store refusal');
    }
    if (!isIntegerInRange(keyId, 0, 0xffffffff))
        fail('keyId is out of range');
    if (!isIntegerInRange(iteration, 0, MAX_KEY_ID))
        fail('iteration is out of range');
    // HB-627 addendum 8: the eviction watermark is shape-checked
    // like every other field — an out-of-domain or
    // not-behind-the-chain watermark would reclassify live
    // messages as evicted.
    if (skippedEvictedThrough !== undefined &&
        (!isIntegerInRange(skippedEvictedThrough, 0, MAX_KEY_ID) || skippedEvictedThrough >= iteration)) {
        fail('skippedEvictedThrough is out of range');
    }
    if (!isBytes(chainKey) || byteLengthOf(chainKey) !== 32)
        fail('chainKey must be 32 bytes');
    // HB-974 addendum 57: a stored chain key zeroed by
    // corruption is a corrupt state (receipt ->
    // redistribution heals), not a content failure
    // against a publicly derivable chain.
    if (isAllZeroBytes(chainKey))
        fail('chainKey is zero or erased-flash fill');
    if (!isPublicKey(signingPublicKey))
        fail('signingPublicKey must be a 33-byte prefixed curve public key');
    if (signingPrivateKey !== undefined && (!isBytes(signingPrivateKey) || byteLengthOf(signingPrivateKey) !== 32)) {
        fail('signingPrivateKey must be 32 bytes');
    }
    if (!isArrayValue(skippedRaw) || readState(() => skippedRaw.length) > MAX_SKIPPED_MESSAGE_KEYS) {
        fail(`skippedMessageKeys must be an array of at most ${MAX_SKIPPED_MESSAGE_KEYS} entries`);
    }
    // The guards above have proven these shapes; name the proven
    // types once for the consistency checks and snapshot below.
    const validKeyId = keyId;
    const validIteration = iteration;
    const validChainKey = chainKey;
    const validSigningPublicKey = signingPublicKey;
    const validSigningPrivateKey = signingPrivateKey;
    const validDistributionMessage = distributionMessage;
    const skippedMessageKeys = [];
    const skippedIterations = new Set();
    // HB-982 addendum 6: count while iterating — a hostile array
    // whose length claims 1 while its iterator yields 100_000
    // entries must hit the cap at entry 201, not after the walk.
    // HB-1004 addendum 157: the step's own done/value reads are
    // host code too — a custom iterator whose step getters throw
    // (or whose next() answers null) escaped raw past readState,
    // which only wrapped next() itself. Every step read goes
    // through readState, and a non-object step is the same
    // malformed-state verdict as any other shape violation.
    const skippedIterator = readState(() => skippedRaw[Symbol.iterator]());
    while (true) {
        const step = readState(() => skippedIterator.next());
        if (!isRecord(step))
            fail('skippedMessageKeys iterator yielded a malformed step');
        const stepRecord = step;
        const stepDone = readState(() => stepRecord['done']);
        if (stepDone)
            break;
        const entry = readState(() => stepRecord['value']);
        if (skippedMessageKeys.length >= MAX_SKIPPED_MESSAGE_KEYS) {
            fail(`skippedMessageKeys must be an array of at most ${MAX_SKIPPED_MESSAGE_KEYS} entries`);
        }
        if (isRecord(entry)) {
            assertClosedKeys(entry, new Set(['iteration', 'messageKey']), 'a skipped message key entry');
        }
        const entryIteration = readState(() => (isRecord(entry) ? entry.iteration : undefined));
        const entryMessageKey = readState(() => (isRecord(entry) ? entry.messageKey : undefined));
        // fix2220 (HB-695 addendum 22): a skipped message key
        // carrying a definitive field is judged like the
        // state's other nested bytes.
        if (hasDefinitiveRefusalFields(entryMessageKey)) {
            fail('a skipped message key carries a definitive store refusal');
        }
        if (!isIntegerInRange(entryIteration, 0, MAX_KEY_ID) || !isBytes(entryMessageKey) || byteLengthOf(entryMessageKey) !== 32) {
            fail('a skipped message key entry is malformed');
        }
        // HB-936 addendum 1: two entries for one iteration let the
        // same group ciphertext decrypt twice — consumption splices
        // a single entry, so the duplicate resurrects the message
        // key the first decrypt already spent.
        const validEntryIteration = entryIteration;
        const validEntryMessageKey = entryMessageKey;
        // HB-974 addendum 66: the group slot is the message
        // key itself — an all-zero slot decrypts under keys
        // derived from a public constant (the signature still
        // binds the sender, but the slot's own key must not
        // be a constant anyone can derive).
        if (isAllZeroBytes(validEntryMessageKey)) {
            fail('a skipped message key is zero or erased-flash fill');
        }
        if (skippedIterations.has(validEntryIteration)) {
            fail('skippedMessageKeys holds two entries for one iteration');
        }
        skippedIterations.add(validEntryIteration);
        // HB-936 addendum 2: a skipped entry at or ahead of the
        // chain iteration is equally a replay hole — the skipped
        // arm decrypts it without advancing the chain, and the
        // chain arm then derives the same message key again for
        // the redelivery. Production only ever buffers skipped
        // keys BEHIND the chain position.
        if (validEntryIteration >= validIteration) {
            fail('a skipped message key entry is not behind the chain iteration');
        }
        // HB-627 addendum 11: the list is oldest-first by
        // contract and every eviction takes the front. An
        // unsorted stored list made shift() evict the newest
        // key while the watermark claimed the older retained
        // keys were gone — disorder is corruption here, at
        // the load boundary the save guard mirrors.
        const previousSkipped = skippedMessageKeys[skippedMessageKeys.length - 1];
        if (previousSkipped !== undefined && validEntryIteration <= previousSkipped.iteration) {
            fail('skippedMessageKeys entries are not in ascending iteration order');
        }
        skippedMessageKeys.push({ iteration: validEntryIteration, messageKey: new Uint8Array(validEntryMessageKey) });
    }
    // HB-627 addendum 18: the watermark only ever advances over
    // iterations evicted UNUSED, so it always sits behind the
    // oldest retained skipped entry (the addendum 8 contract).
    // A watermark at or past a retained entry claims that
    // entry's key was evicted while the state still holds it —
    // the decrypt classification then answers no-sender-key
    // for a redelivery whose key is right here. The entries
    // were just proven ascending above, so the first one is
    // the oldest retained.
    const oldestSkippedEntry = skippedMessageKeys[0];
    if (skippedEvictedThrough !== undefined &&
        oldestSkippedEntry !== undefined &&
        skippedEvictedThrough >= oldestSkippedEntry.iteration) {
        fail('skippedEvictedThrough is not behind the oldest retained skipped entry');
    }
    // HB-627 addendum 19: the evicted ranges take the same
    // shape discipline — bounded, integer bounds behind
    // the chain, sorted and disjoint, and never covering
    // a retained slot.
    let skippedEvictedRanges;
    if (skippedEvictedRangesRaw !== undefined) {
        if (!isArrayValue(skippedEvictedRangesRaw)) {
            fail('skippedEvictedRanges must be an array of evicted ranges');
        }
        skippedEvictedRanges = [];
        let previousRangeThrough = -1;
        const rangesIterator = readState(() => skippedEvictedRangesRaw[Symbol.iterator]());
        while (true) {
            const step = readState(() => rangesIterator.next());
            if (!isRecord(step))
                fail('skippedEvictedRanges iterator yielded a malformed step');
            const stepRecord = step;
            if (readState(() => stepRecord['done']))
                break;
            if (skippedEvictedRanges.length >= signal_store_js_1.MAX_EVICTED_RANGES) {
                fail('skippedEvictedRanges exceeds the written range cap');
            }
            const entry = readState(() => stepRecord['value']);
            if (isRecord(entry)) {
                assertClosedKeys(entry, new Set(['from', 'through']), 'a skipped-key eviction range');
            }
            const rangeFrom = readState(() => (isRecord(entry) ? entry['from'] : undefined));
            const rangeThrough = readState(() => (isRecord(entry) ? entry['through'] : undefined));
            if (!isIntegerInRange(rangeFrom, 0, MAX_KEY_ID) ||
                !isIntegerInRange(rangeThrough, 0, MAX_KEY_ID) ||
                rangeFrom > rangeThrough ||
                rangeThrough >= validIteration ||
                rangeFrom <= previousRangeThrough) {
                fail('a skipped-key eviction range is malformed');
            }
            previousRangeThrough = rangeThrough;
            skippedEvictedRanges.push({ from: rangeFrom, through: rangeThrough });
        }
        for (const entry of skippedMessageKeys) {
            if ((0, signal_store_js_1.evictedRangesContain)(skippedEvictedRanges, entry.iteration)) {
                fail('a skipped-key eviction range covers a retained skipped entry');
            }
        }
        // HB-627 addendum 26: the watermark must cohere with
        // the ranges (see senderEvictionCoherent) — an
        // incoherent pair inverts replay-vs-evicted
        // classification for the iterations between them.
        if (!(0, signal_store_js_1.senderEvictionCoherent)(skippedEvictedRanges, skippedEvictedThrough, oldestSkippedEntry?.iteration)) {
            fail('skippedEvictedThrough does not cohere with skippedEvictedRanges');
        }
    }
    if (validDistributionMessage !== undefined) {
        if (!isBytes(validDistributionMessage) || byteLengthOf(validDistributionMessage) <= 0) {
            fail('distributionMessage must be non-empty bytes');
        }
        // HB-936: a non-empty snapshot is not enough — garbage bytes
        // passed this guard, were handed back verbatim by
        // createGroupSession, and every peer rejected them, so group
        // onboarding stayed dead until a rotation. The snapshot must
        // parse as the same v:1 distribution envelope the receive
        // path accepts.
        let snapshot;
        try {
            snapshot = parseDistributionEnvelope(validDistributionMessage);
        }
        catch {
            fail('distributionMessage is not a valid distribution envelope');
        }
        if (snapshot === undefined)
            fail('distributionMessage is not a valid distribution envelope');
        const validSnapshot = snapshot;
        // HB-936 addendum 1: parseable is still not consistent. A
        // snapshot captured from a DIFFERENT chain (another group,
        // a pre-rotation state) parses cleanly, is handed to peers
        // verbatim, and onboards them onto a chain this state will
        // never encrypt under — group onboarding dead until a
        // rotation, exactly the HB-936 failure one level up. The
        // snapshot's key id and signing key must be THIS state's;
        // its iteration and chain key legitimately lag behind.
        if (validSnapshot.keyId !== validKeyId ||
            byteLengthOf(validSnapshot.signingPublicKey) !== byteLengthOf(validSigningPublicKey) ||
            !validSnapshot.signingPublicKey.every((byte, index) => byte === validSigningPublicKey[index])) {
            fail('distributionMessage does not belong to this sender-key state');
        }
        // HB-936 addendum 4: keyId/signing agreement is still not
        // ancestry. A snapshot whose chainKey/iteration came from
        // another chain (partial restore, corrupt slot) onboarded
        // peers onto a chain this state never encrypts under, and
        // re-processing the same snapshot could not heal it. The
        // snapshot may lag, never lead; within one chain-jump
        // budget its chainKey must step forward onto this state's
        // chainKey. A larger lag is accepted unverified: stepping
        // an unbounded gap on every load would let a stored
        // iteration turn the guard itself into the resource sink,
        // and a genuine snapshot that old is indistinguishable
        // from a foreign one without the walk (recorded residue).
        if (validSnapshot.iteration > validIteration) {
            fail('distributionMessage iteration is ahead of this sender-key state');
        }
        const lag = validIteration - validSnapshot.iteration;
        if (lag <= MAX_CHAIN_JUMP) {
            let stepped = validSnapshot.chainKey;
            for (let step = 0; step < lag; step++) {
                stepped = engine_api_js_1.engine.crypto.calculateMAC(Buffer.from(stepped), Buffer.from([0x02]));
            }
            if (byteLengthOf(stepped) !== byteLengthOf(validChainKey) || !stepped.every((byte, index) => byte === validChainKey[index])) {
                fail('distributionMessage chainKey is not an ancestor of this sender-key state');
            }
        }
    }
    if (validSigningPrivateKey !== undefined) {
        // HB-974 addendum 75: the pair probe below proves
        // consistency, not secrecy — a publicly derivable
        // signing private key (zero-derived, clamp twin,
        // uniform fill) signs and verifies perfectly under
        // its own derived public key, so a permissive host
        // store could hand this guard a state anyone can
        // forge group signatures for. The store boundary
        // refuses the family at save (addenda 67/72); the
        // load guard refuses it here too, before the probe.
        if ((0, signal_store_js_1.isPubliclyDerivablePrivateKey)(validSigningPrivateKey)) {
            fail('signingPrivateKey is publicly derivable key material, not a private key');
        }
        // HB-936 addendum 1: a 32-byte private key that is not the
        // pair of signingPublicKey passed the shape check, encrypted
        // happily, and produced group ciphertext every peer rejected
        // as invalid — the sender could never tell its own stored
        // state was the broken half. Prove the pair by signing a
        // fixed probe and verifying it under the stored public key.
        let pairWhole = false;
        try {
            const probe = new TextEncoder().encode('sender-key signing pair probe');
            const signature = engine_api_js_1.engine.curve.calculateSignature(Buffer.from(validSigningPrivateKey), Buffer.from(probe));
            pairWhole = engine_api_js_1.engine.curve.verifySignature(Buffer.from(validSigningPublicKey), Buffer.from(probe), Buffer.from(signature));
        }
        catch {
            pairWhole = false;
        }
        if (!pairWhole) {
            fail('signingPrivateKey is not the pair of signingPublicKey');
        }
    }
    const snapshotState = {
        keyId: validKeyId,
        iteration: validIteration,
        chainKey: new Uint8Array(validChainKey),
        signingPublicKey: new Uint8Array(validSigningPublicKey),
        skippedMessageKeys,
        ...(skippedEvictedThrough !== undefined ? { skippedEvictedThrough: skippedEvictedThrough } : {}),
        ...(skippedEvictedRanges !== undefined ? { skippedEvictedRanges } : {})
    };
    if (validSigningPrivateKey !== undefined) {
        snapshotState.signingPrivateKey = new Uint8Array(validSigningPrivateKey);
    }
    if (validDistributionMessage !== undefined) {
        snapshotState.distributionMessage = new Uint8Array(validDistributionMessage);
    }
    return snapshotState;
};
/**
 * Copies of key records handed back to callers (HB-559 facet): the
 * SignalStore contract allows a store to keep a saved record by
 * reference, so returning the very object that was saved would let a
 * caller mutate stored key material by mutating its result. Every
 * provider return value carrying key material or a snapshot is a
 * fresh copy — the same pattern createSignedPreKeyRaw already used.
 */
const copyPreKeyRecord = (record) => {
    // One read per field (HB-1004 addendum 24): a changing getter
    // must not splice halves of two different records together.
    const keyId = record.keyId;
    const keyPair = record.keyPair;
    const publicKey = keyPair.publicKey;
    const privateKey = keyPair.privateKey;
    return {
        keyId,
        keyPair: {
            publicKey: new Uint8Array(publicKey),
            privateKey: new Uint8Array(privateKey)
        }
    };
};
const copySignedPreKeyRecord = (record) => {
    const signature = record.signature;
    return {
        ...copyPreKeyRecord(record),
        signature: new Uint8Array(signature)
    };
};
/** Copy a holder snapshot so callers and the store never alias the cached arrays (HB-1044 addendum 1). */
const copyGroupHolders = (holders) => ({
    keyId: holders.keyId,
    holders: [...holders.holders],
    ...(holders.previousHolders !== undefined ? { previousHolders: [...holders.previousHolders] } : {}),
    ...(holders.holderAccounts !== undefined ? { holderAccounts: [...holders.holderAccounts] } : {})
});
class EngineSignalProvider {
    kind = 'engine';
    store;
    storage;
    identityReady;
    /**
     * Whether this provider instance has itself established the
     * identity it serves (a bootstrap attempt, a seed, or a reseed
     * in this process). HB-967: a seed that finds a DIVERGENT stored
     * identity on its first touch is looking at state a previous
     * life left behind mid-pairing (creds saved, signal store not —
     * or the reverse), not at an identity this instance chose, so
     * the seed heals it; once this instance has established an
     * identity, later seeds keep the fill-empty-slots discipline.
     */
    identityEstablishedInProcess = false;
    /**
     * Settles when the reseed currently in flight finishes, however
     * it finishes (Batch C 3.0.10 reseed design, HB-917 / HB-863
     * add. 1–3): `ensureIdentity` joins this promise instead of
     * serving the pre-reseed memo, so a concurrent reader or signer
     * can never observe the replaced identity once the store holds
     * the new one. Never rejects — joiners re-read the store state
     * the reseed actually left behind.
     */
    reseedInFlight;
    /**
     * Per-key operation chains serialising load-modify-save cycles over
     * shared store state (peer sessions, sender-key chains, pre-key
     * minting). Without them, two concurrent operations on the same
     * key snapshot the same state and the later save silently rolls
     * the chain back: group sends then reuse one message key for two
     * ciphertexts, group receives resurrect already-consumed message
     * keys (replay), and concurrent pre-key mints hand out the same
     * key ids with different key material (HB-528 addendum, run-1445).
     * An entry deletes itself when its chain drains, so the map only
     * ever holds keys with work in flight — it cannot grow unboundedly.
     */
    opChains = new Map();
    /** HB-1059: running + queued operations per chain key, for the depth cap. Entries delete themselves at zero. */
    opChainDepths = new Map();
    /**
     * The chain key of the operation currently executing, carried
     * across its awaits (HB-913 addendum 2): `ensureIdentity` must
     * know when it is called from INSIDE a peer-chain operation,
     * because joining an in-flight reseed from there closes a wait
     * cycle — the reseed's sweep queues its removals on that same
     * peer chain, behind the very operation waiting for the reseed.
     * Instance-owned (never module-level), per the dual-package rule.
     */
    // HB-1059 addendum 3: the chain context carries the
    // operation's abandonment flag beside its key. When the
    // caller's wait times out, the operation is marked
    // abandoned; its persist checkpoints (below) then refuse
    // to write, so a decrypt that settles after its caller
    // gave up does not consume the message key whose
    // plaintext the settled race discarded.
    // HB-1059 addendum 4: a persist already past its
    // checkpoint when the timeout wins still lands — the
    // checkpoint cannot un-call the store. Persist sites
    // therefore register a rollback restoring the
    // pre-persist record, and the chain runs the
    // rollbacks (reverse order) after the abandoned
    // operation settles, before the next operation on
    // the chain reads the record.
    chainContext = new node_async_hooks_1.AsyncLocalStorage();
    /** Peer chains whose operation is currently awaiting the identity bootstrap (HB-913 addendum 5). */
    identityBootstrapWaiters = new Set();
    /**
     * Sender-key ids this provider has already replaced per
     * (group, sender) state key (HB-695). Key ids are random, so a
     * distribution carrying a retired id can only be a delayed
     * backlog copy of a chain the sender has abandoned; accepting it
     * would roll the receiver back off the live chain. Bounded to
     * the last few ids per state key and to the sender-key state
     * budget overall. The list is also persisted through the
     * store's optional retired-ids slot whenever the store offers
     * one (HB-695 addendum 2) and hydrated back on first use per
     * state key, so a provider restart over the same store does
     * not forget it; with a store that omits the slot the list is
     * in-memory only and a restart narrows the protection.
     */
    retiredSenderKeyIds = new Map();
    /** State keys whose retired list has been hydrated from the store's durable slot. */
    retiredHydrated = new Set();
    /**
     * HB-627 addendum 9: prune tombstones per session address —
     * what the record prune evicted unused, mirrored so the
     * decrypt pre-check classifies a pruned message as
     * corrupt-skipped-key instead of replayed/decrypt-failed.
     * Persisted through the store's optional tombstone slot and
     * hydrated on first use per address (the HB-695 pattern);
     * bounded per address and overall (invariant A).
     */
    sessionPruneTombstones = new Map();
    /** Addresses whose tombstones have been hydrated from the store's durable slot. */
    tombstonesHydrated = new Set();
    /**
     * HB-627 addendum 34 (fix1720): addresses whose tombstone
     * load failure was already surfaced for the current
     * failure episode, so a persistent store fault seams
     * once per address instead of once per decrypt. An entry
     * clears when hydration next succeeds; the set is
     * bounded like the hydrated memo it shadows.
     */
    tombstoneLoadFailuresNoted = new Set();
    /**
     * HB-627 addendum 10: the tail of each address's tombstone
     * persist chain. Persists are fire-and-forget behind the
     * in-memory merge, and two unserialised writes could land
     * out of order — a slow earlier write overwriting the
     * newer list and regressing a slot's evictedThrough, so a
     * restart read a pruned message as replayed instead of
     * corrupt-skipped-key. Each persist queues behind the
     * address's previous one and snapshots the map only when
     * its turn runs, so durable writes are monotonic in the
     * order the merges happened. An entry removes itself when
     * its chain settles, keeping the map inside the address
     * budget of the tombstone maps it serves.
     */
    // HB-1059 addendum 2: one in-flight persist per address
    // plus a dirty flag, never a chain of queued full-list
    // writes — a slow slot used to accumulate one redundant
    // write per eviction note.
    tombstonePersists = new Map();
    // HB-695 addendum 12: state keys whose durable retired-id
    // slot read back shape-corrupt. The distribution in hand
    // is the healing artefact: it proceeds on the in-memory
    // list, and the slot is overwritten with the merged list
    // once the distribution's state save has landed.
    // HB-695 addendum 15: bounded to 1,000 keys with oldest
    // eviction, like every sibling memo — a store whose
    // retired slot stays corrupt and whose overwrite keeps
    // failing otherwise left one permanent entry per
    // (group, sender) pair on a long-lived provider.
    retiredSlotHealOwed = new Set();
    /**
     * HB-1048 addendum 3: distribution chain-key mismatch
     * refusals per state key (insertion-ordered, oldest
     * evicted past the per-key cap; state keys evicted
     * oldest-first past the overall budget). A memo hit
     * refuses the identical distribution against the
     * identical stored chain without re-running the
     * verification walk. In-memory only: a restart simply
     * re-walks once and re-memoises.
     */
    distributionRefusals = new Map();
    /**
     * fix1345 (HB-1090): negative cache of forged-msg
     * archived-trial verdicts. A forged ratchet message
     * with a fresh ephemeral and a high counter made the
     * engine fill up to 2000 message keys per stored
     * session before the MAC failed — closed sessions
     * included — and the failed record was never stored,
     * so the identical stanza repeated at the same cost.
     * The key names the stanza (ephemeral, counters,
     * body hash) and the archived set's fingerprint, so
     * a state change re-trials; bounded, oldest evicted.
     */
    archivedTrialRefusals = new Map();
    /**
     * HB-1090 addendum 4: per-session fresh-chain trial
     * verdicts under the archived-trial cache key (stanza +
     * record + tombstones) — an identical repeat answers
     * each session's trial from here instead of re-paying
     * its DH + MAC walk. Bounded like the refusal memo.
     */
    freshChainTrialVerdicts = new Map();
    /**
     * HB-1090 addendum 3: negative cache of forged group
     * envelopes. A validly signed envelope at iteration
     * state+1000 with a garbage body paid the full
     * 1001-step chain fill (2002 MACs) on every identical
     * repeat — the failed state is never saved, so the
     * fill re-ran without bound and the non-strike
     * verdict never escalated. The key binds the envelope
     * bytes and the stored chain state (keyId, iteration,
     * chain key, signing key, eviction watermark/ranges),
     * so a state change re-trials; bounded, oldest
     * evicted; in-memory only.
     */
    groupRefillRefusals = new Map();
    /**
     * fix1323 (HB-1048 addendum 7): verification-walk
     * results per state key. The walk's outcome — the
     * chain key at the claimed iteration and the derived
     * skipped tail — depends only on the stored chain
     * and the target iteration, never on the
     * distribution's claimed chain key, yet the refusal
     * memo keyed on that claimed key: a one-byte variant
     * of a refused fork re-ran the full 100_000-step
     * walk. The walk result is cached per (stored chain,
     * target iteration) so variants compare against the
     * cached walk. Bounded per state key and overall,
     * oldest evicted; in-memory only.
     */
    distributionWalks = new Map();
    /**
     * fix1324 (HB-1048 addendum 8): incremental
     * duplicate-slot sync walks. A demoted genuine copy
     * whose chain cannot prove itself against the live
     * chain re-walked the whole gap on every decrypt —
     * the 'left' verdict was never cached, and the gap
     * only grows. The furthest walked chain key per
     * copy chain is remembered, so the next sync resumes
     * where the last walk stopped instead of re-proving
     * from the frozen copy position. Bounded, oldest
     * evicted; in-memory only.
     */
    senderKeySyncWalks = new Map();
    /**
     * HB-1048 addendum 10: sparse chain-key ladders for the
     * distribution verification walks — a rung every 4096
     * steps, so a later target below the furthest walked
     * iteration resumes from the nearest rung instead of
     * re-walking the whole shared prefix (chain keys step
     * forward only, so the furthest checkpoint alone cannot
     * serve a smaller target). Keyed per (stateKey, chain);
     * bounded per key and overall, oldest evicted.
     */
    distributionWalkLadders = new Map();
    /**
     * Recorded holders of our own group sender-key chains
     * (HB-1044 addendum 1), cached per group and persisted
     * through the store's optional holders slot whenever the
     * store offers one, so departure detection survives a
     * provider restart over the same store; with a store that
     * omits the slot the snapshot is in-memory only. Bounded
     * to the sender-key state budget overall.
     */
    groupSenderKeyHolders = new Map();
    /** Groups whose holder snapshot has been hydrated from the store's durable slot. */
    groupHoldersHydrated = new Set();
    /**
     * Highest one-time pre-key id this provider has minted or observed
     * in the store (HB-528 addendum facet 2). The engine deletes a
     * one-time pre-key after a successful pkmsg decrypt, so the stored
     * max can SHRINK below an id already published in an earlier
     * bundle; allocating from the stored max alone would re-mint that
     * id with different material while the old bundle is still out
     * there, and a peer building a session from the stale bundle
     * encrypts to a private key the store no longer holds. The mark
     * only ever advances. It is also persisted through the store's
     * optional high-water slot whenever a batch is minted through a
     * publishing entry point (HB-528 facet 3), so a fresh instance
     * over the same store re-seeds it
     * from the persisted value — including ids that were consumed in
     * a previous life and are no longer visible in the stored id set.
     * With a store that omits the slot the mark is in-memory only and
     * does not survive a restart; the bundled store implements it.
     */
    oneTimePreKeyHighWater = INITIAL_PRE_KEY_START_ID - 1;
    /**
     * Highest one-time pre-key id handed out through a PUBLISHING
     * entry point — the public generator or a published bundle
     * (HB-619). The bootstrap seed batch is deliberately not counted:
     * those ids are unpublished inventory, never placed in a bundle,
     * so re-minting one cannot strand a peer holding it. Ids from the
     * publishing paths, by contrast, may already be in a peer's hands;
     * re-minting one overwrites the private key a live bundle points
     * at, so the public generator refuses any range that overlaps a
     * still-stored published id at or below this mark. An id that has
     * been consumed (removed from the store by a successful decrypt)
     * may be minted again: no live bundle can still reference it.
     */
    publishedPreKeyHighWater = INITIAL_PRE_KEY_START_ID - 1;
    /**
     * True when THIS instance minted the bootstrap seed batch
     * (HB-619 addendum 3): proof the store held no pre-keys when
     * the instance started, so no earlier life can have published
     * an id that is still stored — the seed range is then this
     * instance's own unpublished inventory and the slot-absent
     * floor in `generatePreKeysLocked` must not treat it as
     * previously published material.
     */
    seedPreKeysMinted = false;
    /**
     * HB-976 addendum 1: a signed pre-key minted to REPLACE an
     * existing one (bootstrap heal, reseed, superseded re-mint,
     * public mint) has not been published by any bundle yet. The
     * bundle's explicit-rotation flag never saw those mints, so a
     * healed store reported `signedPreKeyChanged: false` and the
     * client's sufficient-count path skipped the upload that
     * would replace the server's unverifiable bundle. Set by the
     * replacement mints, cleared when a publication bundle hands
     * the current signed pre-key out.
     */
    unpublishedSignedPreKeyMint = false;
    /**
     * HB-976 addendum 1: the signed pre-key the last publication
     * bundle on this instance handed out. A bundle whose current
     * record differs from it reports the change even when the
     * mint that produced it happened outside the rotation path
     * (or a rotated bundle failed after minting).
     */
    lastBundleSignedPreKey;
    /**
     * The one-time pre-key id the last FLAGGED one-key bundle
     * handed out PER RECOVERING PEER (HB-980, addendum 1): while
     * that key is still stored it has not been consumed, so the
     * next flagged (recovery-receipt) bundle FOR THE SAME PEER
     * re-offers it instead of minting — see ownPreKeyBundleLocked.
     * The peer binding is the safety condition: re-offering one
     * key to two different peers means the second peer's pre-key
     * message fails `signal/missing-pre-key` once the first
     * consumes it (the HB-528 addendum rule the unbound reuse
     * violated). Only flagged mints are recorded, so a key a
     * publication bundle handed out is never re-offered. Bounded
     * (invariant A): at most 64 peers are remembered, oldest
     * evicted first — an evicted peer simply mints on its next
     * receipt. In-memory only, like the other marks: a fresh
     * instance mints once per peer, then reuses. A caller that
     * names no peer shares the single `undefined` slot, which is
     * why the contract requires recovery callers to name theirs.
     */
    lastBundlePreKeyByPeer = new Map();
    operationTimeoutMs;
    onStoreFailure;
    // The default store carries no onEvict hook by design: eviction
    // observability is a host seam, not a provider default. A host
    // that needs to know when a session or pre-key is evicted
    // constructs its own InMemorySignalStore({ onEvict }) — for
    // example forwarding into its BlackBox — and passes it here; the
    // client invents no default sink for it (no fitting client event
    // exists, and BlackBox is host-attached). The default path still
    // counts every eviction, readable via evictionCounts().
    constructor(store = new memory_store_js_1.InMemorySignalStore(), options = {}) {
        // HB-773: the default parameter only covers `undefined`; a
        // null (or otherwise non-object) options value would deref
        // into a raw TypeError on the reads below, without a `code`.
        if (!isRecord(options)) {
            throw new errors_js_1.SignalError('invalid-argument', 'EngineSignalProvider options must be an object', {
                received: options === null ? 'null' : isArrayValue(options) ? 'array' : typeof options
            });
        }
        // HB-729 addendum 32: an unknown option key is a typo
        // that silently dropped what it named — an
        // `operationTimeoutMS` bound never applied, an
        // `onStoreFailur` seam never fired. Refuse it like
        // the store's own options boundary.
        let optionKeys;
        try {
            optionKeys = Object.keys(options);
        }
        catch {
            throw new errors_js_1.SignalError('invalid-argument', 'EngineSignalProvider options could not be read');
        }
        for (const optionKey of optionKeys) {
            if (optionKey !== 'operationTimeoutMs' && optionKey !== 'onStoreFailure') {
                // HB-982 addendum 174: cap the refused
                // key's echo in message and context alike.
                throw new errors_js_1.SignalError('invalid-argument', `EngineSignalProvider options carry an unknown key "${(0, safe_render_js_1.sliceWellFormed)(optionKey, 512)}"`, {
                    key: (0, safe_render_js_1.sliceWellFormed)(optionKey, 512)
                });
            }
        }
        // HB-975 addendum 24: the store is validated at the same
        // boundary — an array or null store used to construct
        // cleanly and fail generically at the first identity load.
        if (!isRecord(store)) {
            throw new errors_js_1.SignalError('invalid-argument', 'EngineSignalProvider store must be a signal store object', {
                received: store === null ? 'null' : isArrayValue(store) ? 'array' : typeof store
            });
        }
        // fix2269 (HB-975 addendum 97): a lawful store carrying
        // a definitive field is a store the host declared
        // failed, not one to serve identity from.
        if (hasDefinitiveRefusalFields(store)) {
            throw new errors_js_1.SignalError('invalid-argument', 'EngineSignalProvider store carries a definitive refusal');
        }
        // HB-975 addendum 53: the REQUIRED slots were never
        // validated — a store missing them (or carrying a
        // non-function in one) constructed cleanly and failed
        // generically at the first operation instead of at this
        // boundary. Each required slot is read once, guarded
        // like the optional slots below, and must be a function.
        for (const slot of [
            'loadIdentity',
            'saveIdentity',
            'loadRegistrationId',
            'saveRegistrationId',
            'loadPreKey',
            'savePreKey',
            'removePreKey',
            'preKeyIds',
            'loadSignedPreKey',
            'saveSignedPreKey',
            'loadSession',
            'saveSession',
            'loadPeerIdentity',
            'savePeerIdentity',
            'loadSenderKeyState',
            'saveSenderKeyState'
        ]) {
            let slotValue;
            try {
                slotValue = store[slot];
            }
            catch {
                throw new errors_js_1.SignalError('invalid-argument', `EngineSignalProvider store.${slot} could not be read`, { slot });
            }
            if (!isLiveFunction(slotValue)) {
                throw new errors_js_1.SignalError('invalid-argument', `EngineSignalProvider store.${slot} must be a function`, {
                    slot,
                    received: slotValue === null ? 'null' : typeof slotValue
                });
            }
            // fix2325 (HB-975 addendum 110): the method function
            // itself is judged too — a lawful slot carrying a
            // definitive field is a slot the host declared
            // failed, not one to serve identity from.
            if (hasDefinitiveRefusalFields(slotValue)) {
                throw new errors_js_1.SignalError('invalid-argument', `EngineSignalProvider store.${slot} carries a definitive refusal`, { slot });
            }
        }
        // HB-975 addendum 18: an optional store slot that is
        // present but not a function is a host misconfiguration,
        // not an absent slot — the high-water mark silently never
        // persisted while the host believed it did. Refuse it
        // here, on the raw store, before adoption drops it.
        // HB-1004 addendum 150: each optional slot is read ONCE
        // here and the pinned value is handed to adoption — a
        // second read let a flipping getter throw raw out of
        // the constructor after validation had passed.
        const pinnedSlots = {};
        for (const slot of [
            'signedPreKeyIds',
            'sessionAddresses',
            'peerIdentityIds',
            'removeSession',
            'removePeerIdentity',
            'loadPreKeyHighWater',
            'savePreKeyHighWater',
            'loadRetiredSenderKeyIds',
            'saveRetiredSenderKeyIds',
            'loadGroupSenderKeyHolders',
            'saveGroupSenderKeyHolders',
            'loadSessionPruneTombstones',
            'saveSessionPruneTombstones',
            // HB-975 addendum 87: the fourteenth optional slot
            // joins the validated+ pinned set — it was the one
            // slot a non-function, revoked callable, or
            // throwing getter could occupy silently.
            'senderKeyStateKeys',
            // HB-795 addendum 93: the message-secret slot and
            // the ids-only enumeration join the same set.
            'saveMessageSecret',
            'loadMessageSecret',
            'removeMessageSecret',
            'listIds'
        ]) {
            let slotValue;
            try {
                slotValue = store[slot];
            }
            catch {
                throw new errors_js_1.SignalError('invalid-argument', `EngineSignalProvider store.${slot} could not be read`, { slot });
            }
            if (slotValue !== undefined && !isLiveFunction(slotValue)) {
                throw new errors_js_1.SignalError('invalid-argument', `EngineSignalProvider store.${slot} must be a function when present`, {
                    slot,
                    received: typeof slotValue
                });
            }
            // fix2325 (HB-975 addendum 110): an optional slot's
            // method function takes the same judgement as a
            // required one, before adoption pins it.
            if (slotValue !== undefined && hasDefinitiveRefusalFields(slotValue)) {
                throw new errors_js_1.SignalError('invalid-argument', `EngineSignalProvider store.${slot} carries a definitive refusal`, { slot });
            }
            pinnedSlots[slot] = slotValue;
        }
        this.store = adoptSignalStore(store, pinnedSlots);
        this.storage = new EngineStorageAdapter(this.store, () => this.ensureIdentity(), (address, evictions) => this.noteSessionPruneEvictions(address, evictions), () => this.operationAbandoned(), (rollback) => {
            this.chainContext.getStore()?.abandonRollbacks.push(rollback);
        }, (error) => this.noteStoreFailure(error));
        // HB-1004 addendum 122: the option reads are guarded — a
        // throwing getter escaped raw from the constructor instead
        // of the structured invalid-argument verdict below.
        let configured;
        let onStoreFailureRaw;
        try {
            configured = options.operationTimeoutMs;
            onStoreFailureRaw = options.onStoreFailure;
        }
        catch {
            throw new errors_js_1.SignalError('invalid-argument', 'EngineSignalProvider options could not be read');
        }
        // HB-773 addendum 2: a defined timeout that is not a
        // finite positive number used to fall through to the
        // 30s default silently — the host believed its bound
        // applied while operations ran under another. Refuse
        // it like the onStoreFailure seam below; only an
        // omitted value takes the default.
        if (configured !== undefined && (typeof configured !== 'number' || !Number.isFinite(configured) || configured <= 0)) {
            throw new errors_js_1.SignalError('invalid-argument', 'EngineSignalProvider options.operationTimeoutMs must be a finite positive number', {
                received: configured === null ? 'null' : typeof configured
            });
        }
        // HB-773 addendum 1: a fractional timeout below 0.5 rounded
        // to 0, and every operation then raced a 0ms timer into
        // `signal/lock-timeout`. A positive configured value means
        // "bound the wait", never "fail instantly", so the rounded
        // value floors at 1ms.
        this.operationTimeoutMs =
            configured !== undefined && Number.isFinite(configured) && configured > 0
                ? Math.min(Math.max(1, Math.round(configured)), MAX_TIMER_MS)
                : DEFAULT_OPERATION_TIMEOUT_MS;
        const onStoreFailure = onStoreFailureRaw;
        // HB-773 addendum 1: a non-function seam was accepted
        // silently and every call site swallowed the resulting
        // TypeError, so the host believed failures were being
        // reported when nothing could ever be delivered. Refuse
        // the misconfiguration at construction, like the other
        // host hooks in this tree. HB-1004 addendum 223: a
        // revoked callable is the same dead seam — typeof
        // accepts it and no invocation can ever land — so the
        // verdict probes liveness, not just typeof.
        if (onStoreFailure !== undefined && !isLiveFunction(onStoreFailure)) {
            throw new errors_js_1.SignalError('invalid-argument', 'EngineSignalProvider options.onStoreFailure must be a function', {
                received: typeof onStoreFailure
            });
        }
        // fix2269 (HB-975 addendum 97): the same judgement for
        // the seam itself — a lawful hook carrying a definitive
        // field is a seam the host declared failed.
        if (onStoreFailure !== undefined && hasDefinitiveRefusalFields(onStoreFailure)) {
            throw new errors_js_1.SignalError('invalid-argument', 'EngineSignalProvider options.onStoreFailure carries a definitive refusal');
        }
        // HB-775 addendum 8 (fix1804): bind the seam to the
        // options object it was read from — a method hook
        // keeping its counter on `this` wrote to the provider.
        // HB-775 addendum 32 (fix1968): a hook whose bind
        // throws (a shadowed or throwing bind accessor) passes
        // the liveness verdict above and then exploded raw
        // from the constructor; the bind failure is the same
        // invalid-argument verdict as a non-function seam.
        try {
            this.onStoreFailure = onStoreFailure?.bind(options);
        }
        catch {
            throw new errors_js_1.SignalError('invalid-argument', 'EngineSignalProvider options.onStoreFailure could not be bound');
        }
    }
    /**
     * Retry a store write that failed after a successful decrypt
     * (HB-660 addendum 1) and, if it still fails, surface the
     * failure on the host seam as `signal/store-failed`. Never
     * throws: the decrypt already won its plaintext, and neither a
     * failing store nor a failing host callback may take it back.
     * The unwritten state is simply stale — a redelivery decrypts
     * against it again, exactly as if this delivery had not run.
     * Returns true when the write eventually landed, false when it
     * still fails — the caller needs that answer to decide whether
     * a write deferred on this failure (HB-660 addendum 3) may run.
     */
    /**
     * Deliver one failure to the host seam (HB-676 addendum 26):
     * the callback is documented as ignoring throws, and a host
     * seam is naturally async — a returned promise that rejects
     * must be swallowed too, or it escapes as an unhandled
     * rejection from a path that already won its plaintext. A
     * thenable whose `then` getter itself throws is treated the
     * same as a synchronous throw: ignored.
     */
    noteStoreFailure(error) {
        try {
            const returned = this.onStoreFailure?.(error);
            // HB-676 addendum 127: settle through the single-read
            // helper directly. Pre-reading `.then` here to gate
            // the call consumed the one read the helper's
            // discipline allows — a thenable whose `then`
            // getter answers a function once and then changes
            // its answer was classified thenable here and
            // non-thenable there, so its settlement (and its
            // rejection) was never attached. The helper already
            // settles plain results trivially.
            (0, thenable_js_1.settleThenable)(returned);
        }
        catch {
            // The plaintext won; a host callback never takes it back.
        }
    }
    /**
     * HB-1059 addendum 4: capture a one-time pre-key
     * record before a removal retry and answer the
     * rollback that re-saves it. A capture failure
     * answers a rollback that surfaces the failure
     * rather than guessing the key material.
     */
    async capturePreKeyForRollback(id) {
        let prior;
        let captured = true;
        try {
            prior = await this.store.loadPreKey(id);
        }
        catch {
            captured = false;
        }
        return async () => {
            if (!captured) {
                throw new errors_js_1.SignalError('store-failed', 'pre-key rollback capture failed before the removal; the consumed key could not be restored', {
                    keyId: id
                });
            }
            if (prior !== undefined) {
                await this.store.savePreKey(prior);
            }
        };
    }
    async retryStoreWrite(write, firstError, context, rollback) {
        // HB-1059 addendum 3: a post-decrypt write retry is a
        // persist checkpoint too — an abandoned operation
        // writes nothing and reports the write as not landed,
        // so writes deferred on it stay deferred.
        if (this.operationAbandoned())
            return false;
        // HB-1059 addendum 4: a retry write already in
        // flight when abandonment lands is undone by its
        // registered rollback on the chain.
        if (rollback !== undefined) {
            this.chainContext.getStore()?.abandonRollbacks.push(rollback);
        }
        try {
            await write();
            return true;
        }
        catch {
            this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `session store write failed after a successful decrypt: ${describe(firstError)}`, context));
            return false;
        }
    }
    /**
     * Race `operation` against the operation timeout (HB-577). The
     * underlying operation is NOT cancelled — a store call cannot be
     * un-called — so the serial chain still waits for its real
     * settlement before the next operation runs; only the caller's
     * wait is bounded, with a structured `signal/lock-timeout`. The
     * timer is cleared on settlement, so no timer outlives its call.
     */
    withOperationTimeout(operation, label, context) {
        let timer;
        const timeout = new Promise((_resolve, reject) => {
            timer = setTimeout(() => {
                // HB-1059 addendum 3: the race is about to
                // settle against the operation — mark it
                // abandoned BEFORE rejecting, so every
                // persist checkpoint the operation reaches
                // from here on refuses to write.
                if (context !== undefined)
                    context.abandoned = true;
                reject(new errors_js_1.SignalError('lock-timeout', `signal operation "${label}" did not settle within ${this.operationTimeoutMs}ms`, {
                    operation: label,
                    timeoutMs: this.operationTimeoutMs
                }));
            }, this.operationTimeoutMs);
        });
        return Promise.race([operation, timeout]).finally(() => {
            if (timer !== undefined)
                clearTimeout(timer);
        });
    }
    /**
     * A per-operation storage view for one engine call (HB-719):
     * the device the engine's trust check must consult travels with
     * the cipher/builder itself (DeviceHintStorageView), so concurrent
     * operations for different devices can never clobber each other.
     * This replaces withPeerDeviceHint (removed): its shared hint
     * field plus bounded wait let two hinted operations overlap and
     * read each other's device, and its global chain was the wedge
     * HB-693 had to bound in the first place — with the hint carried
     * per operation there is no chain left to wedge. Per-peer
     * serialisation still holds via serializeOp (`peer:<address>`).
     */
    storageForDevice(deviceId, sinks) {
        return new DeviceHintStorageView(this.storage, deviceId, sinks);
    }
    /**
     * Load-side validation of the one-time pre-key id space
     * (HB-625 addendum 3): a host store may hand back ids or the
     * high-water mark as strings, and the provider must reject that
     * shape HERE, before any arithmetic — a string id concatenated
     * into a start id silently re-mints published keys, and a string
     * mark blinds the re-mint guard after a restart. Store failures
     * on these slots are wrapped as structured SignalErrors
     * (HB-702), never leaked as raw host errors.
     */
    async loadValidatedPreKeyIds() {
        let raw;
        try {
            raw = await this.store.preKeyIds();
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            // HB-1004 addendum 332: store failures on the
            // pre-key slots classify as store-failed, like
            // every sibling store path — prekey-failed hid
            // the store outage from retry logic.
            throw new errors_js_1.SignalError('store-failed', `failed to read the stored pre-key ids: ${describe(err)}`);
        }
        if (!isArrayValue(raw)) {
            throw new errors_js_1.SignalError('corrupt-pre-key', 'the store returned a non-array pre-key id list');
        }
        // HB-1004 addendum 36: build the returned list during
        // validation. Returning the store's live array let a
        // changing element getter poison the high-water mark with
        // a value that was never validated.
        // HB-982 addendum 38: dedupe during the walk and cap the
        // UNIQUE ids — the raw-count cap refused an enumeration
        // of 10.001 copies of one id (the leading-zero adapter
        // keys enumerate the same id repeatedly) and wedged
        // minting. A separate examined budget keeps a lying
        // iterator bounded.
        const ids = [];
        const seen = new Set();
        let examined = 0;
        // HB-1004 addendum 150: iterating a Proxy-array whose
        // element read throws escaped raw — the enumeration is
        // unreadable, which is this site's corrupt verdict.
        try {
            for (const id of raw) {
                examined += 1;
                if (examined > MAX_PRE_KEY_ID_ENUMERATION * 10) {
                    throw new errors_js_1.SignalError('corrupt-pre-key', 'the store returned too many pre-key ids');
                }
                if (!isIntegerInRange(id, 0, MAX_KEY_ID)) {
                    throw new errors_js_1.SignalError('corrupt-pre-key', `the store returned an invalid pre-key id: ${echoRejectedSignalValue(id)}`, {
                        keyId: echoRejectedSignalValue(id)
                    });
                }
                if (seen.has(id)) {
                    continue;
                }
                // HB-982 addendum 6: cap the enumeration itself (counted
                // during iteration), aligned with the bundled store.
                if (ids.length >= MAX_PRE_KEY_ID_ENUMERATION) {
                    throw new errors_js_1.SignalError('corrupt-pre-key', 'the store returned too many pre-key ids');
                }
                seen.add(id);
                ids.push(id);
            }
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('corrupt-pre-key', 'the store returned a pre-key id list that could not be read');
        }
        return ids;
    }
    async loadValidatedPreKeyHighWater() {
        // HB-1004 addendum 128: pin the capability once under a
        // guard — a throwing loadPreKeyHighWater getter escaped
        // raw from the typeof check. Unreadable is a load failure.
        let loadMark;
        try {
            loadMark = this.store.loadPreKeyHighWater;
        }
        catch (err) {
            throw new errors_js_1.SignalError('store-failed', `failed to load the pre-key high-water mark: ${describe(err)}`);
        }
        if (typeof loadMark !== 'function')
            return undefined;
        let raw;
        try {
            raw = await loadMark.call(this.store);
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            // HB-860 addendum 1: the bundled adapter's load throws
            // `auth-state/corrupt-record` when the STORED TEXT is
            // unparseable — and both minting paths call this load
            // before any save, so wrapping it as a failure locked
            // replenishment forever: the HB-860 save-side heal
            // (treat a corrupt stored mark as absent and overwrite
            // it) could never be reached. Treat the corrupt mark as
            // absent here too: the callers seed from the stored ids
            // and the next persist overwrites the corrupt text with
            // a valid mark. Only this exact adapter code is healed —
            // a store that RETURNS a wrong-shaped value still hits
            // the validation below (HB-625 addendum 3), and every
            // other load failure keeps the HB-702 wrap.
            if (isCorruptRecordError(err))
                return undefined;
            throw new errors_js_1.SignalError('store-failed', `failed to load the pre-key high-water mark: ${describe(err)}`);
        }
        if (raw === undefined)
            return undefined;
        if (!isIntegerInRange(raw, 0, MAX_KEY_ID)) {
            throw new errors_js_1.SignalError('corrupt-pre-key', `the stored pre-key high-water mark is invalid: ${echoRejectedSignalValue(raw)}`, {
                mark: echoRejectedSignalValue(raw)
            });
        }
        return raw;
    }
    /**
     * Load-side validation of the signed pre-key id enumeration
     * (HB-864): mirrors `loadValidatedPreKeyIds` — a host store's
     * ids are untrusted shape until checked here, and store
     * failures wrap as structured SignalErrors (HB-702). Returns
     * undefined when the store offers no enumeration, so the
     * caller can fall back to probing.
     */
    async loadValidatedSignedPreKeyIds() {
        if (typeof this.store.signedPreKeyIds !== 'function')
            return undefined;
        let raw;
        try {
            raw = await this.store.signedPreKeyIds();
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to read the stored signed pre-key ids: ${describe(err)}`);
        }
        if (!isArrayValue(raw)) {
            throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'the store returned a non-array signed pre-key id list');
        }
        // HB-1004 addendum 36: same one-pass snapshot as the
        // one-time id enumeration above — the sweep must iterate
        // the validated values, not a second read of a live array.
        // HB-982 addendum 55: dedupe during the walk and cap the
        // UNIQUE ids (the addendum 38 discipline) — 1.001 copies
        // of one id forced the probing fallback, and 1.000 copies
        // made the reseed sweep load the same signed key 1.000
        // times. A separate examined budget keeps a lying
        // iterator bounded.
        const ids = [];
        const seen = new Set();
        let examined = 0;
        // HB-1004 addendum 150: same unreadable-enumeration
        // wrap as the one-time id walk above.
        try {
            for (const id of raw) {
                examined += 1;
                if (examined > MAX_SIGNED_PRE_KEY_ID_ENUMERATION * 10) {
                    throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'the store returned too many signed pre-key ids');
                }
                if (!isIntegerInRange(id, 0, MAX_KEY_ID)) {
                    throw new errors_js_1.SignalError('corrupt-signed-pre-key', `the store returned an invalid signed pre-key id: ${echoRejectedSignalValue(id)}`, {
                        keyId: echoRejectedSignalValue(id)
                    });
                }
                if (seen.has(id)) {
                    continue;
                }
                if (ids.length >= MAX_SIGNED_PRE_KEY_ID_ENUMERATION) {
                    throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'the store returned too many signed pre-key ids');
                }
                seen.add(id);
                ids.push(id);
            }
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'the store returned a signed pre-key id list that could not be read');
        }
        return ids;
    }
    /**
     * The next signed pre-key id verified empty above a floor
     * (HB-966 addenda 2–3): enumerate when the store offers it,
     * then probe occupancy as the fallback and the belt. A mint
     * may only land on an id a probe actually found empty —
     * when the probe budget runs out first, the caller fails
     * structured instead of minting over the live record the
     * exhausted probe was still looking at (addendum 3: the
     * rotation loop exited on its cap with the candidate still
     * occupied and minted over it, stranding every in-flight
     * pkmsg built from that record's published bundle). Every
     * "next id" mint (rotation, the bootstrap heal, the reseed
     * mints) funnels through here, so a stale current read can
     * never name a live id as the mint target again.
     */
    async nextVerifiedEmptySignedPreKeyId(floorKeyId) {
        let candidate = floorKeyId + 1;
        const storedIds = await this.loadValidatedSignedPreKeyIds();
        if (storedIds !== undefined) {
            for (const storedId of storedIds) {
                if (storedId >= candidate)
                    candidate = storedId + 1;
            }
        }
        let probes = 0;
        let sawCorruptOccupant = false;
        for (;;) {
            // HB-1059 addendum 13 (fix1577): the probe loop
            // checkpoints abandonment before every store
            // read. Without it a caller that already timed
            // out left this loop probing a slow store to
            // the enumeration cap, holding the prekeys
            // chain against the next operation — and then
            // minted a signed pre-key nobody asked for.
            if (this.operationAbandoned()) {
                throw new errors_js_1.SignalError('lock-timeout', 'signed pre-key probe abandoned after the caller timed out', {
                    keyId: candidate
                });
            }
            if (!isIntegerInRange(candidate, 1, MAX_KEY_ID)) {
                // HB-870 addendum 3: id-space exhaustion is the
                // provider's own state, not a caller error —
                // answer the exhaustion code the probe budget
                // below already uses, not invalid-argument.
                throw new errors_js_1.SignalError('signed-pre-key-id-exhausted', 'signed pre-key id cannot advance past the maximum key id', {
                    keyId: floorKeyId
                });
            }
            let occupant;
            let occupantLoadFailed = false;
            try {
                occupant = await this.store.loadSignedPreKey(candidate);
            }
            catch (err) {
                // HB-976 addendum 3: a healable load throw on
                // the probed slot is a corrupt occupant whose
                // material cannot be read — stepped over
                // below like a malformed record with key
                // material, never minted over and never a
                // wedge. Exhaustion then reports the
                // corruption. Other structured failures keep
                // propagating.
                if (!isHealableSignedPreKeyLoadThrow(err)) {
                    if (isSignalError(err))
                        throw err;
                    throw new errors_js_1.SignalError('store-failed', `failed to load the signed pre-key: ${describe(err)}`);
                }
                occupantLoadFailed = true;
            }
            if (occupant === undefined && !occupantLoadFailed) {
                return candidate;
            }
            if (occupantLoadFailed) {
                sawCorruptOccupant = true;
            }
            // A malformed occupant is a corrupt record (HB-800),
            // not a live key: counting it as an ordinary
            // occupant exhausted the probe budget and
            // misdiagnosed corruption as id exhaustion. A
            // record with no key pair at all holds no key
            // material to protect — the slot is verified-empty
            // of a usable key and minting over it heals the
            // store. A record WITH key material that fails the
            // shape guard is stepped over, and exhaustion then
            // reports the corruption, not exhaustion.
            if (!occupantLoadFailed) {
                try {
                    assertStoredSignedPreKey(occupant);
                }
                catch (err) {
                    if (signalCodeOf(err) !== 'signal/corrupt-signed-pre-key')
                        throw err;
                    const keyPair = isRecord(occupant) ? occupant.keyPair : undefined;
                    if (!isRecord(keyPair)) {
                        return candidate;
                    }
                    sawCorruptOccupant = true;
                }
            }
            probes += 1;
            if (probes > MAX_SIGNED_PRE_KEY_ID_ENUMERATION) {
                if (sawCorruptOccupant) {
                    throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key record is malformed', {
                        keyId: floorKeyId
                    });
                }
                throw new errors_js_1.SignalError('signed-pre-key-id-exhausted', 'no verified-empty signed pre-key id within the probe budget; refusing to mint over a live signed pre-key', { keyId: floorKeyId });
            }
            candidate += 1;
        }
    }
    async saveValidatedPreKeyHighWater(mark) {
        if (typeof this.store.savePreKeyHighWater !== 'function')
            return;
        try {
            await this.store.savePreKeyHighWater(mark);
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to persist the pre-key high-water mark: ${describe(err)}`);
        }
    }
    /**
     * Queue `operation` after every previously queued operation for
     * `key` settles and return its RAW result promise. The stored
     * tail never rejects, so one failed operation cannot poison the
     * chain for the next caller; the failure itself is delivered
     * through the result only, and the result settles only when the
     * operation itself settles. Callers that merely need to bound
     * their own wait use serializeOp instead; the identity bootstrap
     * memoises this raw promise so the memo is freed by the body's
     * own settlement — never by a wait timeout expiring while the
     * body is still writing (HB-577 addendum, HB-799).
     */
    chainOp(key, operation, startDeadline, context) {
        // HB-1059: the chain had no depth cap, so one slow
        // store let callers queue operations (and their
        // pinned snapshots) without bound. Past the cap the
        // refusal is the same lock-timeout a wait expiry
        // answers — the operation never queues.
        const depth = this.opChainDepths.get(key) ?? 0;
        if (depth >= MAX_OP_CHAIN_DEPTH) {
            return Promise.reject(new errors_js_1.SignalError('lock-timeout', `signal operation queue for "${key}" is full`, {
                operation: `chain:${key}`,
                timeoutMs: this.operationTimeoutMs
            }));
        }
        this.opChainDepths.set(key, depth + 1);
        const previous = this.opChains.get(key) ?? Promise.resolve();
        const result = previous.then(() => {
            // HB-1059: an operation whose start deadline
            // passed while it sat in the queue never runs.
            // The timeout used to bound only the caller's
            // wait, so the queued body executed later as a
            // zombie — consuming a message key its caller
            // had given up on, and the redelivery answered
            // replayed-message. An operation that already
            // started still runs to settlement: a store
            // call cannot be un-called.
            // fix1322 (HB-1059 addendum 9): the start
            // deadline is monotonic — a wall-clock jump
            // forward used to kill a healthy queued
            // operation, and a jump backward let a zombie
            // body run past the caller's bound.
            if (startDeadline !== undefined && performance.now() >= startDeadline) {
                throw new errors_js_1.SignalError('lock-timeout', `signal operation "chain:${key}" did not settle within ${this.operationTimeoutMs}ms`, { operation: `chain:${key}`, timeoutMs: this.operationTimeoutMs });
            }
            return this.chainContext.run(context ?? { key, abandoned: false, abandonRollbacks: [] }, operation);
        });
        // HB-1059 addendum 4: an abandoned operation's
        // in-flight persists landed before it settled —
        // run their rollbacks now, on this chain, before
        // the tail settles and the next operation reads
        // the record. Reverse registration order unwinds
        // stacked persists back to the pre-operation
        // record. A rollback failure is noted on the
        // host seam, never thrown into the chain.
        const settleWithRollbacks = async () => {
            if (context === undefined || !context.abandoned || context.abandonRollbacks.length === 0) {
                return;
            }
            const rollbacks = context.abandonRollbacks.splice(0).reverse();
            await this.chainContext.run(context, async () => {
                for (const rollback of rollbacks) {
                    try {
                        await rollback();
                    }
                    catch (err) {
                        this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `abandoned-operation rollback failed: ${describe(err)}`, {
                            operation: context.key
                        }));
                    }
                }
            });
        };
        const tail = result.then(settleWithRollbacks, settleWithRollbacks);
        this.opChains.set(key, tail);
        void tail.then(() => {
            const remaining = (this.opChainDepths.get(key) ?? 1) - 1;
            if (remaining <= 0) {
                this.opChainDepths.delete(key);
            }
            else {
                this.opChainDepths.set(key, remaining);
            }
            if (this.opChains.get(key) === tail) {
                this.opChains.delete(key);
            }
        });
        return result;
    }
    /** Run `operation` after every previously queued operation for `key` settles. */
    serializeOp(key, operation) {
        // HB-1059: the caller's wait bound doubles as the
        // start deadline — an operation that has not started
        // by then is cancelled, never run as a zombie. An
        // operation that HAS started is marked abandoned
        // when the wait expires (addendum 3): it still runs
        // to settlement on its chain, but its persist
        // checkpoints refuse to write, so the settlement
        // cannot consume what the caller already gave up on.
        const context = { key, abandoned: false, abandonRollbacks: [] };
        return this.withOperationTimeout(this.chainOp(key, operation, performance.now() + this.operationTimeoutMs, context), `chain:${key}`, context);
    }
    /** Whether the running chain operation's caller already timed out (HB-1059 addendum 3). */
    operationAbandoned() {
        return this.chainContext.getStore()?.abandoned === true;
    }
    /**
     * Raw signed pre-key creation: generate, sign with the identity key,
     * save. Shared by ensureIdentity and the public methods — it must
     * never call ensureIdentity itself, because ensureIdentity runs it
     * from inside its own memoised bootstrap promise and awaiting that
     * promise from within would deadlock.
     */
    async createSignedPreKeyRaw(identity, keyId, replacesExisting = false) {
        // HB-873: validate the id HERE, at the raw mint every path
        // funnels through. The public generator checks its own
        // argument, but the reseed path computes its next id as
        // (current + 1) with no check — at the top of the id space
        // that minted a record under 2^31, an id no engine lookup
        // can ever serve, and the poisoned record then became the
        // "current" signed pre-key whose own bundle check failed
        // forever. Reject before anything is generated or saved.
        // HB-870 addendum 2: the raw mint is the funnel every path
        // shares, so the [1, MAX] range is enforced here too — no
        // internal caller may mint the unpublishable id 0 either.
        if (!isIntegerInRange(keyId, 1, MAX_KEY_ID)) {
            throw new errors_js_1.SignalError('invalid-argument', `signed pre-key id must be an integer in [1, ${MAX_KEY_ID}]: ${echoRejectedSignalValue(keyId)}`, {
                keyId: echoRejectedSignalValue(keyId)
            });
        }
        try {
            const generated = engine_api_js_1.engine.keyhelper.generateSignedPreKey({ pubKey: Buffer.from(identity.publicKey), privKey: Buffer.from(identity.privateKey) }, keyId);
            const record = {
                keyId: generated.keyId,
                keyPair: {
                    publicKey: new Uint8Array(generated.keyPair.pubKey),
                    privateKey: new Uint8Array(generated.keyPair.privKey)
                },
                signature: new Uint8Array(generated.signature)
            };
            // HB-1059 addendum 13 (fix1577): an abandoned
            // operation mints nothing — the checkpoint sits
            // between generation and the save, so an
            // abandonment landing after the probe returned
            // still cannot persist a zombie signed pre-key.
            if (this.operationAbandoned()) {
                throw new errors_js_1.SignalError('lock-timeout', 'signed pre-key mint abandoned after the caller timed out', {
                    keyId
                });
            }
            // HB-1004 addendum 332: a store failure on the
            // save is store-failed, not prekey-failed — the
            // generation succeeded and only the store is
            // down, which is what retry logic keys on.
            try {
                await this.store.saveSignedPreKey(record);
            }
            catch (err) {
                if (isSignalError(err))
                    throw err;
                throw new errors_js_1.SignalError('store-failed', `failed to persist the signed pre-key: ${describe(err)}`);
            }
            // HB-976 addendum 1: a replacement mint is unpublished
            // until a publication bundle hands it out.
            if (replacesExisting) {
                this.unpublishedSignedPreKeyMint = true;
            }
            return {
                keyId: record.keyId,
                keyPair: {
                    publicKey: new Uint8Array(record.keyPair.publicKey),
                    privateKey: new Uint8Array(record.keyPair.privateKey)
                },
                signature: new Uint8Array(record.signature)
            };
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('prekey-failed', `failed to generate signed pre-key: ${describe(err)}`);
        }
    }
    /** Raw one-time pre-key batch creation; same no-ensureIdentity rule as above. */
    async createPreKeysRaw(startId, count) {
        const records = [];
        try {
            for (let offset = 0; offset < count; offset += 1) {
                // Minting is synchronous curve work per key (keygen
                // plus the store's pair-consistency proof on save):
                // a full batch run back-to-back starves the host
                // event loop for over a second, and a transport
                // liveness window shorter than the batch then
                // terminates a healthy connection mid-mint. Yield
                // to the macrotask queue every few keys so timers
                // and socket I/O keep their cadence; the batch
                // still completes as one serialized operation.
                if (offset > 0 && offset % 2 === 0) {
                    await new Promise((resolve) => {
                        setImmediate(resolve);
                    });
                }
                // HB-1059 addendum 16 (fix1716): an abandoned
                // operation mints nothing further — without a
                // checkpoint the batch loop kept minting and
                // saving the whole batch after the caller
                // timed out, holding the prekeys chain while
                // the next operation on it spent its own
                // start deadline. Keys already saved stay
                // unpublished inventory (the stored-ids floor
                // refuses their re-mint), exactly as the
                // signed mint's checkpoint leaves its probe.
                if (this.operationAbandoned()) {
                    throw new errors_js_1.SignalError('lock-timeout', 'pre-key batch mint abandoned after the caller timed out', {
                        keyId: startId + offset
                    });
                }
                const generated = engine_api_js_1.engine.keyhelper.generatePreKey(startId + offset);
                const record = {
                    keyId: generated.keyId,
                    keyPair: {
                        publicKey: new Uint8Array(generated.keyPair.pubKey),
                        privateKey: new Uint8Array(generated.keyPair.privKey)
                    }
                };
                // HB-1004 addendum 332: a store failure on
                // the save is store-failed, not
                // prekey-failed (see the signed mint).
                try {
                    await this.store.savePreKey(record);
                }
                catch (err) {
                    if (isSignalError(err))
                        throw err;
                    throw new errors_js_1.SignalError('store-failed', `failed to persist the pre-key: ${describe(err)}`);
                }
                // The caller gets a copy, never the saved object itself
                // (HB-559 facet): with a live-reference store the two
                // would otherwise be the same record.
                records.push(copyPreKeyRecord(record));
            }
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('prekey-failed', `failed to generate pre-keys: ${describe(err)}`);
        }
        // Every minted id advances the in-memory high-water mark past
        // the whole batch so no later bundle can re-mint any of these
        // ids. The mark is NOT persisted here: the raw path also mints
        // the bootstrap seed batch, which is unpublished inventory —
        // persisting it would make the persisted mark (and therefore
        // the HB-619 guard seeded from it) treat seed ids as
        // published. The publishing entry points persist the mark
        // themselves after minting through this helper.
        if (count > 0 && startId + count - 1 > this.oneTimePreKeyHighWater) {
            this.oneTimePreKeyHighWater = startId + count - 1;
        }
        return records;
    }
    /**
     * Persist the PUBLISHED high-water mark after a publishing mint
     * (HB-702: wrapped, never raw). Only the published mark belongs
     * in the slot: the guard seeded from it (HB-619 addendum 1) must
     * refuse exactly the ids that left this provider in a bundle or
     * a public batch — the bootstrap seed ids the raw path also
     * advanced the in-memory mark past are unpublished inventory and
     * stay re-mintable.
     */
    async persistPreKeyHighWater() {
        await this.saveValidatedPreKeyHighWater(this.publishedPreKeyHighWater);
    }
    /**
     * Seed the identity and registrationId from an external authority
     * (the client's loaded credentials, HB-733) BEFORE the provider
     * bootstraps its own. The seed only fills EMPTY store slots: a
     * store that already holds an identity or registrationId keeps
     * it. Without this, a provider created with an empty store
     * generates a random identity that diverges from the identity
     * the session's credentials advertise (the migration path
     * derives the signal identity from the creds; the native path
     * must agree with it).
     *
     * The seed is serialised against the identity bootstrap on the
     * 'identity' chain (HB-799): the bootstrap body runs on the same
     * chain, so a seed and a bootstrap can never interleave their
     * store reads and writes and leave the store holding one
     * identity with a signed pre-key signed by another. A seed that
     * arrives while a bootstrap is in flight waits for that attempt
     * to settle, then acts on the final state — if the bootstrap
     * produced an identity the seed leaves it alone, and if the
     * bootstrap FAILED the seed still lands instead of being
     * silently dropped, so the next bootstrap reads the seeded
     * identity rather than generating a random one.
     */
    async seedIdentity(seed) {
        // One-read snapshot (HB-1004 addendum 43): the locked body
        // compares and saves these exact bytes, never a re-read of
        // the caller's object after validation.
        // HB-1004 addendum 122: a throwing seed getter is the
        // corrupt-identity verdict, never a raw escape.
        let snapshot;
        try {
            // HB-975 addendum 43: the seed container itself must be
            // a record — an array carrying identity/registrationId
            // as properties is not a seed.
            if (!isRecord(seed)) {
                throw new errors_js_1.SignalError('corrupt-identity', 'the identity seed must be an object');
            }
            // fix2073 (HB-729 addendum 59): closed key set, read
            // once — the identity checked here is the identity
            // validated below.
            const identityRaw = seed.identity;
            assertIdentitySeedClosedKeys(seed, identityRaw);
            snapshot = {
                identity: assertStoredIdentity(identityRaw),
                registrationId: assertStoredRegistrationId(seed.registrationId)
            };
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('corrupt-identity', 'the identity seed could not be read');
        }
        // Captured synchronously at call time: an attempt already in
        // flight is queued AHEAD of this seed on the identity chain,
        // so awaiting it inside the locked body can never deadlock
        // against an attempt queued behind the seed.
        const inFlight = this.identityReady;
        return this.serializeOp('identity', () => this.seedIdentityLocked(snapshot, inFlight));
    }
    async seedIdentityLocked(seed, inFlight) {
        if (inFlight) {
            // The bootstrap's outcome is not the seed's outcome: a
            // failed attempt frees the memo and may have written
            // nothing, so the seed proceeds to fill whatever slots
            // are still empty either way.
            await inFlight.then(() => undefined, () => undefined);
        }
        try {
            // HB-1004 addendum 48: snapshot the stored identity
            // through the shape guard before comparing. The raw
            // record's fields were read twice each (.length, then
            // .some), so a getter that changed between reads made
            // a divergent stored identity compare equal to the
            // seed and the HB-967 heal never ran; a malformed
            // record also escaped as store-failed instead of the
            // corrupt-identity diagnosis every other load path
            // gives. The snapshot is the only value compared,
            // swept, or served from here on.
            const loadedIdentity = await this.store.loadIdentity();
            const existingIdentity = loadedIdentity === undefined ? undefined : assertStoredIdentity(loadedIdentity);
            const existingRegistrationId = await this.store.loadRegistrationId();
            const identityDiverges = existingIdentity !== undefined &&
                (existingIdentity.publicKey.length !== seed.identity.publicKey.length ||
                    existingIdentity.publicKey.some((byte, index) => byte !== seed.identity.publicKey[index]) ||
                    existingIdentity.privateKey.length !== seed.identity.privateKey.length ||
                    existingIdentity.privateKey.some((byte, index) => byte !== seed.identity.privateKey[index]));
            const registrationDiverges = existingRegistrationId !== undefined && existingRegistrationId !== seed.registrationId;
            if ((identityDiverges || registrationDiverges) && !this.identityEstablishedInProcess) {
                // HB-967: the store already holds a DIFFERENT identity
                // than the credentials this seed carries. The two
                // writes that were supposed to land together (creds
                // in finishPairing / applyMigration, identity in the
                // signal store) were split by a crash, and the plain
                // fill-empty discipline above would keep the stale
                // identity forever: the handshake advertises the
                // creds identity while every bundle is signed by the
                // stored one, and no load-time path ever noticed.
                // On a fresh provider (nothing established in this
                // process yet) the seed is the authority — follow
                // the reseed discipline: replace the pair, and mint
                // a fresh signed pre-key under the seed identity
                // when the stored record was signed by the replaced
                // one. Once this instance has established an
                // identity itself, a divergent seed stays a no-op
                // (the HB-799 discipline) — replacing then is what
                // reseedIdentity is for.
                const identity = {
                    publicKey: new Uint8Array(seed.identity.publicKey),
                    privateKey: new Uint8Array(seed.identity.privateKey)
                };
                // HB-967 addendum 3: the heal is all-or-nothing, like
                // the reseed (HB-863). The identity and registration
                // id saves land BEFORE the sweep, so a transient store
                // fault mid-heal used to strand the seed identity
                // beside the replaced identity's sessions and pins —
                // and a retry then found no divergence left and
                // resolved as a no-op, sealing the corpses in. Roll
                // both values back on any failure so a retry sees the
                // divergence again and runs the whole heal; the
                // rollback is best-effort and never masks the
                // original error.
                try {
                    await this.store.saveIdentity(identity);
                    // Same memo discipline as the reseed path (HB-917):
                    // the store now holds the seed identity, so a
                    // captured bootstrap memo must stop being served.
                    this.freeIdentityMemo(inFlight);
                    await this.store.saveRegistrationId(seed.registrationId);
                    if (identityDiverges && existingIdentity !== undefined) {
                        // HB-967 addendum 1: "follow the reseed discipline"
                        // means ALL of it. The heal used to replace the
                        // identity and mint one fresh signed pre-key, but
                        // left every established 1:1 session and peer pin
                        // bound to the replaced identity (the ratchet MAC
                        // covers both identity keys, so those records are
                        // corpses whose Bad MAC is classified as a content
                        // failure — no strike escalation, no retry
                        // receipt, no self-heal, ever) and left every older
                        // signed pre-key signed by the replaced identity
                        // wedged behind the never-re-mint rule. Run the
                        // same two sweeps the reseed path runs (HB-861,
                        // HB-890). A registration-id-only divergence keeps
                        // its sessions: the MAC does not cover that value.
                        // A load refused as corrupt-signed-pre-key
                        // names a record foreign to the seed
                        // identity: the pair is not whole, and the
                        // witness sweep below re-mints it by
                        // enumerated id — skipping this block
                        // loses nothing the sweep does not cover.
                        // HB-976 addendum 3: a healable load throw
                        // (including a snapshot refusal, which used
                        // to escape into the heal rollback) skips
                        // this block exactly like the structured
                        // refusal — the witness sweep below covers
                        // the unreadable record.
                        let currentSignedPreKey;
                        try {
                            const loadedSignedPreKey = await this.store.loadSignedPreKey();
                            currentSignedPreKey =
                                loadedSignedPreKey === undefined ? undefined : snapshotSignedPreKeyRecord(loadedSignedPreKey);
                        }
                        catch (err) {
                            if (!isHealableSignedPreKeyLoadThrow(err))
                                throw err;
                        }
                        if (currentSignedPreKey !== undefined) {
                            // HB-976 addendum 2: full-guard verdict
                            // and a range-safe mint floor, as at
                            // bootstrap.
                            if (!storedSignedPreKeyWhole(currentSignedPreKey, identity)) {
                                await this.createSignedPreKeyRaw(identity, await this.nextVerifiedEmptySignedPreKeyId(signedPreKeyHealFloor(currentSignedPreKey.keyId)), true);
                            }
                            await this.invalidateSupersededSignedPreKeys(existingIdentity, identity, currentSignedPreKey.keyId);
                        }
                        await this.invalidateIdentityBoundState();
                    }
                    // HB-967 addendum 4: a registration-only heal
                    // installs the seed identity over a store whose
                    // signed pre-key may still be foreign-signed
                    // (partial restore); the witness sweep covers
                    // that residue. After an identity heal it is a
                    // no-op (the re-minted record verifies).
                    await this.sweepStateBoundToForeignIdentity(identity, false);
                }
                catch (healError) {
                    if (existingIdentity !== undefined) {
                        try {
                            await this.store.saveIdentity(existingIdentity);
                        }
                        catch (rollbackError) {
                            this.noteReseedRollbackFailure(rollbackError, 'identity', 'seed heal');
                        }
                    }
                    if (existingRegistrationId !== undefined) {
                        try {
                            await this.store.saveRegistrationId(existingRegistrationId);
                        }
                        catch (rollbackError) {
                            this.noteReseedRollbackFailure(rollbackError, 'registration-id', 'seed heal');
                        }
                    }
                    this.freeIdentityMemo(inFlight);
                    throw healError;
                }
                this.identityEstablishedInProcess = true;
                return;
            }
            if (!existingIdentity) {
                await this.store.saveIdentity({
                    publicKey: new Uint8Array(seed.identity.publicKey),
                    privateKey: new Uint8Array(seed.identity.privateKey)
                });
            }
            // HB-967 addendum 4: filling an empty identity slot
            // (or re-seeding the identity the slot already
            // holds) must sweep state bound to a foreign
            // identity left by a partial restore — the plain
            // fill-empty used to strand its sessions, pins and
            // wedged signed pre-key beside the seed identity.
            // The sweep is witness-gated and idempotent, so a
            // retry after a mid-sweep failure completes it.
            if (!existingIdentity || !identityDiverges) {
                await this.sweepStateBoundToForeignIdentity(seed.identity, false);
            }
            if (existingRegistrationId === undefined) {
                await this.store.saveRegistrationId(seed.registrationId);
            }
            this.identityEstablishedInProcess = true;
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to seed signal identity: ${describe(err)}`);
        }
    }
    /**
     * Replace the held identity outright (HB-820): seedIdentity
     * only fills EMPTY slots, which is the right discipline at
     * load time — but a pairing completion can legitimately
     * deliver credentials whose identity differs from the loaded
     * set (a host that rebuilds its raw creds per attempt), and
     * then the provider must follow the NEW credentials, or every
     * bundle it publishes keeps being signed by the load-time
     * identity while the handshake advertises the new one. The
     * replacement is a no-op when the seed already matches, mints
     * a fresh signed pre-key under the new identity (the stored
     * record is signed by the old one and would fail the bundle's
     * own signature check), and frees the bootstrap memo so the
     * next identity read re-loads from the store.
     */
    async reseedIdentity(seed) {
        // HB-1004 addendum 122: same guarded seed read as seedIdentity.
        let snapshot;
        try {
            if (!isRecord(seed)) {
                throw new errors_js_1.SignalError('corrupt-identity', 'the identity seed must be an object');
            }
            // fix2073 (HB-729 addendum 59): same closed key set
            // as seedIdentity.
            const identityRaw = seed.identity;
            assertIdentitySeedClosedKeys(seed, identityRaw);
            snapshot = {
                identity: assertStoredIdentity(identityRaw),
                registrationId: assertStoredRegistrationId(seed.registrationId)
            };
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('corrupt-identity', 'the identity seed could not be read');
        }
        // Same capture discipline as seedIdentity: an attempt in
        // flight is queued ahead of this call on the identity
        // chain, so awaiting it inside the locked body is safe.
        const inFlight = this.identityReady;
        const run = this.serializeOp('identity', () => this.reseedIdentityLocked(snapshot, inFlight));
        // Publish the in-flight marker synchronously (HB-917 /
        // HB-863 add. 1): an ensureIdentity that starts while this
        // reseed runs joins it instead of serving the stale memo.
        const tracked = run.then(() => undefined, () => undefined);
        this.reseedInFlight = tracked;
        void tracked.then(() => {
            if (this.reseedInFlight === tracked) {
                this.reseedInFlight = undefined;
            }
        });
        return run;
    }
    async reseedIdentityLocked(seed, inFlight) {
        if (inFlight) {
            await inFlight.then(() => undefined, () => undefined);
        }
        try {
            this.identityEstablishedInProcess = true;
            // HB-1004 addendum 48: same snapshot discipline as
            // seedIdentityLocked — comparing the raw record read
            // each field twice, so a changing getter made a
            // divergent stored identity compare same and the
            // reseed early-returned as a no-op.
            const loadedIdentity = await this.store.loadIdentity();
            const existingIdentity = loadedIdentity === undefined ? undefined : assertStoredIdentity(loadedIdentity);
            const existingRegistrationId = await this.store.loadRegistrationId();
            const sameIdentity = existingIdentity !== undefined &&
                existingIdentity.publicKey.length === seed.identity.publicKey.length &&
                existingIdentity.publicKey.every((byte, index) => byte === seed.identity.publicKey[index]) &&
                existingIdentity.privateKey.length === seed.identity.privateKey.length &&
                existingIdentity.privateKey.every((byte, index) => byte === seed.identity.privateKey[index]);
            if (sameIdentity && existingRegistrationId === seed.registrationId) {
                // HB-863 add. 3: an early return is only sound when the
                // stored pair is actually whole. A previous reseed whose
                // rollback ALSO failed left the new identity and
                // registration id in the store beside a signed pre-key
                // signed by the replaced identity — the identity check
                // above cannot see that, so the retry no-op'ed and the
                // bundle path stayed wedged on
                // 'signal/corrupt-signed-pre-key' forever. Verify the
                // current signed pre-key against the stored identity
                // before returning; a mismatch falls through to the
                // full body below, whose fresh mint heals the pair.
                let pairWhole = true;
                try {
                    const current = await this.store.loadSignedPreKey();
                    if (current !== undefined && existingIdentity !== undefined) {
                        // HB-976 addendum 2: the no-op verdict
                        // needs the full guard — a
                        // pair-mismatched record verified by
                        // signature alone and the retry no-oped
                        // over a wedged bundle.
                        pairWhole = storedSignedPreKeyWhole(snapshotSignedPreKeyRecord(current), existingIdentity);
                    }
                }
                catch {
                    pairWhole = false;
                }
                if (pairWhole) {
                    return;
                }
            }
            const identity = {
                publicKey: new Uint8Array(seed.identity.publicKey),
                privateKey: new Uint8Array(seed.identity.privateKey)
            };
            await this.store.saveIdentity(identity);
            // HB-917 / HB-863 add. 1: the store now holds the new
            // identity, so the bootstrap memo (which still resolves
            // to the replaced set) must stop being served NOW, not
            // at the end of the reseed — a concurrent signer reading
            // it in this window produced bundles signed by the old
            // identity, or a false corrupt-signed-pre-key once the
            // fresh mint landed. Readers that arrive from here on
            // either join the in-flight reseed (ensureIdentity) or
            // start a bootstrap attempt queued behind this body on
            // the identity chain, which loads the new set.
            this.freeIdentityMemo(inFlight);
            try {
                await this.store.saveRegistrationId(seed.registrationId);
                // The stored signed pre-key is signed by the previous
                // identity: mint a fresh one under the new identity at
                // the next id, so the "current" record (the highest id)
                // verifies against the identity now advertised. A load
                // refused as corrupt-signed-pre-key is that same
                // foreign record seen through a store that mirrors
                // the check: the enumeration inside the mint probe
                // still raises the candidate above every stored id.
                // HB-976 addendum 3: a healable load throw
                // (including a snapshot refusal) reads as no
                // readable current record — the mint below
                // still lands above every stored id through
                // the probe's enumeration. The floor is the
                // range-safe heal floor, so an out-of-range
                // stored keyId cannot fail the mint itself.
                let currentSignedPreKey;
                try {
                    const loadedSignedPreKey = await this.store.loadSignedPreKey();
                    currentSignedPreKey = loadedSignedPreKey ? snapshotSignedPreKeyRecord(loadedSignedPreKey) : undefined;
                }
                catch (err) {
                    if (!isHealableSignedPreKeyLoadThrow(err))
                        throw err;
                }
                await this.createSignedPreKeyRaw(identity, await this.nextVerifiedEmptySignedPreKeyId(signedPreKeyHealFloor(currentSignedPreKey?.keyId)), currentSignedPreKey !== undefined || (existingIdentity !== undefined && !sameIdentity));
                // HB-861: the mint above only covers the NEXT id — every
                // older signed pre-key is still signed by the previous
                // identity, and generateSignedPreKey(id) verifies the
                // stored record against the CURRENT identity, so each of
                // those ids was wedged forever by the HB-668/HB-708
                // idempotency rule ("a stored id is never re-minted").
                // Re-mint each of them under the new identity too, so
                // the old ids stay usable (the e2e rig asks for id 1
                // by name after a pairing reseed).
                // HB-861 add. 1: the re-mint below is only needed when the
                // identity actually changed — it re-keys the stored signed
                // pre-keys under the new identity and invalidates the ones
                // minted under the old one. When the identity is unchanged,
                // the stored records still verify against it, so re-minting
                // only strands bundles peers already hold, with no benefit.
                // Gate the whole step on the identity having changed.
                if (existingIdentity !== undefined && currentSignedPreKey !== undefined && !sameIdentity) {
                    await this.invalidateSupersededSignedPreKeys(existingIdentity, identity, currentSignedPreKey.keyId);
                }
                // HB-890: the identity itself changed, so every 1:1
                // session and peer pin in the store is bound to the
                // replaced key — the ratchet MAC covers both parties'
                // identity keys, so none of those records can ever
                // decrypt again, and leaving them in place only sends
                // every later message down the Bad MAC path until the
                // strike-escalation machinery rebuilds the session.
                // Drop them now; the next bundle or pre-key message
                // re-establishes each session under the new identity.
                // A registration-id-only reseed (sameIdentity) keeps
                // its sessions: the MAC does not cover that value.
                if (!sameIdentity) {
                    await this.invalidateIdentityBoundState();
                }
            }
            catch (reseedError) {
                // HB-863: a reseed that fails partway must not leave
                // the store half-replaced. The identity and
                // registration id saves land BEFORE the signed
                // pre-key mint, so a mint failure used to strand the
                // new identity next to an old-identity signed pre-key
                // — and a retry then early-returned as a no-op (the
                // stored identity already matched the seed), sealing
                // the wedge. Roll both values back to the pre-reseed
                // set so a retry runs the whole reseed again and can
                // complete it; the rollback is best-effort (its own
                // failure must not mask the original error), and the
                // bootstrap memo is freed either way so the next read
                // re-loads whatever the store actually holds instead
                // of serving a set the store may no longer have.
                if (existingIdentity !== undefined) {
                    try {
                        await this.store.saveIdentity(existingIdentity);
                    }
                    catch (rollbackError) {
                        // Best-effort rollback; the original error
                        // stands. HB-863 add. 3: a rollback failure
                        // must not be silent — the store is left
                        // holding a mismatched identity / signed
                        // pre-key pair, and the host seam is the
                        // only place that fact can surface (the
                        // retry-side signature check in the early
                        // return above is the self-healing half).
                        this.noteReseedRollbackFailure(rollbackError, 'identity');
                    }
                }
                if (existingRegistrationId !== undefined) {
                    try {
                        await this.store.saveRegistrationId(existingRegistrationId);
                    }
                    catch (rollbackError) {
                        // Best-effort rollback; the original error stands.
                        this.noteReseedRollbackFailure(rollbackError, 'registration-id');
                    }
                }
                this.freeIdentityMemo(inFlight);
                throw reseedError;
            }
            // The bootstrap memo still holds the previous identity:
            // free it so the next identity read re-loads from the
            // store instead of serving the replaced set. (Already
            // freed right after saveIdentity above; this covers the
            // registration-id-only path where that free was a no-op
            // against a memo created mid-reseed — freeIdentityMemo
            // only clears the captured memo, never a newer attempt.)
            this.freeIdentityMemo(inFlight);
            // HB-863 add. 2: a signed pre-key rotation that was
            // already in flight when this reseed began minted under
            // the old identity on the 'prekeys' chain and can land
            // AFTER the reseed's own mint, overwriting the fresh
            // "current" record with an old-identity signature. Queue
            // a verification on that same chain: it runs after any
            // such rotation settles and re-mints the next id under
            // the now-current identity when the stored record no
            // longer verifies against it.
            this.queueSignedPreKeyHeal();
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to reseed signal identity: ${describe(err)}`);
        }
    }
    /**
     * Drop every stored 1:1 session record and peer identity pin
     * after a reseed replaced the identity (HB-890). Best-effort
     * per record and only where the store offers BOTH the
     * enumeration and the matching removal — the same capability
     * split as `resetPeer`, except a reseed is a pairing
     * side-effect rather than an explicit host request, so a store
     * without the surface keeps its (dead) records instead of
     * failing the reseed. A removal that throws is surfaced on the
     * host seam as `signal/store-failed` and the sweep continues:
     * the reseed itself has already landed by this point.
     */
    /**
     * HB-967 addendum 4: installing an identity into an EMPTY slot
     * (seed fill-empty, bootstrap generation) used to skip the
     * reseed sweep entirely — a store left by a partial restore
     * kept sessions, peer pins and signed pre-keys bound to the
     * identity that used to occupy the slot, and the old signed
     * pre-key stayed wedged behind the never-re-mint rule. The
     * witness for foreign state is the newest signed pre-key: a
     * signature that does not verify under the installed identity
     * proves the store's identity-bound state belongs to another
     * identity (a freshly generated identity makes ANY surviving
     * state foreign by construction). The sweep drops the
     * sessions/pins first and re-mints each foreign signed
     * pre-key at its own id under the installed identity, so a
     * failed sweep leaves the witness foreign and a retry runs
     * the whole sweep again; a store whose signed pre-key
     * verifies under the installed identity is that identity's
     * own partial restore and keeps its sessions.
     */
    /**
     * HB-967 addendum 5: does the store hold identity-bound
     * state (1:1 sessions or peer pins)? The enumerations
     * are the only witness available when the signed
     * pre-key slot is empty; a store without them cannot
     * prove presence (and cannot be swept either — the same
     * capability split invalidateIdentityBoundState has).
     * The scan is bounded and stops at the first valid
     * entry. A throwing enumeration answers "present": the
     * sweep then attempts the invalidation, which surfaces
     * its own failures on the host seam, instead of
     * silently keeping state it could not inspect.
     */
    async hasIdentityBoundState() {
        for (const slot of ['sessionAddresses', 'peerIdentityIds']) {
            let enumerate;
            try {
                const candidate = this.store[slot];
                enumerate = typeof candidate === 'function' ? candidate : undefined;
            }
            catch {
                return true;
            }
            if (enumerate === undefined)
                continue;
            let raw;
            try {
                raw = await enumerate.call(this.store);
            }
            catch {
                return true;
            }
            // HB-913 addendum 7 (fix2031): a non-array
            // enumeration answer is not absence — it read as
            // "no identity-bound state", so a partial restore
            // never triggered the witness sweep and the corpse
            // sessions stood without a seam. It answers
            // "present" like a throwing enumeration.
            if (!isArrayValue(raw))
                return true;
            let scanned = 0;
            try {
                for (const entry of raw) {
                    scanned += 1;
                    if (scanned > MAX_SWEEP_ENUMERATION)
                        break;
                    if (typeof entry === 'string' && entry.length > 0)
                        return true;
                }
            }
            catch {
                return true;
            }
        }
        return false;
    }
    async sweepStateBoundToForeignIdentity(identity, freshlyGenerated) {
        let foreign = freshlyGenerated;
        // A store whose load mirrors the signature check refuses
        // a foreign-signed record with corrupt-signed-pre-key
        // instead of returning it for classification: that
        // refusal IS the foreign verdict, so the sweep proceeds
        // (the candidate loop re-mints by enumerated id). Any
        // other structured load failure still propagates.
        // HB-976 addendum 3: a raw materialisation throw, and a
        // snapshot refusal (which used to escape the sweep and
        // wedge the fresh-identity bootstrap that called it),
        // are the same not-a-healthy-witness verdict.
        let current;
        try {
            const loaded = await this.store.loadSignedPreKey();
            current = loaded === undefined ? undefined : snapshotSignedPreKeyRecord(loaded);
        }
        catch (err) {
            if (!isHealableSignedPreKeyLoadThrow(err))
                throw err;
            foreign = true;
        }
        if (current !== undefined) {
            // HB-976 addendum 2: the witness verdict is the full
            // bundle guard, mirroring bootstrap — a
            // pair-mismatched or out-of-range record is foreign
            // state to re-mint, not a healthy witness.
            if (!storedSignedPreKeyWhole(current, identity)) {
                foreign = true;
            }
        }
        // HB-967 addendum 5: an absent witness is not a clean
        // verdict. A partial restore that lost identity+SPK
        // but kept old-era sessions passed this sweep whole
        // (loaded === undefined left foreign false), and the
        // corpse sessions wedged every later decrypt with no
        // self-heal. Identity-bound state present beside an
        // absent SPK is itself the foreign verdict — without
        // the witness nothing proves the state belongs to
        // the installed identity. An empty store stays a
        // no-op.
        if (!foreign && current === undefined && (await this.hasIdentityBoundState())) {
            foreign = true;
        }
        if (!foreign) {
            return;
        }
        await this.invalidateIdentityBoundState();
        let enumerated;
        try {
            enumerated = await this.loadValidatedSignedPreKeyIds();
        }
        catch {
            enumerated = undefined;
        }
        // HB-795 add. 25: a duplicated candidate id re-ran
        // the load/verify (and possible recreate) per copy.
        // Candidates dedupe first-wins before the loop.
        // HB-976 addendum 2: an out-of-range fallback id names
        // no mintable slot — it is dropped here, and the
        // bootstrap heal's verified-empty mint covers the
        // current record.
        // HB-967 addendum 6: without an enumeration the sweep
        // used to re-mint only the newest id, leaving older
        // foreign ids wedged behind the never-re-mint rule.
        // Probe the id range instead, newest first (surviving
        // records cluster at the newest ids under id-ordered
        // store eviction), under the written probe budget of
        // MAX_SIGNED_PRE_KEY_ID_ENUMERATION loads; ids past
        // the budget in a store retaining more generations
        // without an enumeration stay wedged (recorded
        // residue).
        let candidateIds;
        if (enumerated !== undefined) {
            candidateIds = [...new Set(enumerated)].filter((keyId) => isIntegerInRange(keyId, 1, MAX_KEY_ID));
        }
        else if (current !== undefined && isIntegerInRange(current.keyId, 1, MAX_KEY_ID)) {
            candidateIds = [];
            for (let keyId = current.keyId; keyId >= INITIAL_SIGNED_PRE_KEY_ID && candidateIds.length < MAX_SIGNED_PRE_KEY_ID_ENUMERATION; keyId -= 1) {
                candidateIds.push(keyId);
            }
        }
        else {
            candidateIds = [];
        }
        let sinceYield = 0;
        for (const keyId of candidateIds) {
            // HB-967 addendum 6: a probing sweep over a
            // synchronous store is a microtask loop — yield
            // periodically so timers keep firing (the HB-864
            // addendum 1 discipline).
            sinceYield += 1;
            if (sinceYield >= 32) {
                sinceYield = 0;
                await yieldToEventLoop();
            }
            let record;
            try {
                const loadedRecord = await this.store.loadSignedPreKey(keyId);
                record = loadedRecord === undefined ? undefined : snapshotSignedPreKeyRecord(loadedRecord);
            }
            catch (err) {
                // A load refused as corrupt-signed-pre-key is a
                // record that does not verify under this
                // identity — re-mint the id exactly like a
                // loaded record failing the assert below,
                // instead of leaving it wedged.
                if (signalCodeOf(err) === 'signal/corrupt-signed-pre-key') {
                    await this.createSignedPreKeyRaw(identity, keyId, true);
                    continue;
                }
                this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to load a foreign signed pre-key during the identity sweep: ${describe(err)}`, {
                    keyId
                }));
                // HB-976 addendum 6 (fix1725): other read
                // failures stay best-effort skips — the sweep
                // does not fail over one id — but they are no
                // longer silent. A skipped id keeps its
                // foreign-identity signature and wedges
                // behind the never-re-mint rule permanently,
                // while the bootstrap above resolved success
                // and the mint failures in this same loop
                // propagate loudly. Surface the skip on the
                // host seam, mirroring the reseed heal seam
                // (addendum 5).
                continue;
            }
            if (record === undefined) {
                continue;
            }
            // HB-976 addendum 2: re-mint on the full guard's
            // verdict — a pair-mismatched record carries a
            // verifying signature and used to survive the sweep.
            if (!storedSignedPreKeyWhole(record, identity)) {
                await this.createSignedPreKeyRaw(identity, keyId, true);
            }
        }
    }
    async invalidateIdentityBoundState() {
        // HB-913 addendum 5: peer operations that started under
        // the old identity and are still in flight are sweep
        // targets in their own right. The enumeration loops
        // below conclude on the first pass that finds nothing
        // new — but an operation parked in its session save
        // has enumerated nothing yet, and its save (and pin
        // commit) landing after the sweep resurrected exactly
        // the corpse the reseed promised to drop. Capture the
        // peer chains with work in flight NOW: their removals
        // queue on those chains (behind the in-flight work,
        // with no start deadline to cancel them), so whatever
        // the operation persists is removed after it settles.
        const preReseedPeerAddresses = [];
        // The operation running this sweep (when ensureIdentity
        // reseeds inside a peer operation) is itself queued on
        // its own peer chain: queueing its removal behind
        // itself would deadlock the sweep against its own
        // caller. Its address is excluded — the operation
        // proceeds under the new identity and its own writes
        // land after the sweep.
        const currentChainKey = this.chainContext.getStore()?.key;
        for (const [chainKey, depth] of this.opChainDepths) {
            if (depth > 0 &&
                chainKey.startsWith('peer:') &&
                chainKey !== currentChainKey &&
                !this.identityBootstrapWaiters.has(chainKey)) {
                preReseedPeerAddresses.push(chainKey.slice('peer:'.length));
            }
        }
        if (typeof this.store.sessionAddresses === 'function' && typeof this.store.removeSession === 'function') {
            try {
                // HB-913 addendum 3: the enumeration is repeated until
                // a pass finds no new address. The original sweep
                // enumerated ONCE at its start, so a session created
                // WHILE the sweep ran — a first-contact bundle whose
                // operation had passed ensureIdentity before the
                // reseed began and saved under the old identity mid-
                // sweep — was never removed at all and survived as a
                // corpse the reseed had promised to drop. Each pass
                // removes only addresses no earlier pass handled;
                // the pass count is bounded so a peer that keeps
                // creating sessions cannot keep the reseed sweeping
                // forever (the sweep stays best-effort per record).
                const sessionAddresses = this.store.sessionAddresses;
                const swept = new Set();
                for (let pass = 0; pass < 100; pass += 1) {
                    const addresses = await sessionAddresses.call(this.store);
                    // HB-913 addendum 8 (fix2032): a non-array
                    // enumeration broke the sweep silently —
                    // old-era sessions survived the reseed with
                    // no host signal, where a throwing
                    // enumeration seams below. It takes the
                    // throw path now.
                    if (!isArrayValue(addresses)) {
                        throw new errors_js_1.SignalError('store-failed', 'the store returned a non-array session address enumeration during the identity sweep');
                    }
                    // HB-982 addendum 23: examine at most
                    // MAX_SWEEP_ENUMERATION entries per pass — a
                    // whole-list filter per pass made the sweep's
                    // cost the store's full address count times
                    // the pass count. Removed addresses leave the
                    // enumeration, so later passes reach the rest.
                    // HB-982 addendum 72: the budget counts only
                    // entries that pass the basic filter — an
                    // invalid entry never leaves the enumeration
                    // (nothing removes it), so counting it burned
                    // the whole budget every pass and a valid
                    // address behind 10.001 invalid ones was
                    // never swept. A separate hard raw-scan cap
                    // keeps a lying iterator bounded.
                    const fresh = [];
                    let examined = 0;
                    let scanned = 0;
                    for (const address of addresses) {
                        scanned += 1;
                        if (scanned > MAX_SWEEP_RAW_SCAN) {
                            break;
                        }
                        if (typeof address === 'string' && address.length > 0 && !swept.has(address)) {
                            examined += 1;
                            if (examined > MAX_SWEEP_ENUMERATION) {
                                break;
                            }
                            // HB-795 add. 18: mark swept at
                            // collection time — a duplicate
                            // later in the SAME enumeration
                            // used to collect again and draw
                            // a second removal.
                            swept.add(address);
                            fresh.push(address);
                        }
                    }
                    // HB-913 addendum 5: in-flight peer chains
                    // join the targets even when the enumeration
                    // cannot see them yet (their session save
                    // has not landed).
                    for (const address of preReseedPeerAddresses) {
                        if (!swept.has(address)) {
                            swept.add(address);
                            fresh.push(address);
                        }
                    }
                    if (fresh.length === 0) {
                        break;
                    }
                    for (const address of fresh) {
                        swept.add(address);
                        // A staged (uncommitted) pin for this address is
                        // bound to the old identity too.
                        this.storage.discardPendingPeerIdentity(address, true);
                        try {
                            // HB-913: the removal runs on the peer's own
                            // chain, behind any decrypt/encrypt for that
                            // peer already in flight — a bare removal here
                            // raced the in-flight operation's session save,
                            // and the save landing after the removal
                            // resurrected the swept record (the peer then
                            // sat on a Bad MAC corpse until strike
                            // escalation rebuilt the session).
                            // HB-913 addendum 5: the removal carries NO
                            // start deadline. serializeOp's deadline
                            // cancelled a removal queued behind a
                            // stuck operation, and the stuck operation's
                            // late save then resurrected the corpse
                            // with nothing left to remove it. The sweep
                            // still bounds its own WAIT (best-effort per
                            // record); the queued removal itself runs
                            // whenever the chain drains, after whatever
                            // the in-flight operation persisted.
                            const removeSession = this.store.removeSession;
                            const removalContext = { key: `peer:${address}`, abandoned: false, abandonRollbacks: [] };
                            const removal = this.chainOp(`peer:${address}`, async () => {
                                await removeSession.call(this.store, address);
                            }, undefined, removalContext);
                            // HB-913 addendum 5: a removal queued on a
                            // BUSY chain is not awaited — the in-flight
                            // operation may itself be waiting on this
                            // sweep (the identity bootstrap cycle), and
                            // awaiting would deadlock the two against
                            // each other. The queued removal still runs
                            // in chain order after the operation settles;
                            // its failure lands on the sweep seam.
                            if ((this.opChainDepths.get(`peer:${address}`) ?? 0) > 1) {
                                void removal.catch((removalError) => this.noteReseedSweepFailure(removalError, { peerId: address }));
                            }
                            else {
                                await this.withOperationTimeout(removal, `chain:peer:${address}`, removalContext);
                            }
                        }
                        catch (removeError) {
                            this.noteReseedSweepFailure(removeError, { peerId: address });
                        }
                    }
                }
            }
            catch (sweepError) {
                this.noteReseedSweepFailure(sweepError, {});
            }
        }
        if (typeof this.store.peerIdentityIds === 'function' && typeof this.store.removePeerIdentity === 'function') {
            try {
                // HB-913 addendum 4: the pin enumeration repeats
                // until a pass finds no new identifier, mirroring
                // the session sweep above. A single enumeration
                // missed a pin committed mid-sweep — a peer
                // operation that had passed ensureIdentity before
                // the reseed pinned the peer under the old
                // identity after the enumeration ran, and the
                // surviving pin then rejected the peer's
                // legitimate post-reseed bundle as an identity
                // change. The pass count is bounded like the
                // session sweep's.
                const peerIdentityIds = this.store.peerIdentityIds;
                const sweptPins = new Set();
                for (let pass = 0; pass < 100; pass += 1) {
                    const identifiers = await peerIdentityIds.call(this.store);
                    // HB-913 addendum 9 (fix2033): a non-array
                    // enumeration broke the pin sweep silently —
                    // old-era TOFU pins survived the reseed with
                    // no host signal, where a throwing
                    // enumeration seams below. It takes the
                    // throw path now.
                    if (!isArrayValue(identifiers)) {
                        throw new errors_js_1.SignalError('store-failed', 'the store returned a non-array peer identity enumeration during the identity sweep');
                    }
                    // HB-982 addendum 23: examine at most
                    // MAX_SWEEP_ENUMERATION entries per pass;
                    // removed identifiers leave the enumeration,
                    // so later passes reach the rest.
                    // HB-982 addendum 72: same filter-first
                    // budget as the session sweep above — invalid
                    // entries never leave the enumeration, so
                    // they must not burn the examined budget.
                    const fresh = [];
                    let examined = 0;
                    let scanned = 0;
                    for (const identifier of identifiers) {
                        scanned += 1;
                        if (scanned > MAX_SWEEP_RAW_SCAN) {
                            break;
                        }
                        if (typeof identifier === 'string' && identifier.length > 0 && !sweptPins.has(identifier)) {
                            examined += 1;
                            if (examined > MAX_SWEEP_ENUMERATION) {
                                break;
                            }
                            // HB-795 add. 18: same intra-pass
                            // dedupe as the session sweep.
                            sweptPins.add(identifier);
                            fresh.push(identifier);
                        }
                    }
                    // HB-913 addendum 5: in-flight peer chains
                    // join the pin targets too — their pin commit
                    // may not have landed when the enumeration
                    // ran.
                    for (const identifier of preReseedPeerAddresses) {
                        if (!sweptPins.has(identifier)) {
                            sweptPins.add(identifier);
                            fresh.push(identifier);
                        }
                    }
                    if (fresh.length === 0) {
                        break;
                    }
                    for (const identifier of fresh) {
                        sweptPins.add(identifier);
                        this.storage.discardPendingPeerIdentity(identifier, true);
                        try {
                            // HB-913: same peer-chain routing as the
                            // session removal above — a pin save from an
                            // in-flight peer operation must land before
                            // the removal, never after it.
                            // HB-913 addendum 5: no start deadline,
                            // like the session removal — a removal
                            // cancelled behind a stuck operation left
                            // the pin the operation committed behind.
                            const removePeerIdentity = this.store.removePeerIdentity;
                            const removalContext = { key: `peer:${identifier}`, abandoned: false, abandonRollbacks: [] };
                            const removal = this.chainOp(`peer:${identifier}`, async () => {
                                await removePeerIdentity.call(this.store, identifier);
                            }, undefined, removalContext);
                            // Busy-chain removals are queued, not
                            // awaited (see the session sweep).
                            if ((this.opChainDepths.get(`peer:${identifier}`) ?? 0) > 1) {
                                void removal.catch((removalError) => this.noteReseedSweepFailure(removalError, { peerId: identifier }));
                            }
                            else {
                                await this.withOperationTimeout(removal, `chain:peer:${identifier}`, removalContext);
                            }
                        }
                        catch (removeError) {
                            this.noteReseedSweepFailure(removeError, { peerId: identifier });
                        }
                    }
                }
            }
            catch (sweepError) {
                this.noteReseedSweepFailure(sweepError, {});
            }
        }
    }
    /**
     * Free the bootstrap memo only when it is still the attempt
     * captured when the reseed began (HB-917): an attempt created
     * DURING the reseed is queued behind the reseed body on the
     * identity chain and will load the post-reseed store, so
     * clearing it would only cost a redundant reload — and clearing
     * the captured (stale) one is what stops the replaced identity
     * being served.
     */
    freeIdentityMemo(captured) {
        if (this.identityReady === captured) {
            this.identityReady = undefined;
        }
    }
    /** Surface a failed rollback write on the host seam; never throws (HB-863 add. 3, HB-967 add. 3). */
    noteReseedRollbackFailure(err, slot, context = 'reseed') {
        this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to roll back the ${slot} during a failed ${context}: ${describe(err)}`, { slot }));
    }
    /**
     * Post-reseed signed pre-key verification, queued on the
     * 'prekeys' chain (HB-863 add. 2): when it runs, every rotation
     * that was in flight across the reseed has settled, so a
     * "current" record that no longer verifies against the current
     * identity is proof a stale-identity mint landed last — mint
     * the next id under the current identity to unwedge the bundle
     * path. Best-effort: any failure leaves the state exactly as
     * the explicit generators would find it.
     */
    queueSignedPreKeyHeal() {
        const heal = this.chainOp('prekeys', async () => {
            // HB-976 addendum 5 (fix1718): the id this heal
            // mints, tracked so a failure can name it on the
            // host seam below.
            let healKeyId;
            try {
                const { identity } = await this.ensureIdentity();
                // A load refused as corrupt-signed-pre-key is a
                // current record signed by a replaced identity
                // seen through a store that mirrors the check:
                // heal it like a signature mismatch. The mint
                // probe's enumeration still raises the candidate
                // above every stored id. HB-976 addendum 3: a
                // raw materialisation throw — and a snapshot
                // refusal, which the best-effort catch below
                // used to swallow into a silent no-op — heal
                // the same way.
                let current;
                try {
                    const loaded = await this.store.loadSignedPreKey();
                    current = loaded === undefined ? undefined : snapshotSignedPreKeyRecord(loaded);
                }
                catch (err) {
                    if (!isHealableSignedPreKeyLoadThrow(err))
                        throw err;
                    healKeyId = await this.nextVerifiedEmptySignedPreKeyId(INITIAL_SIGNED_PRE_KEY_ID - 1);
                    await this.createSignedPreKeyRaw(identity, healKeyId, true);
                    return;
                }
                if (current === undefined) {
                    return;
                }
                // HB-870 addendum 2 / HB-976 addendum 2: id 0 is
                // unpublishable even with a valid signature, and
                // the heal verdict is the full bundle guard.
                if (storedSignedPreKeyWhole(current, identity)) {
                    return;
                }
                healKeyId = await this.nextVerifiedEmptySignedPreKeyId(signedPreKeyHealFloor(current.keyId));
                await this.createSignedPreKeyRaw(identity, healKeyId, true);
            }
            catch (healError) {
                // HB-976 addendum 5 (fix1718): the heal stays
                // best-effort, but its failure is no longer
                // silent. A failed heal leaves the current
                // signed pre-key wedged behind the
                // never-re-mint rule with no trace anywhere —
                // the same silent-wedge shape the reseed
                // rollback seam (HB-863 addendum 3) and the
                // sibling sweep's loud mint already refuse.
                this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `signed pre-key heal failed: ${describe(healError)}`, {
                    ...(healKeyId !== undefined ? { keyId: healKeyId } : {})
                }));
            }
        });
        void heal.then(() => undefined, () => undefined);
    }
    /** Surface a reseed sweep failure on the host seam; never throws (HB-890). */
    noteReseedSweepFailure(err, context) {
        this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to drop identity-bound state during a reseed: ${describe(err)}`, context));
    }
    /**
     * Re-mint, under `newIdentity`, every stored signed pre-key id
     * up to `highestOldId` that is signed by `oldIdentity`
     * (HB-861). Signed pre-key ids are minted monotonically from
     * INITIAL_SIGNED_PRE_KEY_ID, so the whole stale set lives in
     * 1..highestOldId. HB-864: the candidate ids come from the
     * store's enumeration when it offers one — probing the whole
     * range cost one store read per id ever used, however sparse
     * the stored set (a store holding only ids 1 and 100 paid 100
     * reads); probing remains only as the fallback for stores
     * without the enumeration, and a failing enumeration falls
     * back to it too rather than failing the reseed. Only records
     * that verify under the replaced identity are touched: a
     * foreign or malformed record must keep being refused
     * (HB-577 add. 2 / HB-800), never silently healed — and the
     * freshly minted next id is outside the candidate range, so
     * the idempotency invariant still holds for everything
     * current. Best-effort per id: a throwing store read or a
     * failed re-mint leaves that id wedged exactly as it was
     * before the reseed, and must not fail the reseed itself (the
     * new identity, the registration id and the fresh signed
     * pre-key are already saved by then).
     */
    async invalidateSupersededSignedPreKeys(oldIdentity, newIdentity, highestOldId) {
        let enumerated;
        try {
            enumerated = await this.loadValidatedSignedPreKeyIds();
        }
        catch {
            // Best-effort: a store whose enumeration fails is probed
            // instead — the reseed must not fail over this scan.
            enumerated = undefined;
        }
        let candidateIds;
        if (enumerated !== undefined) {
            const enumeratedIds = [];
            for (const keyId of enumerated) {
                if (keyId >= INITIAL_SIGNED_PRE_KEY_ID && keyId <= highestOldId) {
                    enumeratedIds.push(keyId);
                }
            }
            enumeratedIds.sort((a, b) => a - b);
            candidateIds = enumeratedIds;
        }
        else {
            // HB-864 addendum 2: the probing fallback used to
            // materialise the whole 1..highestOldId range and
            // then pay one store load per id — O(maxId) memory
            // and reads while the identity chain stayed
            // blocked. Probe newest-first instead (surviving
            // records cluster at the newest ids under
            // id-ordered store eviction, the sibling sweep's
            // discipline), under the same
            // MAX_SIGNED_PRE_KEY_ID_ENUMERATION load budget,
            // iterating lazily so no range array is built.
            candidateIds = (function* () {
                let probed = 0;
                for (let keyId = highestOldId; keyId >= INITIAL_SIGNED_PRE_KEY_ID && probed < MAX_SIGNED_PRE_KEY_ID_ENUMERATION; keyId -= 1) {
                    probed += 1;
                    yield keyId;
                }
            })();
        }
        let sinceYield = 0;
        for (const keyId of candidateIds) {
            // HB-864 addendum 1: a store whose reads resolve
            // synchronously turns this sequential scan into a pure
            // microtask loop that starves every timer — including
            // the operation timeout bounding the reseed itself —
            // for the scan's whole duration. Yield to the macrotask
            // queue periodically so timers keep firing.
            sinceYield += 1;
            if (sinceYield >= 32) {
                sinceYield = 0;
                await yieldToEventLoop();
            }
            let record;
            try {
                record = await this.store.loadSignedPreKey(keyId);
            }
            catch (loadError) {
                if (signalCodeOf(loadError) !== 'signal/corrupt-signed-pre-key') {
                    this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to load a superseded signed pre-key during a reseed: ${describe(loadError)}`, {
                        keyId
                    }));
                }
                // HB-976 addendum 5 (fix1718): a load failure
                // that is not the corrupt-record refusal
                // leaves this id signed by the replaced
                // identity and wedged behind the
                // never-re-mint rule — surface it instead of
                // skipping silently. The corrupt refusal
                // itself is the deliberate keep-refused
                // verdict below, not a store failure.
                continue;
            }
            if (!record) {
                continue;
            }
            try {
                assertStoredSignedPreKeySignature(record, oldIdentity);
            }
            catch {
                // Not verifiably ours under the replaced identity.
                continue;
            }
            try {
                await this.createSignedPreKeyRaw(newIdentity, keyId, true);
            }
            catch (mintError) {
                // HB-976 addendum 5 (fix1718): best-effort per
                // id — this id stays wedged, as before, and
                // the reseed still succeeds — but the wedge
                // is now observable. The silent skip left a
                // permanently corrupt-signed-pre-key id with
                // no seam call, no retry, and no heal marker,
                // while the sibling foreign-identity sweep
                // propagates the same mint failure loudly.
                this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to re-mint a superseded signed pre-key during a reseed: ${describe(mintError)}`, {
                    keyId
                }));
            }
        }
    }
    /**
     * Load the stored identity pair directly, without the identity
     * chain or the bootstrap memo (HB-913 addendum 2): the one
     * caller is a peer-chain operation running while a reseed's
     * sweep waits on its chain — queueing anything on the identity
     * chain from there would wait on the reseed body, which waits
     * on the sweep, which waits on this operation. By the time the
     * memo is gone the reseed has already saved both halves of the
     * new pair, so a direct read sees a consistent set; a store
     * missing either half fails loudly instead of minting here,
     * where a mint could race the reseed's own writes.
     */
    async loadStoredIdentityPair() {
        let identity;
        let registrationId;
        try {
            identity = await this.store.loadIdentity();
            registrationId = await this.store.loadRegistrationId();
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('identity-failed', `failed to load the stored identity during a reseed: ${describe(err)}`);
        }
        if (!identity || registrationId === undefined) {
            throw new errors_js_1.SignalError('identity-failed', 'the signal store holds no complete identity pair during a reseed');
        }
        assertStoredRegistrationId(registrationId);
        return { identity: assertStoredIdentity(identity), registrationId };
    }
    /** Identity material is generated once, through the store, then reused. */
    async ensureIdentity() {
        // HB-913 addendum 5: record peer chains blocked on the
        // bootstrap so the foreign-state sweep can tell them
        // apart from peer operations already doing session
        // work under a served memo. A bootstrap waiter has
        // persisted nothing yet and will work under the NEW
        // identity once released; a memo-served operation is
        // mid-save under the OLD one and stays a sweep target.
        const chainKey = this.chainContext.getStore()?.key;
        const waiting = chainKey !== undefined && chainKey.startsWith('peer:');
        if (waiting)
            this.identityBootstrapWaiters.add(chainKey);
        try {
            return await this.ensureIdentityInner();
        }
        finally {
            if (waiting)
                this.identityBootstrapWaiters.delete(chainKey);
        }
    }
    ensureIdentityInner() {
        if (this.reseedInFlight) {
            // HB-913 addendum 2: a caller running INSIDE a peer-chain
            // operation must not join the reseed. The reseed's sweep
            // queues its session/pin removals on that same peer chain
            // (the HB-913 routing), behind this very operation — the
            // operation would wait for the reseed while the reseed
            // waits for the operation's chain, and only the operation
            // timeout broke the cycle, failing a healthy message with
            // a false lock-timeout. A peer operation instead serves
            // the pre-reseed memo: its session work is bound to the
            // identity it started under, and the sweep's removal —
            // queued behind it on its own chain — cleans that work
            // up afterwards. When the memo was already freed mid-
            // reseed, the store holds the new pair (both saves land
            // before the sweep), so load the pair directly instead of
            // queueing a bootstrap behind the reseed body on the
            // identity chain, which would close the same cycle.
            const chainKey = this.chainContext.getStore()?.key;
            if (chainKey !== undefined && chainKey.startsWith('peer:')) {
                if (this.identityReady) {
                    return this.withOperationTimeout(this.identityReady, 'identity-bootstrap');
                }
                return this.withOperationTimeout(this.loadStoredIdentityPair(), 'identity-bootstrap');
            }
            // HB-917 / HB-863 add. 1: a reseed is replacing the
            // identity in the store. Serving the memo here would
            // hand out the REPLACED identity (a bundle signed by a
            // key the handshake no longer advertises, or a false
            // corrupt-signed-pre-key against the fresh mint), so
            // join the reseed: when it settles — success or failure —
            // the memo has been freed and the re-entered call loads
            // whatever the store actually holds. The wait is bounded
            // like every identity wait (HB-577).
            const joined = this.reseedInFlight.then(() => this.ensureIdentity());
            return this.withOperationTimeout(joined, 'identity-bootstrap');
        }
        if (!this.identityReady) {
            // The bootstrap body runs on the 'identity' chain (HB-799):
            // seedIdentity queues on the same chain, so a seed and a
            // bootstrap can never interleave their store writes. The
            // memo holds the RAW chain result, not a timeout race —
            // it is freed only when the body itself settles (HB-577
            // addendum) — while each caller's wait stays bounded by
            // the withOperationTimeout at the end of this method.
            const attempt = this.chainOp('identity', async () => {
                let identity = await this.store.loadIdentity();
                // HB-976 addendum 4: whether this identity was
                // loaded from the store decides the absent-SPK
                // mint below — a partial restore (identity
                // stored, signed pre-key gone) may already
                // have a published bundle advertising the
                // lost key, so its replacement mint is
                // unpublished until a bundle settles it.
                const identityFromStore = identity !== undefined && identity !== null;
                if (!identity) {
                    const generated = engine_api_js_1.engine.keyhelper.generateIdentityKeyPair();
                    identity = {
                        publicKey: new Uint8Array(generated.pubKey),
                        privateKey: new Uint8Array(generated.privKey)
                    };
                    await this.store.saveIdentity(identity);
                    // HB-967 addendum 4: a generated identity
                    // installed into an empty slot makes any
                    // surviving sessions, pins and signed
                    // pre-keys foreign by construction — sweep
                    // them like a reseed instead of stranding
                    // them beside the fresh identity.
                    await this.sweepStateBoundToForeignIdentity(identity, true);
                }
                else {
                    identity = assertStoredIdentity(identity);
                }
                let registrationId = await this.store.loadRegistrationId();
                // HB-609 addendum 76: a stored 0 (minted before
                // the domain closed, or restored) heals by
                // re-mint instead of failing the bootstrap —
                // 0 reads as "unknown" downstream, so keeping
                // it wedged every bundled retry receipt for
                // this installation.
                // HB-609 addendum 82: the heal domain is the
                // whole complement of [1, MAX_REGISTRATION_ID].
                // An out-of-domain stored value (20000, "5")
                // used to hit the assertion on every bootstrap
                // and wedge the provider permanently, although
                // the registration id is local material that
                // re-mints exactly like 0.
                if (!isIntegerInRange(registrationId, 1, MAX_REGISTRATION_ID)) {
                    // The engine generator masks to 14 bits and
                    // can answer 0 (1 in 16384 mints); the
                    // shared domain starts at 1.
                    registrationId = engine_api_js_1.engine.keyhelper.generateRegistrationId();
                    for (let attempt = 0; registrationId === 0 && attempt < 100; attempt += 1) {
                        registrationId = engine_api_js_1.engine.keyhelper.generateRegistrationId();
                    }
                    if (registrationId === 0) {
                        registrationId = (0, node_crypto_1.randomInt)(1, MAX_REGISTRATION_ID + 1);
                    }
                    await this.store.saveRegistrationId(registrationId);
                }
                // A fresh identity must be reachable for a first inbound
                // pre-key message: the engine's incoming-session path
                // loads our signed pre-key and fails without one, and a
                // publishable bundle needs one-time pre-keys. Bootstrap
                // both here, through the raw helpers only — the public
                // generators await this very promise.
                // HB-976 addendum 3: a stored signed pre-key
                // whose load throws never reached the heal
                // below — the throw escaped the bootstrap as
                // identity-failed on every attempt, wedging
                // identity, bundle and generator alike, while
                // a loadable not-whole record healed. A
                // healable load throw (the record failing to
                // materialise, or its snapshot refusing) is
                // not-whole with an unreadable keyId: mint
                // the replacement at the next verified-empty
                // id, whose enumeration and probe step over
                // the unreadable slot.
                let signedPreKey;
                let signedPreKeyLoadFailed = false;
                try {
                    const loadedSignedPreKey = await this.store.loadSignedPreKey();
                    signedPreKey = loadedSignedPreKey ? snapshotSignedPreKeyRecord(loadedSignedPreKey) : undefined;
                }
                catch (err) {
                    if (!isHealableSignedPreKeyLoadThrow(err))
                        throw err;
                    signedPreKeyLoadFailed = true;
                }
                if (signedPreKeyLoadFailed) {
                    await this.createSignedPreKeyRaw(identity, await this.nextVerifiedEmptySignedPreKeyId(INITIAL_SIGNED_PRE_KEY_ID - 1), true);
                }
                else if (!signedPreKey) {
                    // HB-976 addendum 4: minting into an
                    // absent slot beside a store-loaded
                    // identity replaces whatever the
                    // server still advertises — mark it
                    // unpublished so the first bundle
                    // reports the change and the upload
                    // path cannot skip it as sufficient.
                    await this.createSignedPreKeyRaw(identity, await this.nextVerifiedEmptySignedPreKeyId(INITIAL_SIGNED_PRE_KEY_ID - 1), identityFromStore);
                }
                else {
                    // HB-976: every other load site verifies the stored
                    // signed pre-key against the stored identity (the
                    // bundle path, the generator, the reseed early
                    // return) — bootstrap only checked existence, so a
                    // store holding identity A beside a signed pre-key
                    // signed by B booted silently and only failed at
                    // bundle time, where the same assertion also
                    // blocked the documented rotate recovery. Verify
                    // here too, and heal the way the reseed path does:
                    // mint the next id under the identity the store
                    // actually holds, so the current record verifies
                    // from the first bundle on. The mint target is
                    // the next verified-empty id (HB-966 addendum
                    // 3): a stale current read named a live id at
                    // current+1 and the heal overwrote the signed
                    // pre-key peers already held bundles for. A
                    // record too malformed
                    // to name a next id fails the mint's own id check
                    // and surfaces loudly instead of healing over it.
                    // HB-870 addendum 2: a stored record with keyId 0
                    // (migrated legacy material) can carry a perfectly
                    // valid signature and still be unpublishable —
                    // every peer rejects a bundle whose signed
                    // pre-key id is 0. It heals exactly like a
                    // signature mismatch: mint the next id (1).
                    // HB-976 addendum 2: the verdict is the full
                    // bundle guard — a pair-mismatched record or an
                    // out-of-range keyId heals here too, instead of
                    // wedging the bundle and rotate paths.
                    if (!storedSignedPreKeyWhole(signedPreKey, identity)) {
                        await this.createSignedPreKeyRaw(identity, await this.nextVerifiedEmptySignedPreKeyId(signedPreKeyHealFloor(signedPreKey.keyId)), true);
                    }
                }
                const preKeyIds = await this.loadValidatedPreKeyIds();
                if (preKeyIds.length === 0) {
                    // HB-966 addendum 1: an empty pre-key store is not
                    // proof nothing was ever published. Migration
                    // seeds the persisted high-water mark even when
                    // zero pre-keys survive, and the bundle/generator
                    // paths both absorb that mark before minting —
                    // the bootstrap seed mint ignored it and re-minted
                    // ids 1..30 over the mark, turning a peer's
                    // recoverable missing-pre-key into a silent
                    // invalid-ciphertext against fresh material.
                    // Absorb the mark here too: seed above it, and do
                    // not claim the batch as unpublished inventory.
                    const persisted = await this.loadValidatedPreKeyHighWater();
                    if (persisted !== undefined && persisted >= INITIAL_PRE_KEY_START_ID) {
                        if (persisted > this.oneTimePreKeyHighWater)
                            this.oneTimePreKeyHighWater = persisted;
                        if (persisted > this.publishedPreKeyHighWater)
                            this.publishedPreKeyHighWater = persisted;
                        const startId = persisted + 1;
                        const count = Math.min(INITIAL_PRE_KEY_COUNT, MAX_KEY_ID - persisted);
                        if (count > 0) {
                            await this.createPreKeysRaw(startId, count);
                        }
                    }
                    else {
                        await this.createPreKeysRaw(INITIAL_PRE_KEY_START_ID, INITIAL_PRE_KEY_COUNT);
                        // HB-619 addendum 3: remember that the seed batch is
                        // this instance's own mint (see the field comment).
                        this.seedPreKeysMinted = true;
                    }
                }
                // HB-967 addendum 2: the established flag is set only
                // once this attempt has actually established the
                // identity it serves. It used to latch synchronously
                // when the attempt was CREATED, so one transiently
                // failing pre-seed bootstrap permanently disabled the
                // seed-heal for this instance even though nothing was
                // ever established.
                this.identityEstablishedInProcess = true;
                return { identity, registrationId };
            }).catch((err) => {
                throw isSignalError(err)
                    ? err
                    : new errors_js_1.SignalError('identity-failed', `failed to initialise signal identity: ${describe(err)}`);
            });
            this.identityReady = attempt;
            // A bootstrap that FAILS frees the memo so the next call
            // starts a fresh attempt — but only once the attempt has
            // actually settled, so a retry can never interleave its
            // writes with a still-running attempt.
            void attempt.then(undefined, () => {
                if (this.identityReady === attempt) {
                    this.identityReady = undefined;
                }
            });
        }
        // The caller's wait is bounded by the same operation timeout
        // (HB-577): a store call that never settles must not freeze a
        // caller behind a promise that can neither resolve nor reject,
        // so a slow attempt surfaces as `signal/lock-timeout`. The
        // timeout bounds the WAIT, not the attempt's life (HB-577
        // addendum): the attempt keeps running, the memo keeps pointing
        // at it, and a later call joins the SAME attempt instead of
        // starting a second bootstrap. The earlier claim that the
        // writes are "idempotent" was wrong — identity generation is
        // random, so a concurrent second bootstrap followed by the
        // first attempt's late saveIdentity landing left the store
        // holding identity A with a signed pre-key signed by B.
        return this.withOperationTimeout(this.identityReady, 'identity-bootstrap');
    }
    async identityKeyPair() {
        const { identity } = await this.ensureIdentity();
        return { publicKey: new Uint8Array(identity.publicKey), privateKey: new Uint8Array(identity.privateKey) };
    }
    async registrationId() {
        const { registrationId } = await this.ensureIdentity();
        return registrationId;
    }
    async generatePreKeys(startId, count) {
        // HB-870: id 0 is rejected here — the engine treats a zero
        // one-time pre-key id as "absent", so a key minted under it
        // is never consumed after a decrypt (the same key is handed
        // to the next sender too) and a bundle asking for it fails
        // later with a misleading Bad MAC instead of naming the id.
        if (!isIntegerInRange(startId, 1, MAX_KEY_ID)) {
            throw new errors_js_1.SignalError('invalid-argument', 'generatePreKeys: startId must be an integer in [1, 2147483647]', {
                // HB-982 addendum 177: the refused value
                // echoes capped, never whole.
                startId: echoRejectedSignalValue(startId)
            });
        }
        if (!isIntegerInRange(count, 1, MAX_PRE_KEY_COUNT)) {
            throw new errors_js_1.SignalError('invalid-argument', `generatePreKeys: count must be an integer in [1, ${MAX_PRE_KEY_COUNT}]`, {
                count: echoRejectedSignalValue(count)
            });
        }
        if (startId + count - 1 > MAX_KEY_ID) {
            throw new errors_js_1.SignalError('invalid-argument', 'generatePreKeys: key id range overflows the maximum key id', {
                startId,
                count
            });
        }
        // Pre-key minting is a load-modify-save over shared store state
        // (the one-time id space): two concurrent batches must not
        // compute their start ids from the same snapshot (HB-528
        // addendum, run-1445). The 'prekeys' chain serialises all three
        // minting entry points against each other.
        return this.serializeOp('prekeys', () => this.generatePreKeysLocked(startId, count));
    }
    async generatePreKeysLocked(startId, count) {
        await this.ensureIdentity();
        // Seed the published mark from the PERSISTENT high-water slot
        // before checking overlap (HB-619 addendum 1): the in-memory
        // mark starts at zero for every new instance, so without this
        // read a restarted provider is blind to every id a previous
        // life published — exactly the ids the slot exists to protect.
        // The read also validates the stored shape (HB-625 addendum 3)
        // and wraps store failures (HB-702).
        const persisted = await this.loadValidatedPreKeyHighWater();
        if (persisted !== undefined && persisted > this.publishedPreKeyHighWater) {
            this.publishedPreKeyHighWater = persisted;
        }
        // HB-619 addendum 2: a store WITHOUT the high-water slot has
        // nothing to seed from, so the mark stays at its initial
        // value and the overlap check below would be skipped whole —
        // yet the ids a previous life published are still visible in
        // the store itself. HB-619 addendum 3: the original floor
        // only counted stored ids at or above the end of the
        // bootstrap seed range, on the premise that only publishing
        // paths put ids in the store — false, because THIS public
        // generator is itself a publishing path and accepts the
        // seed range, so a previous life could hand out ids 1..30
        // through it and a restarted provider re-minted them
        // silently. HB-619 addendum 4: the floor must ALSO run when
        // the slot EXISTS — the mark is persisted in a separate
        // write from the pre-key records, so it can lag behind the
        // highest stored id (crash between the two writes, partial
        // restore), and gating the floor on the slot's absence left
        // exactly that window blind. The floor is therefore the
        // highest stored id, whatever range it sits in and whether
        // or not a mark was persisted; the overlap gate below still
        // only refuses ids that are actually stored, so an id that
        // was consumed (and so left the store) stays re-mintable.
        // The one exception is this instance's OWN bootstrap seed
        // batch: when this instance minted it, the store provably
        // held no pre-keys at all when the instance started, so no
        // earlier life can have published anything still stored —
        // the seed ids are this instance's unpublished inventory,
        // and everything this instance itself hands out is tracked
        // by the in-memory mark.
        let storedIds;
        if (!this.seedPreKeysMinted) {
            storedIds = new Set(await this.loadValidatedPreKeyIds());
            for (const id of storedIds) {
                if (id > this.publishedPreKeyHighWater) {
                    this.publishedPreKeyHighWater = id;
                }
            }
        }
        // Never re-mint an already-published id whose private key is
        // still in the store (HB-619): a peer holding the earlier
        // bundle would encrypt to material this call just overwrote,
        // and its pre-key messages would fail to decrypt with no hint
        // that the cause was a local re-mint. The internal raw path
        // stays unguarded for bootstrap and bundle assembly, which
        // allocate strictly above the total high-water mark.
        if (startId <= this.publishedPreKeyHighWater) {
            storedIds ??= new Set(await this.loadValidatedPreKeyIds());
            const overlapEnd = Math.min(startId + count - 1, this.publishedPreKeyHighWater);
            for (let id = startId; id <= overlapEnd; id += 1) {
                if (storedIds.has(id)) {
                    throw new errors_js_1.SignalError('invalid-argument', `generatePreKeys: startId ${startId} overlaps one-time pre-key id ${id}, which was already issued and is still stored; start above the highest issued id (${this.publishedPreKeyHighWater})`, { startId, count, highWater: this.publishedPreKeyHighWater });
                }
            }
        }
        const records = await this.createPreKeysRaw(startId, count);
        // HB-1059 addendum 11: an abandoned mint (the caller
        // already timed out) persists nothing — advancing and
        // persisting the published mark here recorded ids the
        // caller never received as durably issued, the one
        // persist site the addendum 3/6 checkpoints missed.
        // The stored records stay unpublished inventory; the
        // stored-ids floor above still refuses re-minting them.
        if (!this.operationAbandoned()) {
            if (count > 0 && startId + count - 1 > this.publishedPreKeyHighWater) {
                this.publishedPreKeyHighWater = startId + count - 1;
            }
            if (count > 0) {
                await this.persistPreKeyHighWater();
            }
        }
        return records;
    }
    async generateSignedPreKey(keyId) {
        // HB-870 add. 1: id 0 is invalid for a SIGNED pre-key too —
        // the pkmsg mirror requires field 6 (signedPreKeyId) as a
        // nonzero varint, so every session a peer built from a
        // bundle carrying SPK 0 was rejected by this provider's
        // own pre-validation as signal/invalid-ciphertext and the
        // message vanished without a retry receipt. Parity with
        // the HB-870 one-time pre-key range: [1, MAX_KEY_ID].
        if (!isIntegerInRange(keyId, 1, MAX_KEY_ID)) {
            throw new errors_js_1.SignalError('invalid-argument', 'generateSignedPreKey: keyId must be an integer in [1, 2147483647]', {
                // HB-982 addendum 177: capped echo.
                keyId: echoRejectedSignalValue(keyId)
            });
        }
        return this.serializeOp('prekeys', () => this.generateSignedPreKeyLocked(keyId));
    }
    async generateSignedPreKeyLocked(keyId) {
        const { identity } = await this.ensureIdentity();
        // Parallel-overlap guard, mirroring HB-619 for one-time keys
        // (HB-668/HB-708): a signed pre-key id that is already stored
        // is NEVER re-minted. Re-minting would overwrite the private
        // key that bundles already in peers' hands point at, and the
        // peer's first pre-key message would then fail with a MAC
        // error that names no local cause; it would also break the
        // monotonic "current" definition behind HB-620/HB-624. The
        // call is therefore idempotent: an existing id returns its
        // stored record unchanged, so the widespread "ensure this id
        // exists, then build a bundle from the result" pattern stays
        // safe. Rotation goes through ownPreKeyBundle({
        // rotateSignedPreKey: true }), which mints the NEXT id
        // through the raw path below.
        // The guard read is a store call like any other: a throwing
        // store must surface as a structured SignalError (HB-702
        // addendum 1), never a raw host Error — mirroring
        // loadValidatedPreKeyHighWater.
        let existing;
        try {
            existing = await this.store.loadSignedPreKey(keyId);
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to load the signed pre-key: ${describe(err)}`);
        }
        if (existing) {
            // One-read snapshot (HB-1004 addendum 43): validation,
            // signature check and the returned copy all describe
            // the same field values.
            existing = snapshotSignedPreKeyRecord(existing);
            // The guard returns the validated snapshot; verify and
            // copy THAT, never a re-read (HB-1004 addendum 24).
            // The loaded record is shape-validated before it is
            // copied (HB-800): a host store can hand back a record
            // with no key pair or no signature, which the copy would
            // either deref into a raw TypeError or hand back as if
            // it were valid.
            existing = assertStoredSignedPreKey(existing);
            // HB-1017: the returned record must be the id that was
            // asked for. A store answering loadSignedPreKey(7)
            // with a record naming 107 made this call hand back
            // 107 and never mint 7, so a bundle built from the
            // result published an id no stored private key
            // answers to. Mismatch is corrupt, not a mint: the
            // slot is occupied by something unidentifiable, and
            // overwriting it could strand a published key.
            if (existing.keyId !== keyId) {
                throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key record keyId does not match the requested id', { keyId: existing.keyId, requestedKeyId: keyId });
            }
            // Shape is not consistency (HB-577 addendum 2): the
            // record is also verified against the current
            // identity before it is handed back, exactly as the
            // bundle path refuses it — a host assembling its own
            // bundle from this return value must not publish a
            // signed pre-key every peer will reject.
            assertStoredSignedPreKeySignature(existing, identity);
            return copySignedPreKeyRecord(existing);
        }
        // HB-966 addendum 4: a load MISS is not proof the
        // slot is empty — a store whose load reads past a
        // live record (a torn read, a lagging replica)
        // answered undefined here and the mint below
        // overwrote the live private key, silently
        // replacing the public key bundles already
        // publish. Cross-check the enumeration when the
        // store offers one: an enumerated id with a
        // missed load is an occupied slot this call
        // cannot read, refused like the HB-1017 mismatch
        // instead of minted over. Without enumeration the
        // miss stands (the addendum 3 residue: no probe
        // can tell an empty slot from a missed read).
        const storedIds = await this.loadValidatedSignedPreKeyIds();
        if (storedIds !== undefined && storedIds.includes(keyId)) {
            throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key slot is enumerated but its record could not be loaded; refusing to mint over it', { keyId });
        }
        return this.createSignedPreKeyRaw(identity, keyId, true);
    }
    /**
     * Assemble our publishable bundle: the current signed pre-key
     * (rotated to the next key id on request) plus a fresh batch of
     * one-time pre-keys continuing after the highest stored id.
     */
    async ownPreKeyBundle(options) {
        // HB-1004 addenda 6/15: snapshot the options synchronously
        // at call time, one read per field. The locked body used to
        // read rotateSignedPreKey only after identity/store awaits
        // (and the reuse flag on a second read), so mutating the
        // options object after the call rotated a signed pre-key
        // nobody asked to rotate or recorded a publication bundle
        // for re-offer.
        // HB-975 addendum 48: the options container itself is
        // shape-checked before the snapshot — an array carrying
        // a oneTimeCount property used to be read as an options
        // object and built a bundle, while the constructor's
        // options boundary (addendum 24) refuses arrays.
        if (!isRecord(options)) {
            throw new errors_js_1.SignalError('invalid-argument', 'ownPreKeyBundle: options must be an object', {
                received: options === null ? 'null' : isArrayValue(options) ? 'array' : typeof options
            });
        }
        // HB-729 addendum 33: an unknown option key is a typo
        // that silently dropped what it named — a
        // `rotateSignedPrekey` rotation never happened while
        // the bundle reported no change. Refuse it.
        let optionKeys;
        try {
            optionKeys = Object.keys(options);
        }
        catch {
            throw new errors_js_1.SignalError('invalid-argument', 'ownPreKeyBundle: options could not be read');
        }
        for (const optionKey of optionKeys) {
            if (optionKey !== 'oneTimeCount' &&
                optionKey !== 'rotateSignedPreKey' &&
                optionKey !== 'reuseUnconsumedOneTimeKey' &&
                optionKey !== 'reusePeerId') {
                // HB-982 addendum 174: cap the refused
                // key's echo in message and context alike.
                throw new errors_js_1.SignalError('invalid-argument', `ownPreKeyBundle: options carry an unknown key "${(0, safe_render_js_1.sliceWellFormed)(optionKey, 512)}"`, {
                    key: (0, safe_render_js_1.sliceWellFormed)(optionKey, 512)
                });
            }
        }
        // HB-1004 addendum 122: a throwing options getter is the
        // structured invalid-argument verdict, never a raw escape.
        let snapshot;
        try {
            snapshot = {
                oneTimeCount: options?.oneTimeCount,
                rotateSignedPreKey: options?.rotateSignedPreKey,
                reuseUnconsumedOneTimeKey: options?.reuseUnconsumedOneTimeKey,
                reusePeerId: options?.reusePeerId
            };
        }
        catch {
            throw new errors_js_1.SignalError('invalid-argument', 'ownPreKeyBundle: options could not be read');
        }
        // The whole bundle assembly is one load-modify-save unit (read
        // the stored signed pre-key, maybe rotate it, read the one-time
        // id space, mint the next batch): it runs inside the 'prekeys'
        // chain, so two concurrent bundles can never mint the same ids
        // with different material (HB-528 addendum, run-1445).
        return this.serializeOp('prekeys', () => this.ownPreKeyBundleLocked(snapshot));
    }
    async ownPreKeyBundleLocked(options) {
        const oneTimeCount = options?.oneTimeCount;
        // HB-975 addendum 9: a non-boolean flag (the string 'true'
        // from env/JSON config) used to read as false silently —
        // rotation never happened, or one-time material churned
        // instead of being re-offered. Refuse it like the other
        // options in this function.
        const rotateRaw = options?.rotateSignedPreKey;
        const reuseRaw = options?.reuseUnconsumedOneTimeKey;
        if (rotateRaw !== undefined && typeof rotateRaw !== 'boolean') {
            throw new errors_js_1.SignalError('invalid-argument', 'ownPreKeyBundle: rotateSignedPreKey must be a boolean', {
                received: typeof rotateRaw
            });
        }
        if (reuseRaw !== undefined && typeof reuseRaw !== 'boolean') {
            throw new errors_js_1.SignalError('invalid-argument', 'ownPreKeyBundle: reuseUnconsumedOneTimeKey must be a boolean', {
                received: typeof reuseRaw
            });
        }
        const rotateSignedPreKey = rotateRaw === true;
        const reuseUnconsumedOneTimeKey = reuseRaw === true;
        const reusePeerId = options?.reusePeerId;
        // HB-1018 addendum 8: a whitespace reusePeerId is a ghost slot
        // that re-offers the same one-time key to nobody in particular;
        // addendum 23 adds C0/DEL, HB-982 addendum 16 puts the length
        // cap before trim/regex.
        if (reusePeerId !== undefined &&
            (typeof reusePeerId !== 'string' ||
                reusePeerId.length > 256 ||
                reusePeerId.trim().length === 0 ||
                /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(reusePeerId))) {
            throw new errors_js_1.SignalError('invalid-argument', 'ownPreKeyBundle: reusePeerId must be a non-empty string', {
                received: typeof reusePeerId
            });
        }
        // HB-1018 addendum 33: the reuse slot is keyed by peer
        // id, so the value must BE one — a JID-shaped ghost
        // ('999@newsletter') minted a slot that re-offered the
        // same one-time key outside any real peer's budget.
        // HB-1027 addendum 5: the reuse slot is keyed by the
        // CANONICAL address parsePeerId derives, not the
        // caller's spelling — 'bob' vs 'bob.1' and '00628222'
        // vs '628222' are one peer, and keying by the verbatim
        // string minted a fresh one-time key per spelling and
        // burned the 64-slot eviction budget on ghost slots.
        let reuseSlot;
        if (reusePeerId !== undefined) {
            try {
                reuseSlot = (0, exports.parsePeerId)(reusePeerId).address;
            }
            catch {
                throw new errors_js_1.SignalError('invalid-argument', 'ownPreKeyBundle: reusePeerId must be a valid peer id', {
                    received: typeof reusePeerId
                });
            }
        }
        if (!isIntegerInRange(oneTimeCount, 0, MAX_PRE_KEY_COUNT)) {
            throw new errors_js_1.SignalError('invalid-argument', `ownPreKeyBundle: oneTimeCount must be an integer in [0, ${MAX_PRE_KEY_COUNT}]`, 
            // HB-982 addendum 177: capped echo.
            { oneTimeCount: oneTimeCount === undefined || oneTimeCount === null ? null : echoRejectedSignalValue(oneTimeCount) });
        }
        const { identity } = await this.ensureIdentity();
        // The bundle's first store read is a store call like any
        // other (HB-702 addendum 2): a throwing host store — or no
        // store at all — surfaces as a structured SignalError, never
        // a raw host error escaping ownPreKeyBundle.
        let loadedCurrent;
        try {
            loadedCurrent = await this.store.loadSignedPreKey();
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to load the signed pre-key: ${describe(err)}`);
        }
        if (!loadedCurrent) {
            // ensureIdentity bootstraps a signed pre-key, so reaching
            // this means the store lost it in between — a loud failure,
            // never a bundle with a fabricated key.
            throw new errors_js_1.SignalError('missing-signed-pre-key', 'no signed pre-key is stored for this identity');
        }
        // One-read snapshot before validation (HB-1004 addendum
        // 43): the rotation below computes the next id from this
        // exact keyId. Re-reading the stored record after the
        // guard let a changing keyId getter rotate onto a live id
        // and overwrite its private key.
        let current = snapshotSignedPreKeyRecord(loadedCurrent);
        // The bundle is published verbatim, so a damaged stored record
        // must fail here rather than ship malformed key material
        // (the shared shape guard, HB-800).
        current = assertStoredSignedPreKey(current);
        // Shape is not consistency (HB-577 addendum): a stored signed
        // pre-key whose signature does not verify against the stored
        // identity key means the two halves of the bootstrap landed
        // from different attempts, and publishing the pair would hand
        // peers a bundle every one of them rejects. Fail loudly here
        // instead of shipping the corrupt pair.
        assertStoredSignedPreKeySignature(current, identity);
        let signedPreKeyChanged = false;
        if (rotateSignedPreKey) {
            // HB-966 addenda 2–3: the next id is minted above
            // the highest id the store actually holds, not
            // blindly above the current read. A store whose
            // current read is stale (replica lag) handed back
            // an older record, and current+1 landed on a live
            // id — the mint overwrote that signed pre-key, so
            // every in-flight pkmsg built from its published
            // bundle failed its inner MAC with no recovery.
            // The shared verified-empty selection enumerates
            // and probes, and fails structured when its probe
            // budget runs out instead of minting over the
            // live id the exhausted probe was looking at.
            const nextKeyId = await this.nextVerifiedEmptySignedPreKeyId(current.keyId);
            // HB-976 addendum 4: the rotation mint replaces
            // the current signed pre-key, so it is
            // unpublished until a bundle settles it — a
            // first bundle that throws or is abandoned
            // after this mint must still report the change
            // on the next bundle (differsFromLastBundle
            // cannot speak before any bundle settles).
            current = await this.createSignedPreKeyRaw(identity, nextKeyId, true);
            signedPreKeyChanged = true;
        }
        let preKeys = [];
        if (oneTimeCount > 0) {
            const ids = await this.loadValidatedPreKeyIds();
            let storeMax = INITIAL_PRE_KEY_START_ID - 1;
            for (const id of ids) {
                if (id > storeMax)
                    storeMax = id;
            }
            // Never allocate from the stored max alone: the engine
            // deletes a consumed one-time key, so the stored max can
            // sit below an id already published (HB-528 addendum
            // facet 2). The mark also absorbs ids minted by other
            // entry points that this instance has observed. Ids from
            // an earlier life of this store are covered ONLY through
            // the persisted mark (HB-528 facet 3): a consumed id is
            // absent from the stored id set, so re-seeding from
            // storeMax alone cannot see it — the persisted slot is
            // what stops a fresh instance over a restored store from
            // re-minting it. With a store that omits the slot, ids
            // consumed before a restart can still be re-minted.
            if (storeMax > this.oneTimePreKeyHighWater) {
                this.oneTimePreKeyHighWater = storeMax;
            }
            // Validated + wrapped load (HB-625 addendum 3, HB-702): a
            // string mark must fail here, before it can poison the
            // start-id arithmetic below, and a throwing slot must
            // surface as a SignalError, not a raw host error.
            const persisted = await this.loadValidatedPreKeyHighWater();
            if (persisted !== undefined && persisted > this.oneTimePreKeyHighWater) {
                this.oneTimePreKeyHighWater = persisted;
            }
            if (persisted !== undefined && persisted > this.publishedPreKeyHighWater) {
                this.publishedPreKeyHighWater = persisted;
            }
            // Reuse before minting (HB-980): a one-key bundle built
            // for a recovery receipt — the only caller that sets
            // reuseUnconsumedOneTimeKey — must not mint a fresh
            // one-time pre-key on every call while the key the
            // previous receipt handed out is still stored unused.
            // Every mint grows the store by one and, at the store
            // cap, evicts the oldest server-published key, so an
            // unauthenticated stream of load-phase failures churned
            // published material away. A handed-out key that is
            // still stored has not been consumed (consumption
            // deletes it), so offering it to the same recovering
            // peer again is safe; a load or shape failure on that
            // one record falls through to the mint below. The flag
            // is what keeps this off the publication path: two
            // bundles that can both reach peers must carry
            // different one-time key ids (HB-528 addendum), so an
            // unflagged one-key bundle always mints.
            // HB-980 addendum 1: the re-offer is bound to the peer
            // the key was first handed to. A different recovering
            // peer mints its own key below; it must never receive
            // a key another peer may consume first.
            const reusableKeyId = reuseUnconsumedOneTimeKey ? this.lastBundlePreKeyByPeer.get(reuseSlot) : undefined;
            if (oneTimeCount === 1 && reusableKeyId !== undefined && ids.includes(reusableKeyId)) {
                try {
                    const stored = await this.store.loadPreKey(reusableKeyId);
                    if (stored !== undefined) {
                        const snapshot = assertStoredPreKey(stored);
                        // HB-1017: the re-offered record must be the
                        // id that was handed out before. A record
                        // naming a different id would publish an id
                        // whose private half is not stored under
                        // that name, and the peer's pre-key message
                        // would fail with no local cause. Mismatch
                        // is corrupt and falls through to the mint
                        // below, exactly like a load failure.
                        if (snapshot.keyId !== reusableKeyId) {
                            throw new errors_js_1.SignalError('corrupt-pre-key', 'stored pre-key record keyId does not match the requested id', { keyId: snapshot.keyId, requestedKeyId: reusableKeyId });
                        }
                        preKeys = [snapshot];
                        // Refresh recency so an actively recovering
                        // peer is not the eviction victim.
                        // HB-1059 addendum 6: publication
                        // bookkeeping only lands for a bundle
                        // the caller actually receives — an
                        // abandoned bundle was discarded by the
                        // timeout race and handed nothing out.
                        if (!this.operationAbandoned()) {
                            this.lastBundlePreKeyByPeer.delete(reuseSlot);
                            this.lastBundlePreKeyByPeer.set(reuseSlot, reusableKeyId);
                        }
                    }
                }
                catch {
                    preKeys = [];
                }
            }
            if (preKeys.length === 0) {
                const startId = this.oneTimePreKeyHighWater + 1;
                // HB-870 addendum 3: a partial range at MAX is
                // still servable — clip the mint to the ids
                // that remain, mirroring the bootstrap seed
                // batch, instead of refusing the whole bundle
                // while valid ids sit unused. Only a fully
                // exhausted range refuses, and it answers a
                // structured exhaustion code: the id space is
                // the provider's own state, not a caller
                // argument error. Minting past MAX_KEY_ID
                // would produce an id the provider's own
                // bundle validation rejects.
                const remainingIds = MAX_KEY_ID - startId + 1;
                if (remainingIds <= 0) {
                    throw new errors_js_1.SignalError('pre-key-id-exhausted', 'ownPreKeyBundle: no one-time pre-key ids remain below the maximum key id', {
                        startId,
                        oneTimeCount
                    });
                }
                const mintCount = Math.min(oneTimeCount, remainingIds);
                // Raw helper, not the public generator: this body already
                // runs inside the 'prekeys' chain, and re-entering the
                // chain for the same key would wait on itself forever.
                preKeys = await this.createPreKeysRaw(startId, mintCount);
                // These ids are about to be published in the returned
                // bundle, so they join the issued set the public generator
                // must never re-mint while they are live (HB-619).
                // HB-1059 addendum 6: an abandoned bundle publishes
                // nothing — its ids stay unpublished inventory
                // (the stored records and the in-memory mint mark
                // still prevent any re-mint), so the published
                // mark and its persistence wait for a bundle the
                // caller receives.
                if (!this.operationAbandoned()) {
                    if (startId + mintCount - 1 > this.publishedPreKeyHighWater) {
                        this.publishedPreKeyHighWater = startId + mintCount - 1;
                    }
                    await this.persistPreKeyHighWater();
                }
                // Only a flagged (recovery-receipt) mint is recorded
                // for re-offer: a key an unflagged bundle published
                // may already be in a peer's hands (HB-528 addendum).
                // HB-1059 addendum 6: and only when the bundle
                // reaches its caller (see above).
                if (oneTimeCount === 1 && reuseUnconsumedOneTimeKey && preKeys[0] !== undefined && !this.operationAbandoned()) {
                    this.lastBundlePreKeyByPeer.delete(reuseSlot);
                    this.lastBundlePreKeyByPeer.set(reuseSlot, preKeys[0].keyId);
                    while (this.lastBundlePreKeyByPeer.size > 64) {
                        const oldest = this.lastBundlePreKeyByPeer.keys().next().value;
                        this.lastBundlePreKeyByPeer.delete(oldest);
                    }
                }
            }
        }
        // HB-976 addendum 1: the rotation flag alone missed every
        // mint that replaced the current record outside this call
        // (bootstrap heal, reseed, public mint). The bundle also
        // reports a change when an unpublished replacement mint is
        // outstanding, or when the current record differs from the
        // one the last publication bundle handed out.
        const lastBundle = this.lastBundleSignedPreKey;
        const differsFromLastBundle = lastBundle !== undefined &&
            (lastBundle.keyId !== current.keyId ||
                lastBundle.publicKey.length !== current.keyPair.publicKey.length ||
                !lastBundle.publicKey.every((byte, index) => byte === current.keyPair.publicKey[index]));
        const reportedChanged = signedPreKeyChanged || this.unpublishedSignedPreKeyMint || differsFromLastBundle;
        // Only a publication bundle settles the publication state:
        // a recovery-receipt bundle hands the signed pre-key to
        // one peer, not to the server, so it must not clear the
        // unpublished-mint signal the upload path still needs.
        // HB-1059 addendum 6: an abandoned bundle settles
        // nothing either — the timeout race discarded it, so
        // the rotation it persisted was never handed out;
        // settling here reported signedPreKeyChanged=false
        // forever after and the rotated key was never
        // uploaded. Leaving the state unsettled makes the
        // next bundle report the change.
        if (!reuseUnconsumedOneTimeKey && !this.operationAbandoned()) {
            this.lastBundleSignedPreKey = { keyId: current.keyId, publicKey: new Uint8Array(current.keyPair.publicKey) };
            this.unpublishedSignedPreKeyMint = false;
        }
        // The signed pre-key is copied on the way out (HB-559 facet):
        // `current` may be a live reference into a host store.
        return { signedPreKey: copySignedPreKeyRecord(current), preKeys, signedPreKeyChanged: reportedChanged };
    }
    /** Full structural validation of a peer bundle before the engine sees it. */
    validateBundle(bundle) {
        const fail = invalidBundle;
        if (!isRecord(bundle))
            fail('bundle must be an object');
        const candidate = bundle;
        // HB-1004 addenda 6/15: every field is read exactly once
        // into a local and the byte fields are copied. Validation
        // used to read each field and the validated object then
        // re-read it, so a changing getter stored a registrationId
        // far outside the validated range; and the validated bytes
        // aliased the caller's arrays, so mutating them after the
        // signature check pinned an identity whose signature was
        // never verified.
        // HB-1004 addendum 122: field reads are guarded — a
        // throwing bundle getter is the invalid-bundle verdict,
        // never a raw escape.
        const read = (get, what) => {
            try {
                return get();
            }
            catch {
                return fail(`${what} could not be read`);
            }
        };
        const registrationId = read(() => candidate['registrationId'], 'registrationId');
        const identityKey = read(() => candidate['identityKey'], 'identityKey');
        const signedRaw = read(() => candidate['signedPreKey'], 'signedPreKey');
        const oneTimeRaw = read(() => candidate['oneTimePreKey'], 'oneTimePreKey');
        // HB-729 addendum 35: the bundle key set is closed —
        // a typo'd `oneTimePrekey` used to read as an absent
        // one-time pre-key, silently downgrading the session
        // to SPK-only. An unknown key at any level of the
        // bundle is refused, never dropped.
        const assertBundleKeys = (record, allowed, what) => {
            const keys = read(() => Object.keys(record), what);
            for (const key of keys) {
                if (!allowed.includes(key)) {
                    fail(`${what} carries an unknown key`);
                }
            }
        };
        assertBundleKeys(candidate, ['registrationId', 'identityKey', 'signedPreKey', 'oneTimePreKey'], 'bundle');
        // HB-609 addendum 76: a bundle registrationId of 0 planted
        // a session whose stale-registration recovery could never
        // fire (0 reads as "unknown" downstream). The shared
        // domain is [1, MAX_REGISTRATION_ID].
        if (!isIntegerInRange(registrationId, 1, MAX_REGISTRATION_ID)) {
            fail(`registrationId must be an integer in [1, ${MAX_REGISTRATION_ID}]`);
        }
        // fix2215 (HB-729 addendum 62): the bundle's nested
        // bytes are judged like a definitive record — lawful
        // key material beside a definitive field is material
        // declared failed, not a bundle to build a session
        // and pin TOFU from.
        if (!isPublicKey(identityKey) || hasDefinitiveRefusalFields(identityKey)) {
            fail('identityKey must be a 33-byte prefixed curve public key');
        }
        if (!isRecord(signedRaw))
            fail('signedPreKey must be an object');
        const signed = signedRaw;
        assertBundleKeys(signed, ['keyId', 'publicKey', 'signature'], 'signedPreKey');
        const signedKeyId = read(() => signed['keyId'], 'signedPreKey.keyId');
        const signedPublicKey = read(() => signed['publicKey'], 'signedPreKey.publicKey');
        const signedSignature = read(() => signed['signature'], 'signedPreKey.signature');
        // HB-870 add. 1: a signed pre-key id of 0 is invalid, not
        // merely unusual — the pkmsg mirror requires it nonzero,
        // so a bundle carrying it can never be decrypted by the
        // peer that receives it (see generateSignedPreKey).
        if (!isIntegerInRange(signedKeyId, 1, MAX_KEY_ID))
            fail('signedPreKey.keyId is out of range');
        if (!isPublicKey(signedPublicKey) || hasDefinitiveRefusalFields(signedPublicKey)) {
            fail('signedPreKey.publicKey must be a 33-byte prefixed curve public key');
        }
        if (!isBytes(signedSignature) || byteLengthOf(signedSignature) !== 64 || hasDefinitiveRefusalFields(signedSignature)) {
            fail('signedPreKey.signature must be 64 bytes');
        }
        const validated = {
            registrationId: registrationId,
            identityKey: new Uint8Array(identityKey),
            signedPreKey: {
                keyId: signedKeyId,
                publicKey: new Uint8Array(signedPublicKey),
                signature: new Uint8Array(signedSignature)
            }
        };
        if (oneTimeRaw !== undefined) {
            if (!isRecord(oneTimeRaw))
                fail('oneTimePreKey must be an object');
            const oneTime = oneTimeRaw;
            assertBundleKeys(oneTime, ['keyId', 'publicKey'], 'oneTimePreKey');
            const oneTimeKeyId = read(() => oneTime['keyId'], 'oneTimePreKey.keyId');
            const oneTimePublicKey = read(() => oneTime['publicKey'], 'oneTimePreKey.publicKey');
            // HB-870: a one-time pre-key id of 0 is invalid, not
            // merely unusual — the engine reads it as "no one-time
            // pre-key", so accepting the bundle would build a
            // session that never consumes the key (it stays
            // reusable by every later sender) and a peer whose key
            // 0 is genuinely missing fails with Bad MAC instead of
            // an error naming the id.
            if (!isIntegerInRange(oneTimeKeyId, 1, MAX_KEY_ID))
                fail('oneTimePreKey.keyId is out of range');
            if (!isPublicKey(oneTimePublicKey) || hasDefinitiveRefusalFields(oneTimePublicKey)) {
                fail('oneTimePreKey.publicKey must be a 33-byte prefixed curve public key');
            }
            validated.oneTimePreKey = {
                keyId: oneTimeKeyId,
                publicKey: new Uint8Array(oneTimePublicKey)
            };
        }
        return validated;
    }
    async processPeerBundle(peerId, bundle) {
        const { address } = (0, exports.parsePeerId)(peerId);
        // Validate + snapshot synchronously at call time (HB-1004
        // addendum 6): a bundle mutated while this call sat in the
        // peer queue must not change what gets pinned.
        const validated = this.validateBundle(bundle);
        return this.serializeOp(`peer:${address}`, () => this.processPeerBundleLocked(peerId, validated));
    }
    async processPeerBundleLocked(peerId, validated) {
        const { name, deviceId, address } = (0, exports.parsePeerId)(peerId);
        // The signed pre-key signature binds the bundle's identity key
        // to its signed pre-key, and it must be verified HERE: the
        // engine's outgoing-session path invokes its curve verify
        // helper in an initialisation fast-path mode that returns true
        // without checking anything, so without this explicit call the
        // signature is never verified at all (HB-564). Calling the
        // helper without that extra argument performs the real check.
        let signatureValid = false;
        try {
            signatureValid = engine_api_js_1.engine.curve.verifySignature(Buffer.from(validated.identityKey), Buffer.from(validated.signedPreKey.publicKey), Buffer.from(validated.signedPreKey.signature));
        }
        catch {
            signatureValid = false;
        }
        if (!signatureValid) {
            invalidBundle('signedPreKey.signature does not verify against identityKey');
        }
        const { identity } = await this.ensureIdentity();
        // HB-570 addendum 5: a bundle carrying OUR OWN identity
        // key is never a peer bundle — its SPK signature
        // verifies (we signed it), so without this gate a
        // mis-served copy of our own bundle built a session in
        // the peer's slot keyed by our identity and committed
        // our key as the peer's TOFU pin, locking the genuine
        // peer out as identity-changed. This provider is the
        // only layer that knows our identity; a companion
        // device's identity differs bytewise, so legitimate
        // companion sync is untouched.
        if (byteLengthOf(validated.identityKey) === byteLengthOf(identity.publicKey) &&
            validated.identityKey.every((byte, index) => byte === identity.publicKey[index])) {
            invalidBundle('identityKey is our own identity key, not a peer identity key');
        }
        await this.commitOwedPeerIdentity(address);
        // HB-660 addendum 8: initOutgoing persists the built
        // session before the pin commit below can fail — capture
        // the prior record so a failed bundle leaves no session
        // state behind (see rollbackSession).
        const rollbackSnapshot = await this.captureSessionRollback(address);
        // HB-1059 addendum 4: an abandoned operation whose
        // persist lands late is rolled back to this
        // snapshot on its chain (the failure paths below
        // roll back the same snapshot; the compare-first
        // restore makes the second run a no-op).
        this.chainContext.getStore()?.abandonRollbacks.push(async () => {
            await this.rollbackSession(address, rollbackSnapshot);
        });
        try {
            const builder = new engine_api_js_1.engine.SessionBuilder(this.storageForDevice(deviceId), new engine_api_js_1.engine.ProtocolAddress(name, deviceId));
            // The engine insists on Buffer instances at its boundary, so
            // contract-level Uint8Arrays are converted here and only here.
            const engineBundle = {
                registrationId: validated.registrationId,
                identityKey: Buffer.from(validated.identityKey),
                signedPreKey: {
                    keyId: validated.signedPreKey.keyId,
                    publicKey: Buffer.from(validated.signedPreKey.publicKey),
                    signature: Buffer.from(validated.signedPreKey.signature)
                }
            };
            if (validated.oneTimePreKey) {
                engineBundle.preKey = {
                    keyId: validated.oneTimePreKey.keyId,
                    publicKey: Buffer.from(validated.oneTimePreKey.publicKey)
                };
            }
            await this.storage.withPinBindSuspended(address, () => builder.initOutgoing(engineBundle), { identity: validated.identityKey });
            // The session exists now: only now may the staged TOFU pin
            // become durable (HB-550 facet).
            await this.storage.commitPendingPeerIdentity(address);
        }
        catch (err) {
            // A failed init commits nothing: drop the staged pin so a
            // later legitimate reinstall is not locked out by it.
            this.storage.discardPendingPeerIdentity(address);
            // HB-660 addendum 8: the session initOutgoing stored
            // is part of the failed operation too — roll it back
            // so the next encrypt does not run (and burn ratchet
            // counters) against a session whose pin never landed.
            await this.rollbackSession(address, rollbackSnapshot);
            if (isSignalError(err))
                throw err;
            // HB-570 addendum 2: a trust refusal is not a generic
            // init failure. The bundle is well-formed; its
            // identity key simply is not the pinned one (the peer
            // reinstalled), and resetPeer is the one recovery —
            // the verdict must name it, or a host calling the
            // provider directly cannot tell this from corruption.
            if (isUntrustedIdentityRefusal(err)) {
                throw new errors_js_1.SignalError('identity-changed', 'the peer bundle identity key does not match the pinned identity key; resetPeer is the recovery', { peerId });
            }
            throw new errors_js_1.SignalError('session-init-failed', `failed to build a session from the peer bundle: ${describe(err)}`, {
                peerId
            });
        }
    }
    /**
     * HB-570 recovery surface — see the SignalProvider contract for
     * the full semantics. Runs on the peer's serial chain so it can
     * never interleave with an in-flight bundle/decrypt for the same
     * peer.
     */
    async resetPeer(peerId) {
        const { address } = (0, exports.parsePeerId)(peerId);
        return this.serializeOp(`peer:${address}`, () => this.resetPeerLocked(address));
    }
    /**
     * HB-614 addendum 12 / HB-905 introspection — see the
     * SignalProvider contract. Runs on the peer's serial chain so
     * the read can never interleave with an in-flight bundle or
     * decrypt that is rewriting the same record. The record is the
     * engine's own serialization (the same shape the HB-609
     * pre-checks read): `_sessions` keyed by base64 base key, each
     * entry carrying its `registrationId` and an `indexInfo` whose
     * `closed` is -1 for the open session and whose `used` stamp
     * orders the archived ones. Exactly one shape-valid open
     * session speaks for the peer (HB-905 addendum 2); any other
     * shape — no open entry, several, or a malformed one —
     * answers undefined — the callers treat "unknown" as "no
     * evidence", never as a mismatch.
     */
    // HB-795 addendum 93: stored message-secret retention
    // over the store's optional slot. The remember surface
    // refuses structured when the store retains nothing —
    // pretending retention would strand the edit/revoke
    // handling that reads the secret back. The purge
    // enumerates ids only (listIds) and removes the chat's
    // records; a slotless store holds none, so it answers 0.
    async rememberMessageSecret(chatId, messageId, secret, expiresAtMs) {
        // HB-795 addendum 113: judge the ids and secret at
        // this boundary, before the store sees them.
        const validChatId = reqMessageSecretId(chatId, 'rememberMessageSecret: chatId');
        const validMessageId = reqMessageSecretId(messageId, 'rememberMessageSecret: messageId');
        const validSecret = reqMessageSecretBytes(secret, 'rememberMessageSecret: secret');
        return this.serializeOp('message-secrets', async () => {
            const save = this.store.saveMessageSecret;
            if (typeof save !== 'function') {
                throw new errors_js_1.SignalError('secret-store-unsupported', 'rememberMessageSecret: the configured signal store does not retain message secrets');
            }
            // HB-795 addendum 91: the expiry is validated here,
            // before the store sees it — a host store is not
            // asked to judge a stamp outside the epoch-ms
            // domain. HB-974 addendum 82: the domain carries
            // the tree's year-2100 ceiling — a stamp past it
            // retained the secret effectively forever.
            if (expiresAtMs !== undefined && (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0 || expiresAtMs > MAX_EPOCH_MS)) {
                throw new errors_js_1.SignalError('invalid-record', 'rememberMessageSecret: expiresAtMs must be a positive epoch-millisecond integer within the epoch-ms domain when present');
            }
            // HB-795 addendum 125 (fix1755): an already-expired
            // secret is a no-op, not a save — inserting the dead
            // record at the store cap evicted a live secret for
            // a record no load would ever hand back. A stale
            // stamp must not fail the message path either.
            // HB-795 addendum 143 (fix1970): the short-circuit
            // also kept a live record under the same ids alive
            // past the intended expiry (overwrite-to-dead never
            // reached the store). An expired re-remember now
            // drops the record below it: through the removal
            // slot when the store offers one, otherwise by
            // forwarding the expired save for the store's own
            // expired handling.
            if (expiresAtMs !== undefined && expiresAtMs <= Date.now()) {
                const remove = this.store.removeMessageSecret;
                try {
                    if (typeof remove === 'function') {
                        await remove.call(this.store, validChatId, validMessageId);
                    }
                    else {
                        await save.call(this.store, validChatId, validMessageId, validSecret, expiresAtMs);
                    }
                }
                catch (err) {
                    if (isSignalError(err))
                        throw err;
                    throw new errors_js_1.SignalError('store-failed', `failed to drop the expired message secret: ${describe(err)}`);
                }
                return;
            }
            try {
                await save.call(this.store, validChatId, validMessageId, validSecret, expiresAtMs);
            }
            catch (err) {
                if (isSignalError(err))
                    throw err;
                throw new errors_js_1.SignalError('store-failed', `failed to store the message secret: ${describe(err)}`);
            }
        });
    }
    // HB-795 addendum 91: forget one retained secret — the
    // revoke path's half of retention. A store retaining
    // nothing has nothing to forget, so the slotless case
    // resolves instead of refusing.
    async forgetMessageSecret(chatId, messageId) {
        // HB-795 addendum 113: judge the ids at this boundary.
        const validChatId = reqMessageSecretId(chatId, 'forgetMessageSecret: chatId');
        const validMessageId = reqMessageSecretId(messageId, 'forgetMessageSecret: messageId');
        return this.serializeOp('message-secrets', async () => {
            const remove = this.store.removeMessageSecret;
            if (typeof remove !== 'function') {
                return;
            }
            try {
                await remove.call(this.store, validChatId, validMessageId);
            }
            catch (err) {
                if (isSignalError(err))
                    throw err;
                throw new errors_js_1.SignalError('store-failed', `failed to forget the message secret: ${describe(err)}`);
            }
        });
    }
    async loadMessageSecret(chatId, messageId) {
        // HB-795 addendum 113: judge the ids at this boundary.
        const validChatId = reqMessageSecretId(chatId, 'loadMessageSecret: chatId');
        const validMessageId = reqMessageSecretId(messageId, 'loadMessageSecret: messageId');
        return this.serializeOp('message-secrets', async () => {
            const load = this.store.loadMessageSecret;
            if (typeof load !== 'function') {
                return undefined;
            }
            let secret;
            try {
                secret = await load.call(this.store, validChatId, validMessageId);
            }
            catch (err) {
                if (isSignalError(err))
                    throw err;
                throw new errors_js_1.SignalError('store-failed', `failed to load the message secret: ${describe(err)}`);
            }
            if (secret === undefined) {
                return undefined;
            }
            // HB-795 addendum 113: the contract promises a
            // 32-byte secret — a store answering a number,
            // a string or a short array used to be coerced
            // into zero/short bytes that flowed into
            // edit/revoke proofs. Judge the answer; garbage
            // is this site's corrupt verdict.
            // fix2218 (HB-795 addendum 150): lawful secret
            // bytes carrying a definitive field are not a
            // lawful secret. The adopted slot's judgement
            // (fix2145) refuses them as store-failed first;
            // this guard keeps the verdict if an answer ever
            // reaches here unjudged.
            if (!isBytes(secret) || hasDefinitiveRefusalFields(secret)) {
                throw new errors_js_1.SignalError('corrupt-message-secret', 'the store returned a message secret that is not a byte array');
            }
            let copied;
            try {
                copied = new Uint8Array(secret);
            }
            catch {
                throw new errors_js_1.SignalError('corrupt-message-secret', 'the store returned a message secret that could not be read');
            }
            if (copied.length !== 32) {
                throw new errors_js_1.SignalError('corrupt-message-secret', 'the store returned a message secret that is not 32 bytes');
            }
            // HB-795 addendum 124 (fix1727): a zero or
            // erased-flash fill is corrupt stored material,
            // not a secret — the same verdict the remember
            // boundary now takes at write time.
            if ((0, signal_store_js_1.isZeroOrErasedFillBytes)(copied)) {
                throw new errors_js_1.SignalError('corrupt-message-secret', 'the store returned a message secret that is a zero or erased-flash fill');
            }
            return copied;
        });
    }
    async purgeMessageSecretsForChat(chatId) {
        // HB-795 addendum 113: judge the chat id at this
        // boundary — a ':'-carrying id would purge across
        // chats through the composite-id prefix.
        const validChatId = reqMessageSecretId(chatId, 'purgeMessageSecretsForChat: chatId');
        return this.serializeOp('message-secrets', async () => {
            const listIds = this.store.listIds;
            const remove = this.store.removeMessageSecret;
            if (typeof listIds !== 'function' || typeof remove !== 'function') {
                return 0;
            }
            let rawIds;
            try {
                rawIds = await listIds.call(this.store, 'message-secret');
            }
            catch (err) {
                if (isSignalError(err))
                    throw err;
                throw new errors_js_1.SignalError('store-failed', `failed to enumerate the stored message secrets: ${describe(err)}`);
            }
            // HB-795 addendum 113: judge the enumeration like
            // every sibling provider enumeration — a
            // non-iterable answer or a non-string entry used
            // to escape as a raw TypeError with no code.
            if (!isArrayValue(rawIds)) {
                throw new errors_js_1.SignalError('corrupt-message-secret', 'the store returned a non-array message-secret id list');
            }
            const prefix = `${validChatId}:`;
            let removed = 0;
            let examined = 0;
            // HB-795 addendum 126 (fix1756): dedupe composite
            // ids under the same examined budget — a host
            // enumeration repeating one id removed it thousands
            // of times and reported a `removed` count far past
            // the records that existed.
            const seenIds = new Set();
            try {
                for (const id of rawIds) {
                    examined += 1;
                    if (examined > MAX_MESSAGE_SECRET_ID_ENUMERATION * 10) {
                        throw new errors_js_1.SignalError('corrupt-message-secret', 'the store returned too many message-secret ids');
                    }
                    // HB-1059 addendum 12: stop deleting once
                    // the caller has timed out — the zombie
                    // loop used to hold the message-secrets
                    // chain and fail every queued secret
                    // operation behind it. Landed removals
                    // are idempotent; a later purge finishes
                    // the rest.
                    if (this.operationAbandoned()) {
                        break;
                    }
                    if (typeof id !== 'string') {
                        throw new errors_js_1.SignalError('corrupt-message-secret', 'the store returned a non-string message-secret id');
                    }
                    if (seenIds.has(id))
                        continue;
                    seenIds.add(id);
                    if (!id.startsWith(prefix))
                        continue;
                    const messageId = id.slice(prefix.length);
                    // A remainder outside the message-secret id
                    // domain — carrying ':' (another chat's
                    // composite id), empty, oversize, or with
                    // forbidden characters — names no record
                    // this chat could hold. Leave it standing:
                    // forwarding it to the bundled store's
                    // remove refused structured and wedged the
                    // purge ahead of every valid id behind it
                    // (HB-795 addendum 126, fix1756).
                    try {
                        reqMessageSecretId(messageId, 'purgeMessageSecretsForChat: messageId');
                    }
                    catch {
                        continue;
                    }
                    try {
                        await remove.call(this.store, validChatId, messageId);
                    }
                    catch (err) {
                        if (isSignalError(err))
                            throw err;
                        throw new errors_js_1.SignalError('store-failed', `failed to purge a stored message secret: ${describe(err)}`);
                    }
                    removed += 1;
                }
            }
            catch (err) {
                if (isSignalError(err))
                    throw err;
                throw new errors_js_1.SignalError('corrupt-message-secret', 'the store returned a message-secret id list that could not be read');
            }
            return removed;
        });
    }
    async peerSessionInfo(peerId) {
        const { address } = (0, exports.parsePeerId)(peerId);
        return this.serializeOp(`peer:${address}`, async () => {
            let serialized;
            try {
                serialized = await this.store.loadSession(address);
            }
            catch {
                return undefined;
            }
            if (serialized === undefined) {
                return undefined;
            }
            // HB-982 addendum 29: cap the record text before the
            // parse — the bundled store caps values at 8 MiB, but
            // a host store could hand back a 20M-char record that
            // was parsed and walked whole for an "unknown" answer.
            if (typeof serialized !== 'string' || serialized.length > 8 * 1024 * 1024) {
                return undefined;
            }
            // HB-1015 addendum 42: duplicate-key text is
            // refused at the load boundary, so this
            // read-only scan stays silent over it too
            // instead of reporting the last-wins entry.
            if ((0, stored_json_js_1.storedJsonHasDuplicateKeys)(serialized)) {
                return undefined;
            }
            let parsed;
            try {
                parsed = JSON.parse(serialized);
            }
            catch {
                return undefined;
            }
            if (!isRecord(parsed) || !isRecord(parsed['_sessions'])) {
                return undefined;
            }
            // HB-636 addenda 54/56: the reported session must
            // be one encrypt/decrypt can actually speak for —
            // a record outside the load guard's full domain
            // (zeroed material, an over-cap chain map, a
            // small-order remote identity, a mismatched
            // ephemeral pair, a string counter, a slot at
            // the chain counter, …) answers corrupt-session
            // at load, and reporting its open entry here
            // spoke for a healthy session that does not
            // exist. The shared predicate draws the guard's
            // line; the scan below only extracts the one
            // open entry it vouches for.
            if (!storedSessionRecordInLoadDomain(parsed['_sessions'])) {
                return undefined;
            }
            // HB-905 addendum 2: only the engine's open session
            // speaks for the peer, and only when there is
            // exactly one of it and it is shape-valid. Picking
            // the highest-`used` open entry (or falling back to
            // a closed entry when the open one was malformed)
            // reported a different session than the one
            // encrypt/decrypt actually run through — a
            // retry-receipt consumer could reset a healthy
            // session on another entry's evidence. Anything
            // but exactly one valid open entry is "unknown".
            let openCount = 0;
            let openValid;
            let overflow = false;
            // HB-905 addendum 3: an entry outside the load guard's
            // domain (not a record, no indexInfo, a closed flag
            // that is neither -1 nor a positive stamp) makes the
            // whole record corrupt-session at load — reporting
            // the open entry beside it spoke for a session
            // encrypt/decrypt refuse. Any such entry answers
            // unknown for the record, exactly like the guard.
            let corruptEntry = false;
            // HB-982 addenda 23/29: examine at most the per-record
            // session-entry budget, enumerating keys directly —
            // Object.entries materialized every entry of a hostile
            // record before any cap spoke.
            let examinedEntries = 0;
            for (const baseKey in parsed['_sessions']) {
                examinedEntries += 1;
                if (examinedEntries > MAX_SESSION_ENTRIES_PER_RECORD) {
                    overflow = true;
                    break;
                }
                const session = parsed['_sessions'][baseKey];
                if (!isRecord(session)) {
                    corruptEntry = true;
                    continue;
                }
                const indexInfo = isRecord(session['indexInfo']) ? session['indexInfo'] : undefined;
                if (indexInfo === undefined || !isValidClosedFlag(indexInfo['closed'])) {
                    corruptEntry = true;
                    continue;
                }
                if (indexInfo['closed'] !== -1) {
                    // HB-905 addendum 6: a closed entry is
                    // judged against the load guard's cheap
                    // domain before the record may speak — a
                    // closed entry with a registrationId
                    // outside [1, MAX], a baseKeyType outside
                    // {1, 2}, or an indexInfo.baseKey that is
                    // not its canonical map key is a record
                    // encrypt/decrypt refuse as
                    // corrupt-session, yet the open entry
                    // beside it was reported as live session
                    // evidence.
                    // HB-975 addendum 89: the binding compares
                    // decoded bytes, exactly like the load
                    // guard — a surplus-padding spelling of
                    // the same key is in the load domain, and
                    // string equality answered corrupt for a
                    // record encrypt/decrypt speak through.
                    const closedBaseKeyType = indexInfo['baseKeyType'];
                    const closedIndexBaseKey = indexInfo['baseKey'];
                    const closedIndexBytes = typeof closedIndexBaseKey === 'string' ? new Uint8Array(Buffer.from(closedIndexBaseKey, 'base64')) : undefined;
                    if (!isIntegerInRange(session['registrationId'], 1, MAX_REGISTRATION_ID) ||
                        (closedBaseKeyType !== 1 && closedBaseKeyType !== 2) ||
                        closedIndexBytes === undefined ||
                        !isPublicKey(closedIndexBytes) ||
                        encodeBase64(closedIndexBytes) !== baseKey ||
                        baseKey.length !== 44 ||
                        !BASE64_PATTERN.test(baseKey) ||
                        !isPublicKey(new Uint8Array(Buffer.from(baseKey, 'base64'))) ||
                        encodeBase64(new Uint8Array(Buffer.from(baseKey, 'base64'))) !== baseKey) {
                        corruptEntry = true;
                    }
                    continue;
                }
                openCount += 1;
                // HB-905 addendum 1: the shape-surprise contract
                // covers ranges too — a registrationId past the
                // 14-bit domain, or a map key that is not a
                // base64 33-byte prefixed public key, is not a
                // session this introspection can speak for.
                const registrationId = session['registrationId'];
                // HB-609 addendum 76: 0 is outside the shared
                // domain — it answers "unknown" here, exactly
                // as the message layer's guard reads it.
                if (!isIntegerInRange(registrationId, 1, MAX_REGISTRATION_ID)) {
                    continue;
                }
                // HB-982 addenda 23/29: a 33-byte key encodes to
                // exactly 44 chars — refuse any other map-key length
                // before the pattern test and base64 decode spend.
                if (baseKey.length !== 44 || !BASE64_PATTERN.test(baseKey) || !isPublicKey(new Uint8Array(Buffer.from(baseKey, 'base64')))) {
                    continue;
                }
                // HB-636 addendum 26: the entry must name THIS
                // map key in its indexInfo — a mismatched
                // indexInfo.baseKey is the corrupt record the
                // load guard refuses, and reporting it here
                // spoke for a session encrypt cannot use.
                // HB-975 addendum 89: the binding compares
                // decoded bytes like the load guard — a
                // surplus-padding spelling decodes to the
                // same key and encrypt/decrypt use the
                // record normally, so string equality
                // answered "unknown" for a live session.
                const indexBaseKey = indexInfo['baseKey'];
                const indexBaseKeyBytes = typeof indexBaseKey === 'string' ? new Uint8Array(Buffer.from(indexBaseKey, 'base64')) : undefined;
                if (indexBaseKeyBytes === undefined || !isPublicKey(indexBaseKeyBytes) || encodeBase64(indexBaseKeyBytes) !== baseKey) {
                    continue;
                }
                // HB-636 addendum 28: the reported baseKey must
                // be the canonical spelling — a padding-bit
                // variant (or surplus '=') decoded to a real
                // key and was reported verbatim, so a consumer
                // comparing spellings reset a healthy session.
                if (encodeBase64(new Uint8Array(Buffer.from(baseKey, 'base64'))) !== baseKey) {
                    continue;
                }
                openValid = { registrationId, baseKey };
            }
            return !overflow && !corruptEntry && openCount === 1 ? openValid : undefined;
        });
    }
    async resetPeerLocked(address) {
        // HB-784: the capability check itself derefs the store, and
        // the constructor default only covers `undefined` — a null
        // store escaped here as a raw TypeError before the
        // structured error below could fire.
        // HB-1004 addendum 73: pin the optional store methods once
        // — the capability check read them, then the calls below
        // re-read them, so a getter flipping function→non-function
        // between reads degraded a supported reset into a
        // reset-failed. The pinned locals are what get called.
        const store = this.store;
        // HB-1004 addendum 122: the capability reads are guarded —
        // a throwing removeSession getter escaped raw before the
        // structured verdict below. Unreadable means unsupported.
        let removeSession;
        let removePeerIdentity;
        try {
            removeSession = store === null || store === undefined ? undefined : store.removeSession;
            removePeerIdentity = store === null || store === undefined ? undefined : store.removePeerIdentity;
        }
        catch {
            removeSession = undefined;
            removePeerIdentity = undefined;
        }
        if (typeof removeSession !== 'function' || typeof removePeerIdentity !== 'function') {
            throw new errors_js_1.SignalError('reset-unsupported', 'resetPeer: the configured signal store does not implement removeSession/removePeerIdentity, so peer recovery is unavailable', { peerId: address });
        }
        try {
            this.storage.discardPendingPeerIdentity(address, true);
            // HB-570 addendum 3: snapshot the pin before any
            // removal. Pin-first ordering alone left a
            // half-reset state when the SESSION removal failed:
            // pin gone, dead session alive, and the next
            // ordinary encrypt/decrypt silently re-pinned the
            // dead session's identity (TOFU with no pin), so
            // the lockout the reset meant to clear restored
            // itself with no signal.
            // HB-570 addendum 4: validate the snapshot's shape
            // BEFORE committing to the pin-first order. A
            // malformed pin (32 bytes, a string) snapshot by
            // bytes alone could not be restored — the save
            // boundary refuses it — so a failed session
            // removal left the pin gone beside the live
            // session, the exact half-reset addendum 3 exists
            // to prevent. A pin that is not a restorable
            // public key flips the order below: session
            // first, so a failing session removal leaves the
            // pre-reset state whole, and a failing pin
            // removal afterwards still leaves the malformed
            // pin blocking trust checks (no silent re-pin)
            // for the retry to clear.
            const storedPin = await store.loadPeerIdentity(address);
            const pinSnapshot = storedPin !== undefined && isPublicKey(storedPin) ? new Uint8Array(storedPin) : undefined;
            if (storedPin !== undefined && pinSnapshot === undefined) {
                await removeSession.call(store, address);
                await removePeerIdentity.call(store, address);
            }
            else {
                // Pin first, session second (HB-570 addendum): the pin is
                // the record that locks the peer out — if its removal is
                // the one that fails, nothing has changed and a retry
                // starts from the intact pre-reset state. Removing the
                // session first would leave a half-reset peer (session
                // gone, stale pin still rejecting the peer's new
                // identity) whenever the second removal failed.
                await removePeerIdentity.call(store, address);
                try {
                    await removeSession.call(store, address);
                }
                catch (sessionError) {
                    // Roll the pin back so the failed reset leaves
                    // the pre-reset state whole: with the pin
                    // restored, ordinary traffic keeps answering
                    // identity-changed instead of re-pinning the
                    // dead session. Best-effort — a failing
                    // restore is surfaced on the host seam and the
                    // reset still answers reset-failed.
                    if (pinSnapshot !== undefined) {
                        try {
                            await store.savePeerIdentity(address, pinSnapshot);
                        }
                        catch (restoreError) {
                            this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to restore the peer identity pin after a failed reset: ${describe(restoreError)}`, { peerId: address }));
                        }
                    }
                    throw sessionError;
                }
            }
            // The session the tombstones describe is gone; a
            // rebuilt session's chains are new ratchet keys, so
            // the mirror starts empty with it.
            this.tombstoneMapFor(address).clear();
            // HB-627 addendum 37 (fix1785): the capped mark, not
            // a direct add — the direct add bypassed the
            // 1,000-address hydrated budget entirely.
            this.markTombstonesHydrated(address);
            void this.persistSessionPruneTombstones(address).catch(() => undefined);
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('reset-failed', `failed to reset peer state: ${describe(err)}`, { peerId: address });
        }
    }
    cipherFor(peerId, options) {
        const { name, deviceId } = (0, exports.parsePeerId)(peerId);
        // The cipher carries its own device-bound storage view (HB-719):
        // the trust check inside encrypt/decrypt consults this
        // operation's device even when another peer's operation runs
        // concurrently.
        return new engine_api_js_1.engine.SessionCipher(this.storageForDevice(deviceId, options), new engine_api_js_1.engine.ProtocolAddress(name, deviceId));
    }
    async encryptForPeer(peerId, plaintext) {
        const { address } = (0, exports.parsePeerId)(peerId);
        const snapshot = validatePlaintext(plaintext, 'encryptForPeer');
        return this.serializeOp(`peer:${address}`, () => this.encryptForPeerLocked(peerId, snapshot));
    }
    async encryptForPeerLocked(peerId, plaintext) {
        const data = validatePlaintext(plaintext, 'encryptForPeer');
        await this.ensureIdentity();
        const { address } = (0, exports.parsePeerId)(peerId);
        await this.commitOwedPeerIdentity(address);
        // HB-636 addendum 24: a record whose every entry is
        // closed is a legitimate archived state (decrypt still
        // speaks for it), not corruption — but it holds no
        // session to encrypt through. The engine answered its
        // raw "No open session", wrapped as the generic
        // encrypt-failed, so the caller never took the
        // no-session rebuild path. Name it here, before the
        // engine load guard can call the record corrupt: only
        // a record that parses whole, holds at least one
        // entry, and has every entry closed at an integer
        // stamp takes this verdict — anything malformed falls
        // through to the load guard's corrupt-session.
        try {
            const serialized = await this.store.loadSession(address);
            // HB-636 addendum 44: no record at all is the same
            // "no session to encrypt through" the closed-only
            // verdict below and the decrypt no-record arm
            // (HB-609 addendum 27) already name — falling
            // through to the engine answered the generic
            // encrypt-failed, and only a message-layer regex
            // over the engine's wording rescued the rebuild
            // path. Name it here, by code.
            if (serialized === undefined) {
                throw new errors_js_1.SignalError('no-session', 'encryptForPeer: no session record is stored for this peer', {
                    peerId
                });
            }
            // HB-982 addendum 72: the same pre-parse cap as the
            // adapter load — an oversize record skips this
            // pre-check and the engine load below refuses it
            // as corrupt-session without parsing it whole.
            // HB-1015 addendum 42: duplicate-key text skips
            // the pre-check the same way — the load below
            // owns its corrupt-session verdict.
            if (serialized !== undefined &&
                typeof serialized === 'string' &&
                serialized.length <= MAX_SESSION_RECORD_TEXT_LENGTH &&
                !(0, stored_json_js_1.storedJsonHasDuplicateKeys)(serialized)) {
                const parsed = JSON.parse(serialized);
                if (isRecord(parsed) && isRecord(parsed['_sessions'])) {
                    // HB-982 addendum 79: the closed-only scan takes
                    // the per-record examined budget — an unbounded
                    // every() over thousands of all-closed entries
                    // answered no-session for a record the load
                    // guard refuses as corrupt-session (>128
                    // entries), inverting the classification. Past
                    // the budget the pre-check stays silent and the
                    // engine load below classifies the record.
                    // HB-636 addenda 53/56: the closed-only verdict
                    // answers to the load guard's FULL domain (the
                    // shared storedSessionRecordInLoadDomain
                    // predicate), not the cheap subset addendum 48
                    // checked — an all-closed record with zeroed
                    // material, an over-cap chain map, a
                    // small-order remote identity or a string
                    // counter is corrupt-session at load, and
                    // answering no-session here sent the host down
                    // the rebuild path instead of the purge path,
                    // covering the corruption silently.
                    let examinedEntries = 0;
                    let closedOnly = storedSessionRecordInLoadDomain(parsed['_sessions']);
                    for (const entryKey in parsed['_sessions']) {
                        examinedEntries += 1;
                        if (examinedEntries > MAX_SESSION_ENTRIES_PER_RECORD) {
                            closedOnly = false;
                            break;
                        }
                        const entry = parsed['_sessions'][entryKey];
                        if (!isRecord(entry) || !isRecord(entry['indexInfo'])) {
                            closedOnly = false;
                            break;
                        }
                        const closed = entry['indexInfo']['closed'];
                        // HB-636 addendum 37: an open entry whose
                        // sending counter sits one step below the
                        // wire ceiling cannot encrypt usefully —
                        // this encrypt would persist the ceiling
                        // itself, and the load guard then refuses
                        // the record the save guard just accepted
                        // only to die as invalid-record one step
                        // later. Name it corrupt-session here, one
                        // step early, so send-side recovery fires
                        // instead. Shape surprises fall through to
                        // the load guard like everything else in
                        // this pre-check.
                        if (closed === -1 && isRecord(entry['_chains'])) {
                            for (const chainKeyText in entry['_chains']) {
                                const chain = entry['_chains'][chainKeyText];
                                if (!isRecord(chain) || chain['chainType'] !== 1 || !isRecord(chain['chainKey'])) {
                                    continue;
                                }
                                const counter = chain['chainKey']['counter'];
                                if (typeof counter === 'number' && counter >= MAX_WIRE_COUNTER - 1) {
                                    throw new errors_js_1.SignalError('corrupt-session', 'encryptForPeer: the sending chain counter is at the wire ceiling', { peerId });
                                }
                            }
                        }
                        // HB-636 addendum 31: closed=0 used to pass
                        // this scan (integer, not negative) and take
                        // the no-session verdict for a record the
                        // load guard refuses as corrupt-session —
                        // the host then rebuilt instead of purging.
                        // Only a positive stamp is a closed entry;
                        // anything else falls through to the load
                        // guard's corrupt-session.
                        if (!isClosedFlag(closed)) {
                            closedOnly = false;
                            break;
                        }
                    }
                    closedOnly = closedOnly && examinedEntries > 0;
                    if (closedOnly) {
                        throw new errors_js_1.SignalError('no-session', 'encryptForPeer: the stored session record holds only closed sessions', {
                            peerId
                        });
                    }
                }
            }
        }
        catch (err) {
            if (isSignalError(err)) {
                throw err;
            }
            // A store read or parse failure falls through: the
            // engine load below surfaces it with its own
            // structured verdict.
        }
        // HB-660 addendum 8: the engine advances and persists
        // the sending ratchet inside encrypt(), before the pin
        // commit below can fail. Capture the record first so
        // any failure from here on rolls the advance back
        // instead of burning a counter per retry (see
        // rollbackSession).
        const rollbackSnapshot = await this.captureSessionRollback(address);
        // HB-1059 addendum 4: an abandoned operation whose
        // persist lands late is rolled back to this
        // snapshot on its chain (the failure paths below
        // roll back the same snapshot; the compare-first
        // restore makes the second run a no-op).
        this.chainContext.getStore()?.abandonRollbacks.push(async () => {
            await this.rollbackSession(address, rollbackSnapshot);
        });
        let result;
        try {
            result = await this.cipherFor(peerId).encrypt(Buffer.from(data));
            await this.storage.commitPendingPeerIdentity(address);
        }
        catch (err) {
            this.storage.discardPendingPeerIdentity(address);
            await this.rollbackSession(address, rollbackSnapshot);
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('encrypt-failed', `failed to encrypt for peer: ${describe(err)}`, { peerId });
        }
        // Engine ciphertext types: 3 = pre-key message, 1 = ratchet message.
        if (result.type !== 3 && result.type !== 1) {
            await this.rollbackSession(address, rollbackSnapshot);
            throw new errors_js_1.SignalError('encrypt-failed', `engine returned an unknown ciphertext type ${result.type}`, {
                peerId
            });
        }
        const kind = result.type === 3 ? 'pkmsg' : 'msg';
        if (!isBytes(result.body)) {
            await this.rollbackSession(address, rollbackSnapshot);
            throw new errors_js_1.SignalError('encrypt-failed', 'engine returned a non-binary ciphertext body', { peerId });
        }
        return { kind, body: new Uint8Array(result.body) };
    }
    async decryptFromPeer(peerId, kind, body) {
        const { address } = (0, exports.parsePeerId)(peerId);
        // HB-1004 addendum 48: validate + copy synchronously at
        // the call boundary, before queueing — the locked body
        // runs after the peer chain, and the caller's live array
        // must not be what it reads then.
        const snapshot = validateCiphertextBody(body, 'decryptFromPeer');
        return this.serializeOp(`peer:${address}`, () => this.decryptFromPeerLocked(peerId, kind, snapshot));
    }
    async decryptFromPeerLocked(peerId, kind, body) {
        if (kind === 'skmsg') {
            throw new errors_js_1.SignalError('unsupported-kind', 'decryptFromPeer: sender-key ciphertext (skmsg) is not valid on the 1:1 path; use decryptFromGroup', { peerId });
        }
        if (kind !== 'pkmsg' && kind !== 'msg') {
            throw new errors_js_1.SignalError('unsupported-kind', `decryptFromPeer: unknown ciphertext kind "${echoRejectedSignalValue(kind)}"`, {
                peerId
            });
        }
        const data = validateCiphertextBody(body, 'decryptFromPeer');
        // Values the post-mirror pre-checks below need (HB-609
        // addenda 22 and 25): the pre-key envelope's base key and
        // the ratchet message's ephemeral key + counter, captured
        // while the mirror walks the body.
        let pkBaseKey;
        let pkIdentityKey;
        let pkInnerPreviousCounter;
        // HB-1090 addendum 1: the pre-key slots the envelope
        // names, captured for the pkmsg negative-cache key.
        let pkPreKeyId;
        let pkSignedPreKeyId;
        let msgEphemeralKey;
        let msgCounter;
        let msgPreviousCounter;
        let msgCiphertext;
        // The pre-key envelope's INNER ratchet message ephemeral
        // key + counter (HB-627 addendum 7): a redelivered first
        // message whose skipped slot is still buffered (both
        // sides initiated, later messages already decrypted)
        // reaches the engine as a pkmsg, so the slot-presence
        // pre-check needs the inner addressing too.
        let pkInnerEphemeralKey;
        let pkInnerCounter;
        // Pre-decrypt body validation (HB-609 addendum 11): the
        // engine checks the version byte and protobuf-decodes the
        // body BEFORE any session state is touched, but its raw
        // errors were wrapped as 'decrypt-failed' by the catch
        // below and counted by the caller as session failures —
        // three garbage stanzas reset a healthy session. Mirror
        // both checks here so a body the engine could never even
        // decode is refused as 'invalid-ciphertext' (a pre-decrypt
        // validation code the caller never escalates on) instead.
        // The version rule is the engine's own: the tuple byte
        // (current, minimum) must satisfy current >= 3 and
        // minimum <= 3.
        const versionByte = data[0];
        const versionCompatible = versionByte !== undefined && (versionByte >> 4) >= 3 && (versionByte & 0xf) <= 3;
        // HB-636 addendum 58 (fix1575): the mirror walk takes
        // the ENGINE decoder's semantics, not the kernel
        // walker's stricter ones. readProtoFields refused
        // three body shapes the engine decodes and decrypts:
        // a field-0 tag ahead of the judged fields (the
        // engine skips field 0 silently), a wire-3 group
        // field (the engine skips the group), and more than
        // 1024 fields (the kernel cap is a handshake bound,
        // not an engine one) — each landed as
        // invalid-ciphertext here while the engine would
        // have decrypted, ack-dropping a genuine message a
        // relay merely re-framed. This walk therefore:
        // truncates tags to the engine's uint32 domain (a
        // giant tag wrapping onto a judged field counts as
        // that field, so duplicate detection sees what the
        // engine's last-wins reader sees), skips field 0 and
        // groups structurally, ends the walk at a top-level
        // group-end like the engine's decode loop, refuses
        // wire 6/7 and any truncation, and records only the
        // judged fields 1-8 (at most two occurrences each —
        // the mirror needs the first occurrence and the
        // duplicate verdict). The work bound is the span
        // itself: every field costs at least two span
        // bytes, so the walk is linear in the body the
        // caller already bounded. Tag and value varints
        // past the engine's 5-byte uint32 domain refuse
        // the walk, the same verdict engineVarintViolation
        // reached before.
        const walkFields = (span) => {
            const spanLength = byteLengthOf(span);
            if (spanLength < 0) {
                return undefined;
            }
            const fields = [];
            const recorded = new Map();
            let cursor = 0;
            const readVarint = () => {
                let result = 0n;
                let shift = 0n;
                for (let i = 0; i < 10; i++) {
                    if (cursor >= spanLength) {
                        return undefined;
                    }
                    const byte = span[cursor++];
                    result |= BigInt(byte & 0x7f) << shift;
                    if ((byte & 0x80) === 0) {
                        return { value: result, bytes: i + 1 };
                    }
                    shift += 7n;
                }
                return undefined;
            };
            const skipValue = (wire, depth) => {
                if (wire === 0) {
                    const value = readVarint();
                    return value !== undefined && value.bytes <= 5;
                }
                if (wire === 1 || wire === 5) {
                    const fixed = wire === 1 ? 8 : 4;
                    if (cursor + fixed > spanLength) {
                        return false;
                    }
                    cursor += fixed;
                    return true;
                }
                if (wire === 2) {
                    const length = readVarint();
                    if (length === undefined || length.bytes > 5 || length.value > BigInt(spanLength - cursor)) {
                        return false;
                    }
                    cursor += Number(length.value);
                    return true;
                }
                if (wire === 3) {
                    if (depth >= 100) {
                        return false;
                    }
                    for (;;) {
                        if (cursor >= spanLength) {
                            return false;
                        }
                        const groupTag = readVarint();
                        if (groupTag === undefined || groupTag.bytes > 5) {
                            return false;
                        }
                        const groupWire = Number(groupTag.value & 0xffffffffn) & 7;
                        if (groupWire === 4) {
                            return true;
                        }
                        if (groupWire === 6 || groupWire === 7 || !skipValue(groupWire, depth + 1)) {
                            return false;
                        }
                    }
                }
                return false;
            };
            while (cursor < spanLength) {
                const tag = readVarint();
                if (tag === undefined || tag.bytes > 5) {
                    return undefined;
                }
                const tag32 = Number(tag.value & 0xffffffffn);
                const field = tag32 >>> 3;
                const wire = tag32 & 7;
                if (wire === 4) {
                    break;
                }
                if (wire === 6 || wire === 7) {
                    return undefined;
                }
                const occurrences = recorded.get(field) ?? 0;
                const record = field >= 1 && field <= 8 && occurrences < 2;
                if (wire === 0) {
                    const value = readVarint();
                    if (value === undefined || value.bytes > 5) {
                        return undefined;
                    }
                    if (record) {
                        fields.push({ field, wire: 0, varint: value.value, tagBytes: tag.bytes, valueBytes: value.bytes });
                        recorded.set(field, occurrences + 1);
                    }
                }
                else if (wire === 2) {
                    const length = readVarint();
                    if (length === undefined || length.bytes > 5 || length.value > BigInt(spanLength - cursor)) {
                        return undefined;
                    }
                    const fieldLength = Number(length.value);
                    if (record) {
                        fields.push({ field, wire: 2, bytes: span.subarray(cursor, cursor + fieldLength), tagBytes: tag.bytes, valueBytes: length.bytes });
                        recorded.set(field, occurrences + 1);
                    }
                    cursor += fieldLength;
                }
                else if (wire === 1 || wire === 5) {
                    const fixed = wire === 1 ? 8 : 4;
                    if (cursor + fixed > spanLength) {
                        return undefined;
                    }
                    if (record) {
                        fields.push({ field, wire, bytes: span.subarray(cursor, cursor + fixed), tagBytes: tag.bytes });
                        recorded.set(field, occurrences + 1);
                    }
                    cursor += fixed;
                }
                else {
                    // A judged field carried as a group records
                    // its presence with no usable value, so
                    // the mirror refuses its shape exactly
                    // like a wrong-wire field; the group
                    // itself is skipped structurally.
                    if (record) {
                        fields.push({ field, wire: 2, tagBytes: tag.bytes });
                        recorded.set(field, occurrences + 1);
                    }
                    if (!skipValue(wire, 0)) {
                        return undefined;
                    }
                }
            }
            return fields;
        };
        const mirrorViolation = (fields, rules) => {
            for (const rule of rules) {
                const occurrences = fields.filter((candidate) => candidate.field === rule.field);
                if (occurrences.length > 1) {
                    return `field ${rule.field} is duplicated`;
                }
                const occurrence = occurrences[0];
                if (occurrence === undefined) {
                    if (rule.required) {
                        return `field ${rule.field} is missing`;
                    }
                    continue;
                }
                if (rule.kind === 'key' && !isPublicKey(occurrence.bytes)) {
                    return `field ${rule.field} is not a 33-byte 0x05-prefixed public key`;
                }
                if (rule.kind === 'bytes' && (occurrence.wire !== 2 || occurrence.bytes === undefined || byteLengthOf(occurrence.bytes) <= 0)) {
                    return `field ${rule.field} is not a non-empty length-delimited field`;
                }
                if (rule.kind === 'varint' && (occurrence.wire !== 0 || occurrence.varint === undefined)) {
                    return `field ${rule.field} is not a varint field`;
                }
                // HB-609 addendum 90: the counter fields are uint32
                // on the engine's reader — a varint past
                // MAX_WIRE_COUNTER is truncated modulo 2^32 there,
                // so the mirror's unbounded bigint and the
                // engine's counter diverged: a replay re-encoded
                // at 2^32 + 0 read as a far-future counter here
                // (invalid-ciphertext, ack-drop) while the engine
                // saw counter 0. A relay can re-encode a varint
                // without the MAC key, so the domain is enforced
                // here, like the key-id and registration domains
                // beside it.
                if (rule.kind === 'varint-counter' &&
                    (occurrence.wire !== 0 ||
                        occurrence.varint === undefined ||
                        occurrence.varint > BigInt(MAX_WIRE_COUNTER))) {
                    return `field ${rule.field} is not a counter in [0, ${MAX_WIRE_COUNTER}]`;
                }
                if (rule.kind === 'varint-nonzero' &&
                    (occurrence.wire !== 0 || occurrence.varint === undefined || occurrence.varint === 0n)) {
                    return `field ${rule.field} is not a non-zero varint field`;
                }
                // HB-609 addendum 54: a key id past MAX_KEY_ID
                // names a key this provider can never hold —
                // the engine answered it from the load phase
                // as missing-pre-key/missing-signed-pre-key,
                // the classes that draw a bundled retry
                // receipt for an id that can never be owned.
                // The mirror takes the mint range [1,
                // MAX_KEY_ID] and refuses it as
                // invalid-ciphertext instead.
                if (rule.kind === 'varint-key-id' &&
                    (occurrence.wire !== 0 ||
                        occurrence.varint === undefined ||
                        occurrence.varint < 1n ||
                        occurrence.varint > BigInt(MAX_KEY_ID))) {
                    return `field ${rule.field} is not a key id in [1, ${MAX_KEY_ID}]`;
                }
                // HB-609 addendum 98: the one-time pre-key id
                // (field 1) carries the engine's SPK-only
                // sentinel — its decoder reads an explicit 0
                // exactly like an absent field and builds the
                // session without a one-time pre-key. The
                // key-id domain above refused that explicit 0
                // as invalid-ciphertext, ack-dropping a message
                // the engine decrypts. Field 1 therefore takes
                // 0 as absent beside [1, MAX_KEY_ID]; the
                // signed pre-key id (field 6) has no such
                // sentinel and keeps the strict domain.
                if (rule.kind === 'varint-key-id-sentinel' &&
                    (occurrence.wire !== 0 ||
                        occurrence.varint === undefined ||
                        occurrence.varint > BigInt(MAX_KEY_ID))) {
                    return `field ${rule.field} is not a key id in [0, ${MAX_KEY_ID}]`;
                }
                // HB-609 addendum 49: the registration id sits
                // OUTSIDE the inner MAC, so a peer or relay can
                // rewrite it undetected — past MAX_REGISTRATION_ID
                // the first decrypt succeeded, the poisoned
                // session record then failed every reply as
                // corrupt-session until a manual reset. The
                // mirror takes the bundle range and refuses it as
                // invalid-ciphertext before the engine.
                // HB-609 addendum 76: the range is [1,
                // MAX_REGISTRATION_ID] — a 0 (or, in the strict
                // walk, an absent field 5) planted a session
                // whose registration recovery could never fire.
                if (rule.kind === 'varint-registration' &&
                    (occurrence.wire !== 0 ||
                        occurrence.varint === undefined ||
                        occurrence.varint < 1n ||
                        occurrence.varint > BigInt(MAX_REGISTRATION_ID))) {
                    return `field ${rule.field} is not a registration id in [1, ${MAX_REGISTRATION_ID}]`;
                }
            }
            return undefined;
        };
        // HB-609 addendum 102: the engine decoder reads
        // every tag and varint value (and length) as a
        // uint32 varint — an encoding past 5 bytes throws
        // inside the engine and landed as a decrypt-failed
        // strike, while this mirror's 10-byte-tolerant
        // walk waved it through. A relay can re-encode a
        // varint outside the inner MAC (the envelope's
        // trailing id fields) without any key. Any field
        // the body forwards to the engine therefore takes
        // the engine's 5-byte domain here.
        const engineVarintViolation = (fields) => {
            for (const field of fields) {
                if ((field.tagBytes ?? 0) > 5 || (field.valueBytes ?? 0) > 5) {
                    return `field ${field.field} carries a varint past the engine decoder's 5-byte domain`;
                }
            }
            return undefined;
        };
        // Inner ratchet-message validation (HB-609 addendum 18):
        // the pre-key envelope's message field carries a whole
        // ratchet message (version byte, fields, trailing 8-byte
        // MAC) that the old mirror never decoded at all — inner
        // garbage, an incompatible inner version, or a missing /
        // empty inner key or ciphertext field passed straight to
        // the engine and failed there as a strike.
        const innerViolation = (messageBytes) => {
            if (byteLengthOf(messageBytes) <= 9) {
                return 'inner message is too short to carry a field plus its MAC';
            }
            const innerVersion = messageBytes[0];
            if (innerVersion === undefined || (innerVersion >> 4) < 3 || (innerVersion & 0xf) > 3) {
                return 'inner message carries an incompatible version byte';
            }
            const innerFields = walkFields(messageBytes.subarray(1, byteLengthOf(messageBytes) - 8));
            if (innerFields === undefined) {
                return 'inner message is not a decodable protobuf payload';
            }
            const innerVarintViolation = engineVarintViolation(innerFields);
            if (innerVarintViolation !== undefined) {
                return innerVarintViolation;
            }
            return mirrorViolation(innerFields, [
                { field: 1, kind: 'key', required: true },
                { field: 2, kind: 'varint-counter', required: false },
                { field: 3, kind: 'varint-counter', required: false },
                { field: 4, kind: 'bytes', required: true }
            ]);
        };
        if (kind === 'pkmsg') {
            // On the pre-key path the engine runs the version
            // check before its session queue and decodes the
            // whole remainder as the pre-key envelope, so both
            // checks are mirrored as pre-state validation.
            if (!versionCompatible) {
                throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ciphertext carries an incompatible version byte', { peerId });
            }
            // The decode mirror walks the span past the version
            // byte — the pre-key envelope carries no MAC of its
            // own (the MAC belongs to the inner ratchet message
            // inside the envelope's message field). The strict
            // walker also trips on a corrupted trailing varint:
            // the envelope's two scalar id fields sit AFTER the
            // message field, and a genuine envelope whose final
            // id byte is corrupt is the engine's failure to
            // classify, not undecodable garbage (HB-660 addenda
            // 2/3 controls). So when the full-span walk fails,
            // retry with the tail trimmed by up to the size of
            // those two trailing fields; a body is refused here
            // only when no trim still yields the message field.
            // The full-span walk is held to the same criterion
            // (HB-609 addendum 13): a protobuf-valid envelope
            // WITHOUT the message field is not a pre-key message
            // at all — letting it through sent it to the engine,
            // whose failure landed as an escalation strike
            // ('decrypt-failed', or 'missing-signed-pre-key' for
            // the empty-span 1-byte body) instead of this
            // pre-decrypt refusal.
            let fields = walkFields(data.subarray(1));
            let strictFields = fields !== undefined;
            // HB-609 addendum 84: the trim fallback exists for a
            // genuine envelope whose trailing bytes the engine
            // can still classify (HB-660 addenda 2/3) — a tail
            // the engine cannot decode at all (an unterminated
            // varint where field 6 belongs, a body truncated
            // mid-field, a stray 0xff) used to ride the fallback
            // into the engine, whose protobuf decode failure
            // landed as a decrypt-failed strike against a
            // healthy session. A trim is now accepted only when
            // the dropped tail is a prefix of a valid field
            // sequence AND the surviving walk still carries
            // both trailing id fields (5 and 6) complete — the
            // envelope was whole and only extra tail bytes are
            // corrupt. Anything else is undecodable garbage and
            // takes the invalid-ciphertext verdict below.
            // HB-609 addendum 97: addendum 84 accepted any tail
            // that was a syntactically valid PREFIX of a field
            // sequence, but the engine cannot decode an
            // incomplete field at all — a bare field-6 tag with
            // no value byte, or a length-delimited field whose
            // declared length overruns the body, rode the trim
            // into the engine and landed as a decrypt-failed
            // strike. The trim now accepts a tail only when
            // every field in it is complete, with one retained
            // shape: a scalar (varint) field whose value varint
            // carries at least one byte and dangles on its
            // continuation bit — the corrupt trailing id byte
            // the HB-660 controls keep as the engine's to
            // classify. Every other incompleteness (a tag with
            // no value byte, an unterminated tag, a truncated
            // length-delimited or fixed-width field) is
            // undecodable garbage and takes the
            // invalid-ciphertext verdict below.
            const tailIsFieldSequencePrefix = (tail) => {
                let offset = 0;
                const readVarintPrefix = () => {
                    let value = 0n;
                    let shift = 0n;
                    let bytes = 0;
                    while (offset < tail.length) {
                        const byte = tail[offset];
                        offset += 1;
                        bytes += 1;
                        value |= BigInt(byte & 0x7f) << shift;
                        shift += 7n;
                        if (shift > 70n)
                            return undefined;
                        if ((byte & 0x80) === 0)
                            return { value, complete: true, bytes };
                    }
                    return { value, complete: false, bytes };
                };
                while (offset < tail.length) {
                    const tag = readVarintPrefix();
                    if (tag === undefined)
                        return false;
                    const wire = Number(tag.value & 7n);
                    // Wire types 3/4 (groups) and 6/7 never occur
                    // in this envelope; the low 3 bits are fixed
                    // by the first tag byte, so an incomplete tag
                    // already proves them.
                    if (wire !== 0 && wire !== 1 && wire !== 2 && wire !== 5)
                        return false;
                    if (!tag.complete)
                        return false;
                    // HB-609 addendum 102: the tail is judged
                    // with the engine decoder's semantics.
                    // A tag past the 5-byte uint32 domain
                    // throws inside the engine (a strike);
                    // a field number past the protobuf
                    // maximum is truncated to uint32 there,
                    // so a giant tag naming no field here
                    // overrode envelope fields 1/5/6 in the
                    // engine. Field 0, by contrast, the
                    // engine skips silently — a complete
                    // field-0 tail is accepted like the
                    // engine accepts it.
                    if (tag.bytes > 5)
                        return false;
                    if (tag.value >> 3n > 0x1fffffffn)
                        return false;
                    if (wire === 0) {
                        const value = readVarintPrefix();
                        if (value === undefined)
                            return false;
                        // HB-609 addendum 112: a scalar value
                        // varint dangling on its continuation
                        // bit is undecodable by the engine
                        // (its varint reader throws at the
                        // body end) — the addendum-97 retained
                        // shape was the one tail that still
                        // landed as a strike. The trim
                        // already requires fields 5 and 6
                        // complete in the surviving walk, so
                        // a dangling tail value is never the
                        // genuine trailing id byte the
                        // HB-660 controls protect.
                        if (!value.complete)
                            return false;
                        if (value.bytes > 5)
                            return false;
                    }
                    else if (wire === 2) {
                        const length = readVarintPrefix();
                        if (length === undefined)
                            return false;
                        if (!length.complete)
                            return false;
                        if (length.bytes > 5)
                            return false;
                        if (length.value > BigInt(tail.length - offset))
                            return false;
                        offset += Number(length.value);
                    }
                    else {
                        const fixed = wire === 1 ? 8 : 4;
                        if (tail.length - offset < fixed)
                            return false;
                        offset += fixed;
                    }
                }
                return true;
            };
            for (let trim = 1; fields === undefined && trim <= 12 && data.length - trim > 2; trim += 1) {
                const trimmed = walkFields(data.subarray(1, data.length - trim));
                if (trimmed !== undefined &&
                    trimmed.some((field) => field.field === 4) &&
                    trimmed.some((field) => field.field === 5) &&
                    trimmed.some((field) => field.field === 6) &&
                    tailIsFieldSequencePrefix(data.subarray(data.length - trim))) {
                    fields = trimmed;
                    strictFields = false;
                }
            }
            if (fields === undefined || !fields.some((field) => field.field === 4)) {
                throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ciphertext body is not a decodable protobuf payload', { peerId });
            }
            // Full required-field validation on the untrimmed walk
            // (HB-609 addenda 15-19, 21, 23): the base key and
            // identity key must be genuine curve public keys, the
            // signed pre-key id must be present and non-zero, and
            // no required field may be duplicated. The trimmed
            // fallback above stays on the legacy criterion — its
            // tail fields may be cut off by the trim itself
            // (HB-660 addenda 2/3), so presence is not required
            // there; the inner message is validated either way.
            if (strictFields) {
                const varintViolation = engineVarintViolation(fields);
                if (varintViolation !== undefined) {
                    throw new errors_js_1.SignalError('invalid-ciphertext', `decryptFromPeer: pre-key envelope ${varintViolation}`, { peerId });
                }
                const violation = mirrorViolation(fields, [
                    { field: 1, kind: 'varint-key-id-sentinel', required: false },
                    { field: 2, kind: 'key', required: true },
                    { field: 3, kind: 'key', required: true },
                    { field: 4, kind: 'bytes', required: true },
                    // HB-609 addendum 76: field 5 is required in
                    // the strict walk — an envelope without it
                    // planted a regId-0 session. The trimmed
                    // fallback below keeps it optional (the trim
                    // may have cut it) but still refuses a 0.
                    { field: 5, kind: 'varint-registration', required: true },
                    { field: 6, kind: 'varint-key-id', required: true },
                    // HB-1088 allocation: the recorded Kyber
                    // pre-key fields (7 = kyber pre-key id,
                    // 8 = kyber ciphertext) are shape-checked
                    // when present; the pair rule below
                    // refuses a half pair. The PQ ratchet
                    // itself stays a product decision
                    // (D-2937-A) — the mirror only judges
                    // the envelope shape the engine reads.
                    { field: 7, kind: 'varint-key-id', required: false },
                    { field: 8, kind: 'bytes', required: false }
                ]);
                if (violation !== undefined) {
                    throw new errors_js_1.SignalError('invalid-ciphertext', `decryptFromPeer: pre-key envelope ${violation}`, { peerId });
                }
            }
            else {
                // Trimmed fallback (HB-609 addendum 15 facet 2): the
                // trim only ever cuts TAIL bytes, so the fields that
                // sit BEFORE the message field — the base key and
                // the identity key — cannot have been cut off by it:
                // a trimmed walk that lacks them, or carries them in
                // a shape the engine could never use, is not the
                // genuine-envelope-with-a-corrupt-tail the fallback
                // exists for (HB-660 addenda 2/3), it is a body the
                // engine could never decrypt at all. The trailing
                // scalar ids (fields 1/5/6) sit after the message
                // field and may legitimately be trimmed away, so
                // they are only shape-checked when they survive.
                const varintViolation = engineVarintViolation(fields);
                if (varintViolation !== undefined) {
                    throw new errors_js_1.SignalError('invalid-ciphertext', `decryptFromPeer: pre-key envelope ${varintViolation}`, { peerId });
                }
                const violation = mirrorViolation(fields, [
                    { field: 1, kind: 'varint-key-id-sentinel', required: false },
                    { field: 2, kind: 'key', required: true },
                    { field: 3, kind: 'key', required: true },
                    { field: 4, kind: 'bytes', required: true },
                    { field: 5, kind: 'varint-registration', required: false },
                    { field: 6, kind: 'varint-key-id', required: false },
                    { field: 7, kind: 'varint-key-id', required: false },
                    { field: 8, kind: 'bytes', required: false }
                ]);
                if (violation !== undefined) {
                    throw new errors_js_1.SignalError('invalid-ciphertext', `decryptFromPeer: pre-key envelope ${violation}`, { peerId });
                }
            }
            // HB-1088 allocation: no kyber pair rule — the
            // engine tolerates a lone field 7 as a complete
            // unknown field and decrypts (HB-609 addendum
            // 97 control), so refusing a half pair would
            // ack-drop a message the engine decrypts. The
            // mirror judges each kyber field's shape only
            // (the rule sets above); pairing is the PQ
            // ratchet's own concern (D-2937-A).
            const messageField = fields.filter((field) => field.field === 4).at(-1);
            if (messageField?.bytes !== undefined) {
                const violation = innerViolation(messageField.bytes);
                if (violation !== undefined) {
                    throw new errors_js_1.SignalError('invalid-ciphertext', `decryptFromPeer: pre-key envelope ${violation}`, { peerId });
                }
                const innerFields = walkFields(messageField.bytes.subarray(1, byteLengthOf(messageField.bytes) - 8));
                if (innerFields !== undefined) {
                    pkInnerEphemeralKey = innerFields.find((field) => field.field === 1)?.bytes;
                    // HB-627 addendum 16: an absent inner counter
                    // field is counter 0 on the engine's reader
                    // (the protobuf default), not "unknown" —
                    // leaving it undefined skipped the addendum
                    // 7 slot-presence arm for exactly the first
                    // message of a chain, the redelivery shape
                    // that arm exists for.
                    pkInnerCounter = innerFields.find((field) => field.field === 2)?.varint ?? 0n;
                    pkInnerPreviousCounter = innerFields.find((field) => field.field === 3)?.varint ?? 0n;
                }
            }
            pkBaseKey = fields.find((field) => field.field === 2)?.bytes;
            pkIdentityKey = fields.find((field) => field.field === 3)?.bytes;
            const pkPreKeyIdVarint = fields.find((field) => field.field === 1)?.varint;
            pkPreKeyId =
                pkPreKeyIdVarint !== undefined && pkPreKeyIdVarint <= BigInt(MAX_KEY_ID) ? Number(pkPreKeyIdVarint) : undefined;
            const pkSignedPreKeyIdVarint = fields.find((field) => field.field === 6)?.varint;
            pkSignedPreKeyId =
                pkSignedPreKeyIdVarint !== undefined && pkSignedPreKeyIdVarint >= 1n && pkSignedPreKeyIdVarint <= BigInt(MAX_KEY_ID)
                    ? Number(pkSignedPreKeyIdVarint)
                    : undefined;
        }
        else {
            // On the ratchet path the engine checks the version
            // byte and the body size as part of decoding the
            // message, before any session state is touched — but
            // a body failing either check used to surface through
            // the per-session attempts as 'decrypt-failed', an
            // escalation strike. Both checks are mirrored here,
            // symmetric with the pre-key branch (HB-609 addendum
            // 14): an incompatible version byte, or a body too
            // short to carry even one field plus the trailing
            // 8-byte MAC (a valid ratchet body is at least 10
            // bytes), is refused as 'invalid-ciphertext'. A
            // compatible body of decodable size is then walked
            // over exactly the bytes the engine decodes: the span
            // past the version byte, minus the trailing 8-byte
            // MAC.
            if (!versionCompatible || data.length <= 9) {
                throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ciphertext body is too short or carries an incompatible version byte', { peerId });
            }
            const msgFields = walkFields(data.subarray(1, data.length - 8));
            if (msgFields === undefined) {
                throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ciphertext body is not a decodable protobuf payload', { peerId });
            }
            // Full required-field validation (HB-609 addenda 15-17,
            // 19, 24): the ephemeral key must be a genuine curve
            // public key, the counter must appear at most once
            // as a varint, and the ciphertext must be a non-empty
            // length-delimited field; no required field may be
            // duplicated.
            // HB-609 addendum 99: the counter fields are optional
            // on the engine's reader — an absent field 2 is
            // counter 0 and an absent field 3 is
            // previousCounter 0 (the protobuf defaults, already
            // mirrored for the pre-key inner message by HB-627
            // addendum 16). Requiring field 2 refused a genuine
            // counter-0 fresh-chain message whose MAC verified,
            // and an absent field 3 left msgPreviousCounter
            // undefined, so the fresh-chain pre-check never ran
            // and its MAC failure landed as a strike instead of
            // the addendum 40 content verdict.
            const varintViolation = engineVarintViolation(msgFields);
            if (varintViolation !== undefined) {
                throw new errors_js_1.SignalError('invalid-ciphertext', `decryptFromPeer: ratchet message ${varintViolation}`, { peerId });
            }
            const violation = mirrorViolation(msgFields, [
                { field: 1, kind: 'key', required: true },
                { field: 2, kind: 'varint-counter', required: false },
                { field: 3, kind: 'varint-counter', required: false },
                { field: 4, kind: 'bytes', required: true }
            ]);
            if (violation !== undefined) {
                throw new errors_js_1.SignalError('invalid-ciphertext', `decryptFromPeer: ratchet message ${violation}`, { peerId });
            }
            msgEphemeralKey = msgFields.find((field) => field.field === 1)?.bytes;
            msgCounter = msgFields.find((field) => field.field === 2)?.varint ?? 0n;
            msgPreviousCounter = msgFields.find((field) => field.field === 3)?.varint ?? 0n;
            msgCiphertext = msgFields.find((field) => field.field === 4)?.bytes;
        }
        const { identity } = await this.ensureIdentity();
        // HB-570 addendum 6: the bundle path refuses our own
        // identity key as a peer's (addendum 5); the pkmsg
        // path had no mirror. An envelope whose field 3 IS
        // our identity key — crafted by a process sharing
        // our identity material — decrypted and committed
        // our own key as the peer's TOFU pin, locking the
        // genuine peer out as identity-changed. Refuse it
        // before any session or pin state is touched; a
        // companion device's identity differs bytewise, so
        // legitimate companion sync is untouched.
        if (kind === 'pkmsg' &&
            pkIdentityKey !== undefined &&
            byteLengthOf(pkIdentityKey) === byteLengthOf(identity.publicKey) &&
            pkIdentityKey.every((byte, index) => byte === identity.publicKey[index])) {
            throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: pre-key envelope carries our own identity key', {
                peerId
            });
        }
        const { name, address } = (0, exports.parsePeerId)(peerId);
        await this.commitOwedPeerIdentity(address);
        // Snapshot the stored session record before a ratchet-message
        // decrypt (HB-712): the engine tries sessions most-recently
        // used first and steps the ratchet of each candidate BEFORE
        // its MAC check, so when a stale message is finally decrypted
        // by an archived session, the record it saves back carries a
        // mutated — broken — copy of the healthy open session. The
        // snapshot lets the non-winning sessions be restored below.
        const sessionSnapshotCapture = kind === 'msg' ? await this.snapshotSession(address) : undefined;
        const sessionSnapshot = sessionSnapshotCapture?.raw;
        // State-aware pre-checks the wire-only mirror cannot make
        // (HB-609 addenda 22 and 25), run against the stored
        // session record BEFORE the engine touches it. The record
        // is the engine's own serialization: `_sessions` keyed by
        // base key with an `indexInfo.baseKeyType` of 1 for
        // sessions WE initiated, and per-session `_chains` keyed
        // by the sender ratchet key with chainType 2 for receiving
        // chains. Any shape surprise skips the pre-check and the
        // engine classifies the body as before.
        // Set by the pre-check below when a ratchet message is
        // addressed to a known open receiving chain at an in-window
        // counter (HB-609 addendum 35): such a message can only fail
        // inside the engine at its MAC check.
        let msgChainKnown = false;
        // Set by the pre-check when a ratchet message is addressed
        // to a known receiving chain at a counter the chain has
        // ALREADY PASSED (HB-627 addendum 3): its message key was
        // consumed by the first decrypt (or evicted with the
        // skipped-key window), so an engine failure for it is a
        // replay outcome, never a session failure. A delayed
        // out-of-order message whose key is still stored decrypts
        // normally and never reaches the classification.
        let msgChainConsumed = false;
        // Set by the pre-check when the counter the chain has
        // passed still holds its skipped message key in the
        // stored record (HB-627 addendum 7). Such a message was
        // never committed — its key is still here — so an engine
        // MAC failure for it is a corrupt-slot (or corrupted
        // ciphertext) outcome that must draw a receipt, never
        // the replay verdict a consumed key earns.
        let msgSkippedSlotPresent = false;
        // Set by the pre-check when a ratchet message opens a chain
        // that is provably FRESH (HB-609 addendum 40): its ephemeral
        // key matches no stored receiving or sending chain, it is
        // the opening message of the chain (counter 0), and its
        // previousCounter exactly names the stored counter of the
        // OPEN session's current receiving chain — the chain the
        // peer's ratchet just stepped away from. Such a message can
        // only fail inside the engine at its MAC check, exactly like
        // the known-chain case of addendum 35. A fabricated ephemeral
        // key cannot satisfy the previousCounter equality against
        // the live chain at counter 0 of a NEW chain, so the
        // addendum 35 unknown-chain control keeps its classification.
        let msgChainFresh = false;
        let freshPreviousMatches = false;
        // HB-609 addendum 103: the archived mirror of the
        // fresh-chain bookkeeping above. A fresh chain
        // opening against an ARCHIVED entry (its
        // previousCounter naming that entry's last
        // receiving chain) lost the addendum 40/22
        // classification: the J2 block and
        // freshPreviousMatches only ever read open
        // entries, so the archived fresh message's MAC
        // failure — and its impossible previousCounter —
        // landed as decrypt-failed strikes. These flags
        // speak only when no open entry matched.
        let msgArchivedFresh = false;
        let archivedFreshPreviousMatches = false;
        let archivedJ2Violation = false;
        // HB-609 addendum 80: the archived-session mirror of the
        // three bookkeeping flags above. An archived entry never
        // vetoes a message an open entry can decrypt (addenda
        // 39/52), but a message addressed ONLY to an archived
        // entry lost its non-strike classification entirely: the
        // engine buries the archived attempt's 'Chain closed' /
        // 'Key used already' in its aggregate no-match, and the
        // catch answered decrypt-failed (a strike) for a replay
        // or a closed-chain counter. These flags are set only
        // when no open entry matched, and the catch reads them
        // exactly like their open counterparts.
        let msgArchivedConsumed = false;
        let msgArchivedSlotPresent = false;
        let msgArchivedKnown = false;
        // Set by the pre-check when the message's key is provably
        // one the record prune evicted unused (HB-627 addendum 9):
        // its engine failure is the receipt-drawing
        // corrupt-skipped-key outcome, never a replay or a strike.
        let msgPruneEvicted = false;
        // HB-627 addendum 32: set when a whole-chain prune
        // tombstone proves the counter was consumed before
        // the chain was evicted — at or below the chain's
        // final counter, outside the evicted ranges (the
        // slots the chain still held). Its redelivery is
        // the replay outcome the live chain answered
        // before the prune, never a strike.
        let msgWholeChainConsumed = false;
        // fix1345 (HB-1090): archived sessions whose
        // chains this message plausibly names (the
        // pre-check below fills the set); undefined
        // when the pre-check could not classify, in
        // which case every stored session is tried
        // as before.
        let plausibleArchivedBaseKeys;
        let archivedTrialCacheKey;
        // fix1345: whether the archived trial below spent
        // every plausible candidate — the negative cache
        // may only memoise an exhaustive refusal, or a
        // budget-skipped genuine session would stay
        // skipped on every repeat.
        let archivedTrialExhaustive = true;
        const pruneTombstones = await this.sessionPruneTombstonesFor(address);
        const recordCapture = kind === 'msg' ? sessionSnapshotCapture : await this.snapshotSession(address);
        const recordForPreCheck = recordCapture.raw;
        // fix1345: the negative-cache key names the exact
        // inputs the trial verdict depends on — the stanza
        // bytes, the stored record bytes, and the prune
        // tombstones — so any state change re-trials and
        // an identical repeat answers without re-filling
        // message keys per archived session (or re-running
        // the open session's fill: the identical record
        // makes its MAC failure deterministic too).
        // HB-1090 addendum 2: the tombstone fingerprint
        // carries the normalised evicted ranges too — the
        // fresh classification reads range membership, so
        // two tombstone states differing only in ranges
        // must not share a key, or a ranges-only widening
        // keeps answering the stale invalid-ciphertext
        // where a fresh trial answers corrupt-skipped-key.
        const tombstoneFingerprint = [...pruneTombstones.entries()]
            .map(([chainId, tombstone]) => {
            const rangesPart = tombstone.evictedRanges === undefined
                ? ''
                : (0, signal_store_js_1.mergeEvictedRanges)(tombstone.evictedRanges)
                    .map((range) => `${range.from}-${range.through}`)
                    .join(',');
            return `${chainId}:${tombstone.evictedThrough}:${tombstone.wholeChain ? 1 : 0}:${rangesPart}`;
        })
            .sort()
            .join(';');
        if (kind === 'msg' && recordForPreCheck !== undefined && typeof recordForPreCheck === 'string') {
            archivedTrialCacheKey = [
                address,
                (0, node_crypto_1.createHash)('sha256').update(data).digest('hex'),
                (0, node_crypto_1.createHash)('sha256').update(recordForPreCheck).digest('hex'),
                (0, node_crypto_1.createHash)('sha256').update(tombstoneFingerprint).digest('hex')
            ].join(':');
            const cachedVerdict = this.archivedTrialRefusals.get(archivedTrialCacheKey);
            if (cachedVerdict !== undefined) {
                // HB-1090 addendum 6 (fix1818): refresh recency on
                // a hit — FIFO eviction let filler stanzas evict a
                // hot entry and the repeat paid the trial fill again.
                this.archivedTrialRefusals.delete(archivedTrialCacheKey);
                this.archivedTrialRefusals.set(archivedTrialCacheKey, cachedVerdict);
                // HB-1090 addendum 4: a memoised strike
                // (decrypt-failed) answers with its own
                // verdict, not the content verdict's text.
                throw new errors_js_1.SignalError(cachedVerdict, cachedVerdict === 'decrypt-failed'
                    ? 'decryptFromPeer: ratchet message could not be decrypted under any stored session'
                    : 'decryptFromPeer: ratchet message fails its MAC on a fresh receiving chain', { peerId });
            }
        }
        // HB-1090 addendum 1, pkmsg arm: a forged pre-key
        // envelope with a high inner counter rebuilds the
        // incoming session and re-fills up to 2000 message
        // keys on every identical repeat — the msg cache
        // above never named it. The pkmsg key binds the
        // envelope bytes, the stored record, the
        // tombstones, and the pre-key slots the envelope
        // names (their public material identifies the
        // private half the trial derives from), so the
        // Bad-MAC verdict is deterministic under the key
        // and any slot change re-trials.
        if (kind === 'pkmsg' && pkSignedPreKeyId !== undefined) {
            let slotFingerprint;
            try {
                const signedSlot = await this.store.loadSignedPreKey(pkSignedPreKeyId);
                const signedPart = signedSlot === undefined
                    ? 'absent'
                    : (0, node_crypto_1.createHash)('sha256')
                        .update(signedSlot.keyPair.publicKey)
                        .update(signedSlot.signature)
                        .digest('hex');
                let oneTimePart = 'none';
                if (pkPreKeyId !== undefined && pkPreKeyId !== 0) {
                    const oneTimeSlot = await this.store.loadPreKey(pkPreKeyId);
                    oneTimePart =
                        oneTimeSlot === undefined
                            ? 'absent'
                            : (0, node_crypto_1.createHash)('sha256').update(oneTimeSlot.keyPair.publicKey).digest('hex');
                }
                slotFingerprint = `${pkSignedPreKeyId}:${signedPart}:${pkPreKeyId ?? 0}:${oneTimePart}`;
            }
            catch {
                slotFingerprint = undefined;
            }
            if (slotFingerprint !== undefined) {
                archivedTrialCacheKey = [
                    address,
                    (0, node_crypto_1.createHash)('sha256').update(data).digest('hex'),
                    (0, node_crypto_1.createHash)('sha256')
                        .update(typeof recordForPreCheck === 'string' ? recordForPreCheck : '')
                        .digest('hex'),
                    (0, node_crypto_1.createHash)('sha256').update(tombstoneFingerprint).digest('hex'),
                    (0, node_crypto_1.createHash)('sha256').update(slotFingerprint).digest('hex')
                ].join(':');
                const cachedVerdict = this.archivedTrialRefusals.get(archivedTrialCacheKey);
                if (cachedVerdict !== undefined) {
                    // HB-1090 addendum 6 (fix1818): recency on a hit,
                    // like the msg arm above.
                    this.archivedTrialRefusals.delete(archivedTrialCacheKey);
                    this.archivedTrialRefusals.set(archivedTrialCacheKey, cachedVerdict);
                    throw new errors_js_1.SignalError(cachedVerdict, 'decryptFromPeer: pre-key message fails its inner MAC before any session is stored', { peerId });
                }
            }
        }
        // fix1345: memoise an exhaustive archived-trial
        // MAC refusal under the key above — the identical
        // stanza against the identical record then answers
        // from the cache instead of re-filling message
        // keys per session. A budget-skipped trial never
        // memoises: its refusal did not spend every
        // plausible candidate.
        // HB-1090 addendum 1: the memo also covers the
        // open-only trial (no archived session spent) and
        // the pkmsg trial — the key already binds every
        // input the verdict depends on, so an exhaustive
        // refusal is deterministic with or without an
        // archived candidate. Requiring an archived trial
        // left the common single-session record re-filling
        // up to 2000 keys per forged repeat.
        const noteArchivedTrialRefusal = (verdict = 'invalid-ciphertext') => {
            if (!archivedTrialExhaustive || archivedTrialCacheKey === undefined) {
                return;
            }
            this.archivedTrialRefusals.delete(archivedTrialCacheKey);
            this.archivedTrialRefusals.set(archivedTrialCacheKey, verdict);
            while (this.archivedTrialRefusals.size > 512) {
                const oldest = this.archivedTrialRefusals.keys().next();
                if (oldest.done)
                    break;
                this.archivedTrialRefusals.delete(oldest.value);
            }
        };
        // HB-1059 addendum 4: if this decrypt's caller
        // times out while a persist is in flight, the
        // landed advance is rolled back to this
        // pre-decrypt record on the same chain, so the
        // redelivery decrypts fresh instead of answering
        // replayed-message for a discarded plaintext.
        this.chainContext.getStore()?.abandonRollbacks.push(async () => {
            await this.rollbackSession(address, recordCapture);
        });
        // HB-982 addendum 79: the pre-check parse takes the same
        // pre-parse cap as the adapter load — an oversize record
        // was parsed whole here and scanned to its tail on every
        // decrypt, and its verdicts spoke for a record the load
        // guard refuses unread. Past the cap (or past the
        // examined budget below) the pre-check stays silent and
        // the engine load classifies the record.
        if (recordForPreCheck !== undefined &&
            typeof recordForPreCheck === 'string' &&
            recordForPreCheck.length <= MAX_SESSION_RECORD_TEXT_LENGTH &&
            // HB-1015 addendum 42: duplicate-key text stays
            // unclassified here — the engine load refuses
            // it as corrupt-session, and a last-wins parse
            // would let this pre-check speak for a record
            // the load guard rejects.
            !(0, stored_json_js_1.storedJsonHasDuplicateKeys)(recordForPreCheck)) {
            let parsedRecord;
            try {
                parsedRecord = JSON.parse(recordForPreCheck);
            }
            catch {
                parsedRecord = undefined;
            }
            const sessionsRaw = isRecord(parsedRecord) && isRecord(parsedRecord['_sessions']) ? parsedRecord['_sessions'] : undefined;
            // HB-982 addendum 79: count the session entries under
            // the per-record examined budget before any verdict
            // is drawn from the map — a record past the budget
            // is the load guard's corrupt-session, not this
            // pre-check's to classify from a partial scan.
            let sessionEntryCount = 0;
            if (sessionsRaw !== undefined) {
                for (const sessionKey in sessionsRaw) {
                    void sessionKey;
                    sessionEntryCount += 1;
                    if (sessionEntryCount > MAX_SESSION_ENTRIES_PER_RECORD)
                        break;
                }
            }
            // HB-636 addendum 32: an entry whose closed flag is
            // outside the load guard's domain (0, a fraction, a
            // non-number, a missing indexInfo) is a record the
            // load guard refuses as corrupt-session — but the
            // pre-check's `closed > 0` predicate read closed=0
            // as an open participant, and a clone carrying the
            // live chain vetoed genuine messages as
            // invalid-ciphertext before the guard could speak.
            // Any out-of-domain entry silences the whole
            // pre-check; the engine load classifies the record.
            // HB-636 addenda 47/50/51 + HB-974 addendum 66: the
            // silence domain is the load guard's domain in its
            // stored spelling — every unconditional refusal of
            // assertSessionRecordShape silences the whole
            // pre-check, so a record the load guard calls
            // corrupt-session can never draw a throwing
            // verdict here first. Addenda 52–56 fold the
            // remaining facets into the one shared predicate
            // (storedSessionRecordInLoadDomain) the encrypt
            // pre-check and peerSessionInfo also answer to,
            // and addendum 55 aligns its material decoding
            // with deserialisation: a non-canonical spelling
            // of a non-lookup field is a record the guard
            // accepts, so it must not silence this pre-check.
            // An empty session map keeps its own verdict
            // below (addendum 16), so it bypasses the
            // predicate, which refuses it like the guard.
            const sessions = sessionsRaw === undefined || sessionEntryCount > MAX_SESSION_ENTRIES_PER_RECORD
                ? undefined
                : sessionEntryCount === 0 || storedSessionRecordInLoadDomain(sessionsRaw)
                    ? sessionsRaw
                    : undefined;
            if (sessions !== undefined) {
                // HB-636 addendum 16 / HB-609 addendum 33: an
                // empty session map is corrupt-session on the
                // encrypt load path, but a ratchet message
                // against it keeps the load-phase no-session
                // classification (bundled retry, no strike) —
                // decided here, before the engine load refuses
                // the record.
                if (kind === 'msg' && sessionEntryCount === 0) {
                    throw new errors_js_1.SignalError('no-session', 'decryptFromPeer: the stored session record holds no sessions', {
                        peerId
                    });
                }
                if (kind === 'pkmsg' && pkBaseKey !== undefined) {
                    // Addendum 25: the engine's session lookup throws
                    // 'Tried to lookup a session using our basekey'
                    // when the envelope's base key names a session WE
                    // initiated. Our base key is public (we send it in
                    // our own envelopes), so an echo is never a
                    // legitimate peer message.
                    const baseKeyId = Buffer.from(pkBaseKey).toString('base64');
                    const lookedUp = sessions[baseKeyId];
                    if (isRecord(lookedUp) && isRecord(lookedUp['indexInfo']) && lookedUp['indexInfo']['baseKeyType'] === 1) {
                        throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: pre-key envelope carries our own base key', { peerId });
                    }
                }
                if (kind === 'msg' && msgEphemeralKey !== undefined && msgCounter !== undefined) {
                    // Addendum 22: the engine refuses a counter more
                    // than 2000 past the stored receiving chain
                    // BEFORE the MAC check ('Over 2000 messages into
                    // the future!'), and a fresh chain starts at
                    // counter -1 — mirror both bounds here so the
                    // refusal is a validation outcome, not a strike.
                    const ephemeralId = Buffer.from(msgEphemeralKey).toString('base64');
                    let matchedCounter;
                    let matchedClosed = false;
                    let sendingChainSeen = false;
                    let archivedMatchedCounter;
                    let archivedMatchedClosed = false;
                    let archivedSendingSeen = false;
                    let archivedSlotPresent = false;
                    // fix1305: first-reply bookkeeping — whether
                    // any open entry exists and whether it holds
                    // a receiving chain at all.
                    let openEntrySeen = false;
                    let openReceivingChainSeen = false;
                    // fix1345: per-session archived-trial
                    // plausibility, ranked by how strongly
                    // the message names the session and
                    // costed by the message-key fill its
                    // trial would spend — the budget below
                    // bounds the total archived fill per
                    // stanza to one engine window, so a
                    // forged counter cannot multiply its
                    // cost by the archived-session count
                    // even on its first delivery.
                    const archivedCandidates = [];
                    // Batch 3.0.29 regression repair: the
                    // fill-up shape alone (fix1303/fix1304)
                    // is forgeable — a fabricated ephemeral
                    // with an ahead-of-stored
                    // previousCounter matches it, and its
                    // MAC failure then took the content
                    // verdict instead of the strike a
                    // genuinely undecryptable message must
                    // draw (HB-609 addendum 3 control). The
                    // fill-up verdict therefore requires
                    // cryptographic provenance: the
                    // candidate fresh-chain key derived
                    // from this session's root key and the
                    // message ephemeral must trial-decrypt
                    // the ciphertext (valid padding) and
                    // reproduce at least two bytes of the
                    // transmitted MAC. Genuine MAC damage
                    // leaves the ciphertext decryptable and
                    // most of the MAC intact; a fabricated
                    // ephemeral derives an unrelated key,
                    // for which valid padding (~0.4%) and
                    // two matching MAC bytes (~0.04%) are
                    // jointly negligible. The plaintext is
                    // discarded and no state is mutated;
                    // exact-equality freshness (addendum
                    // 111) is unchanged.
                    // HB-1090 addendum 4: the trial spend is
                    // budgeted across sessions (the fix1345
                    // pattern one surface over) and each
                    // session's verdict memoised under the
                    // trial cache key — a forged counter-1999
                    // stanza used to pay ~2000 MAC + 1 DH per
                    // stored session, on every repeat.
                    let freshTrialStepsSpent = 0;
                    let freshTrialsRun = 0;
                    const freshTrialStanzaHash = (0, node_crypto_1.createHash)('sha256').update(data).digest('hex');
                    // HB-1090 addendum 5 (fix1724): verdicts the
                    // naming-strength pre-allocation below
                    // already bought with the trial budget. The
                    // scan further down reads them back instead
                    // of re-charging the budget in scan order.
                    const freshTrialVerdicts = new Map();
                    const freshChainTrialDecrypts = (session, sessionKey) => {
                        if (msgCiphertext === undefined || msgCounter > 1999n || data.length <= 8) {
                            return false;
                        }
                        const allocated = freshTrialVerdicts.get(sessionKey);
                        if (allocated !== undefined) {
                            return allocated;
                        }
                        // The verdict depends on the stanza and
                        // this session's trial material (root
                        // key, ephemeral private key, remote
                        // identity key) — key the memo on
                        // those, not the whole record hash: a
                        // failed decrypt's snapshot restore can
                        // rewrite the record text without
                        // touching the material, and a
                        // record-keyed memo then misses on
                        // every repeat.
                        const ratchetForKey = session['currentRatchet'];
                        const indexForKey = session['indexInfo'];
                        const materialKey = isRecord(ratchetForKey) &&
                            isRecord(ratchetForKey['ephemeralKeyPair']) &&
                            isRecord(indexForKey) &&
                            typeof ratchetForKey['rootKey'] === 'string' &&
                            typeof ratchetForKey['ephemeralKeyPair']['privKey'] === 'string' &&
                            typeof indexForKey['remoteIdentityKey'] === 'string'
                            ? (0, node_crypto_1.createHash)('sha256')
                                .update(ratchetForKey['rootKey'])
                                .update(ratchetForKey['ephemeralKeyPair']['privKey'])
                                .update(indexForKey['remoteIdentityKey'])
                                .digest('hex')
                            : undefined;
                        const verdictKey = materialKey === undefined ? undefined : `${freshTrialStanzaHash}:${materialKey}`;
                        // One DH (100) + the counter walk + the
                        // message-key MAC + the trial MAC.
                        const trialCost = Number(msgCounter) + 102;
                        if (verdictKey !== undefined) {
                            const memoised = this.freshChainTrialVerdicts.get(verdictKey);
                            if (memoised !== undefined) {
                                this.freshChainTrialVerdicts.delete(verdictKey);
                                this.freshChainTrialVerdicts.set(verdictKey, memoised);
                                // Charge the memo hit against
                                // the budget: the allocation
                                // must select the same sessions
                                // on every repeat, or each
                                // repeat spends the budget on
                                // the next sessions in line.
                                freshTrialsRun += 1;
                                freshTrialStepsSpent += trialCost;
                                return memoised;
                            }
                        }
                        if (freshTrialsRun > 0 && freshTrialStepsSpent + trialCost > MAX_FRESH_CHAIN_TRIAL_STEPS) {
                            // A skipped trial proves nothing:
                            // the verdict it feeds stays
                            // unmemoised (archivedTrialExhaustive
                            // gates every memo write).
                            archivedTrialExhaustive = false;
                            return false;
                        }
                        freshTrialsRun += 1;
                        freshTrialStepsSpent += trialCost;
                        const trialVerdict = freshChainTrialDecryptsUnbudgeted(session);
                        if (verdictKey !== undefined) {
                            this.freshChainTrialVerdicts.delete(verdictKey);
                            this.freshChainTrialVerdicts.set(verdictKey, trialVerdict);
                            while (this.freshChainTrialVerdicts.size > 512) {
                                const oldest = this.freshChainTrialVerdicts.keys().next();
                                if (oldest.done)
                                    break;
                                this.freshChainTrialVerdicts.delete(oldest.value);
                            }
                        }
                        return trialVerdict;
                    };
                    const freshChainTrialDecryptsUnbudgeted = (session) => {
                        if (msgCiphertext === undefined || msgCounter > 1999n || data.length <= 8) {
                            return false;
                        }
                        const ciphertext = Buffer.from(msgCiphertext);
                        if (ciphertext.length < 16 || ciphertext.length % 16 !== 0) {
                            return false;
                        }
                        const ratchet = session['currentRatchet'];
                        const indexInfo = session['indexInfo'];
                        if (!isRecord(ratchet) || !isRecord(ratchet['ephemeralKeyPair']) || !isRecord(indexInfo)) {
                            return false;
                        }
                        const rootKeyText = ratchet['rootKey'];
                        const privateKeyText = ratchet['ephemeralKeyPair']['privKey'];
                        const peerIdentityText = indexInfo['remoteIdentityKey'];
                        if (typeof rootKeyText !== 'string' || typeof privateKeyText !== 'string' || typeof peerIdentityText !== 'string') {
                            return false;
                        }
                        const rootKey = Buffer.from(rootKeyText, 'base64');
                        const privateKey = Buffer.from(privateKeyText, 'base64');
                        const peerIdentityKey = Buffer.from(peerIdentityText, 'base64');
                        if (rootKey.length !== 32 ||
                            privateKey.length !== 32 ||
                            peerIdentityKey.length !== 33 ||
                            isAllZeroBytes(rootKey)) {
                            return false;
                        }
                        try {
                            const sharedSecret = engine_api_js_1.engine.curve.calculateAgreement(Buffer.from(msgEphemeralKey), privateKey);
                            if (sharedSecret.length !== 32 || isAllZeroBytes(sharedSecret)) {
                                return false;
                            }
                            const derived = engine_api_js_1.engine.crypto.deriveSecrets(sharedSecret, rootKey, Buffer.from('WhisperRatchet'));
                            const initialChainKey = derived[1];
                            if (!initialChainKey || initialChainKey.length !== 32) {
                                return false;
                            }
                            let chainKey = initialChainKey;
                            for (let counter = 0n; counter < msgCounter; counter += 1n) {
                                chainKey = engine_api_js_1.engine.crypto.calculateMAC(Buffer.from(chainKey), Buffer.from([0x02]));
                            }
                            const messageKey = engine_api_js_1.engine.crypto.calculateMAC(Buffer.from(chainKey), Buffer.from([0x01]));
                            const messageKeys = engine_api_js_1.engine.crypto.deriveSecrets(messageKey, Buffer.alloc(32), Buffer.from('WhisperMessageKeys'));
                            const cipherKey = messageKeys[0];
                            const macKey = messageKeys[1];
                            const ivSource = messageKeys[2];
                            if (!cipherKey || !macKey || !ivSource || cipherKey.length !== 32 || macKey.length !== 32 || ivSource.length < 16) {
                                return false;
                            }
                            engine_api_js_1.engine.crypto.decrypt(cipherKey, ciphertext, Buffer.from(ivSource.subarray(0, 16)));
                            const computedMac = engine_api_js_1.engine.crypto.calculateMAC(macKey, Buffer.concat([peerIdentityKey, Buffer.from(identity.publicKey), Buffer.from(data.subarray(0, data.length - 8))]));
                            const transmittedMac = data.subarray(data.length - 8);
                            let matchingMacBytes = 0;
                            for (let index = 0; index < 8; index += 1) {
                                if (computedMac[index] === transmittedMac[index]) {
                                    matchingMacBytes += 1;
                                }
                            }
                            return matchingMacBytes >= 2;
                        }
                        catch {
                            return false;
                        }
                    };
                    // HB-1090 addendum 5 (fix1724): allocate
                    // the cross-session trial budget by naming
                    // strength, not scan order. First-come
                    // allocation spent the whole budget on the
                    // open session and the youngest archives —
                    // each paying the same counter-1999 cost —
                    // and skipped the oldest archive the
                    // genuine message actually named: its
                    // skipped trial read as failed provenance,
                    // the session never became an archived
                    // candidate, and the genuine message drew
                    // a decrypt-failed strike. A genuine
                    // fresh-chain step continues its own
                    // session's previous chain most exactly
                    // (the smallest previousCounter gap), so
                    // the candidates the scan below would
                    // trial are ranked by that gap — open
                    // before archived, newest close first
                    // inside a tie — and bought in that order.
                    // The budget total is unchanged: forged
                    // stanzas still pay at most
                    // MAX_FRESH_CHAIN_TRIAL_STEPS per stanza;
                    // only the allocation stops starving the
                    // session the message names best.
                    if (msgPreviousCounter !== undefined && msgCiphertext !== undefined && msgCounter <= 1999n && data.length > 8) {
                        const trialCandidates = [];
                        for (const [sessionKey, session] of Object.entries(sessions)) {
                            if (!isRecord(session) || !isRecord(session['_chains']))
                                continue;
                            const namedChain = session['_chains'][ephemeralId];
                            if (isRecord(namedChain) && namedChain['chainType'] === 2)
                                continue;
                            if (!isRecord(session['currentRatchet']) ||
                                typeof session['currentRatchet']['lastRemoteEphemeralKey'] !== 'string') {
                                continue;
                            }
                            let sendingStepPlausible = false;
                            if (isRecord(session['currentRatchet']['ephemeralKeyPair']) &&
                                typeof session['currentRatchet']['ephemeralKeyPair']['pubKey'] === 'string') {
                                const sendingId = Buffer.from(session['currentRatchet']['ephemeralKeyPair']['pubKey'], 'base64').toString('base64');
                                const sendingChain = session['_chains'][sendingId];
                                if (isRecord(sendingChain) && sendingChain['chainType'] === 1 && isRecord(sendingChain['chainKey'])) {
                                    const sendingCounter = sendingChain['chainKey']['counter'];
                                    sendingStepPlausible =
                                        typeof sendingCounter === 'number' && Number.isInteger(sendingCounter) && sendingCounter >= 0;
                                }
                            }
                            if (!sendingStepPlausible)
                                continue;
                            const previousId = Buffer.from(session['currentRatchet']['lastRemoteEphemeralKey'], 'base64').toString('base64');
                            const previousChain = session['_chains'][previousId];
                            if (!isRecord(previousChain) || previousChain['chainType'] !== 2 || !isRecord(previousChain['chainKey'])) {
                                continue;
                            }
                            const previousStored = previousChain['chainKey']['counter'];
                            if (typeof previousStored !== 'number' || !Number.isInteger(previousStored))
                                continue;
                            if (previousChain['chainKey']['key'] === undefined)
                                continue;
                            const gap = msgPreviousCounter - BigInt(previousStored);
                            if (gap <= 0n || gap > 2000n)
                                continue;
                            const closedRaw = isRecord(session['indexInfo']) ? session['indexInfo']['closed'] : undefined;
                            trialCandidates.push({
                                sessionKey,
                                session,
                                gap: Number(gap),
                                closed: isRecord(session['indexInfo']) && isClosedFlag(session['indexInfo']['closed']),
                                closedAt: typeof closedRaw === 'number' && Number.isFinite(closedRaw) ? closedRaw : 0
                            });
                        }
                        trialCandidates.sort((a, b) => a.gap - b.gap || (a.closed === b.closed ? b.closedAt - a.closedAt : a.closed ? 1 : -1));
                        for (const candidate of trialCandidates) {
                            freshTrialVerdicts.set(candidate.sessionKey, freshChainTrialDecrypts(candidate.session, candidate.sessionKey));
                        }
                    }
                    // HB-1090 addendum 4: trial order — open
                    // entries first, then archived by most
                    // recent close, so the cross-session
                    // trial budget reaches the lineage a
                    // genuine fresh-chain step names before
                    // it is spent on older archives.
                    const orderedSessionEntries = Object.entries(sessions).sort((a, b) => {
                        const closedAtOf = (entry) => {
                            const value = entry[1];
                            if (!isRecord(value) || !isRecord(value['indexInfo'])) {
                                return -1;
                            }
                            const closed = value['indexInfo']['closed'];
                            return typeof closed === 'number' && Number.isFinite(closed) && closed > 0 ? closed : -1;
                        };
                        const aClosed = closedAtOf(a);
                        const bClosed = closedAtOf(b);
                        if (aClosed === -1 && bClosed !== -1)
                            return -1;
                        if (bClosed === -1 && aClosed !== -1)
                            return 1;
                        return bClosed - aClosed;
                    });
                    for (const [sessionKey, session] of orderedSessionEntries) {
                        if (!isRecord(session) || !isRecord(session['_chains']))
                            continue;
                        // An archived (closed) session never decrypts
                        // this message in a way that matters — the
                        // engine steps ratchets per tried session, and
                        // the archived entry's frozen chains must not
                        // veto a genuine message the OPEN session can
                        // decrypt (HB-609 addendum 39). Its indexInfo
                        // carries a closing timestamp; an open session
                        // carries -1.
                        const sessionClosed = isRecord(session['indexInfo']) && isClosedFlag(session['indexInfo']['closed']);
                        // Batch 3.0.29 regression repair: a
                        // fill-up fresh-chain claim is only
                        // plausible when this session's current
                        // sending chain has actually sent. The
                        // peer steps its ratchet only after
                        // receiving a message on our current
                        // sending ephemeral; with that chain's
                        // counter still at -1 the peer cannot
                        // have stepped, so a fabricated
                        // ephemeral with an ahead-of-stored
                        // previousCounter is unprovable
                        // provenance — its MAC failure stays a
                        // decrypt-failed strike (HB-609
                        // addendum 3 control), not the fill-up
                        // content verdict fix1303/fix1304
                        // widened to. Exact-equality freshness
                        // (addendum 111) is unchanged.
                        let sendingStepPlausible = false;
                        if (isRecord(session['currentRatchet']) &&
                            isRecord(session['currentRatchet']['ephemeralKeyPair']) &&
                            typeof session['currentRatchet']['ephemeralKeyPair']['pubKey'] === 'string') {
                            const sendingId = Buffer.from(session['currentRatchet']['ephemeralKeyPair']['pubKey'], 'base64').toString('base64');
                            const sendingChain = session['_chains'][sendingId];
                            if (isRecord(sendingChain) && sendingChain['chainType'] === 1 && isRecord(sendingChain['chainKey'])) {
                                const sendingCounter = sendingChain['chainKey']['counter'];
                                sendingStepPlausible =
                                    typeof sendingCounter === 'number' && Number.isInteger(sendingCounter) && sendingCounter >= 0;
                            }
                        }
                        let archivedSessionFresh = false;
                        let archivedFreshExact = false;
                        let archivedPrevGap = 0;
                        let archivedSessionHasReceivingChain = false;
                        if (sessionClosed) {
                            for (const anyChain of Object.values(session['_chains'])) {
                                if (isRecord(anyChain) && anyChain['chainType'] === 2) {
                                    archivedSessionHasReceivingChain = true;
                                }
                            }
                        }
                        if (!sessionClosed) {
                            openEntrySeen = true;
                            for (const anyChain of Object.values(session['_chains'])) {
                                if (isRecord(anyChain) && anyChain['chainType'] === 2) {
                                    openReceivingChainSeen = true;
                                }
                            }
                        }
                        const chain = session['_chains'][ephemeralId];
                        // HB-609 addendum 80: record the archived
                        // entry's chain match separately. It speaks
                        // only when no open entry matched (below), so
                        // the addendum 39/52 no-veto rule is intact;
                        // what it restores is the classification of a
                        // message only the archived entry names.
                        if (sessionClosed && isRecord(chain) && isRecord(chain['chainKey'])) {
                            const archivedCounter = chain['chainKey']['counter'];
                            if (chain['chainType'] === 1) {
                                archivedSendingSeen = true;
                            }
                            if (chain['chainType'] === 2 && typeof archivedCounter === 'number' && Number.isInteger(archivedCounter)) {
                                archivedMatchedCounter = archivedCounter;
                                archivedMatchedClosed = chain['chainKey']['key'] === undefined;
                                if (msgCounter <= BigInt(archivedCounter)) {
                                    const slots = chain['messageKeys'];
                                    if (isRecord(slots)) {
                                        const slot = slots[String(msgCounter)];
                                        if (typeof slot === 'string' && slot.length > 0) {
                                            archivedSlotPresent = true;
                                        }
                                    }
                                }
                            }
                        }
                        // HB-609 addendum 52: an archived entry's
                        // chain match must not overwrite the open
                        // session's — the last-match-wins scan let
                        // a closed clone (same receiving chain, key
                        // material deleted) veto a genuine message
                        // with 'Chain closed', order-dependently.
                        // Closed entries take no part in the match,
                        // exactly as the J2 facet already required.
                        if (!sessionClosed && isRecord(chain) && isRecord(chain['chainKey'])) {
                            const counter = chain['chainKey']['counter'];
                            if (chain['chainType'] === 1) {
                                sendingChainSeen = true;
                            }
                            if (chain['chainType'] === 2 && typeof counter === 'number' && Number.isInteger(counter)) {
                                matchedCounter = counter;
                                // A receiving chain whose key material
                                // is gone was closed by a ratchet step
                                // (HB-609 addendum 30): the engine
                                // refuses any counter past its counter
                                // with 'Chain closed' before the MAC
                                // check, deterministically.
                                matchedClosed = chain['chainKey']['key'] === undefined;
                                // Addendum 35 bookkeeping: a message
                                // addressed to a KNOWN open receiving
                                // chain at a counter inside the engine
                                // window can only fail inside the
                                // engine at the MAC check — the catch
                                // below uses this to classify that
                                // failure as a validation outcome.
                                if (!matchedClosed &&
                                    msgCounter > BigInt(counter) &&
                                    msgCounter - BigInt(counter) <= 2000n) {
                                    msgChainKnown = true;
                                }
                                if (msgCounter <= BigInt(counter)) {
                                    msgChainConsumed = true;
                                    // HB-627 addendum 7: the counter alone
                                    // cannot tell a consumed key from a
                                    // buffered one — the slot map can. A
                                    // present slot means this message was
                                    // never decrypted; only its MAC can
                                    // fail now.
                                    const slots = chain['messageKeys'];
                                    if (isRecord(slots)) {
                                        const slot = slots[String(msgCounter)];
                                        if (typeof slot === 'string' && slot.length > 0) {
                                            msgSkippedSlotPresent = true;
                                        }
                                    }
                                }
                            }
                        }
                        // Addendum 22 facet J2: when the ephemeral key
                        // opens a NEW chain, the engine first fills the
                        // PREVIOUS receiving chain up to the message's
                        // previousCounter (maybeStepRatchet) — the same
                        // 2000 bound and the same 'Chain closed'
                        // refusal apply to THAT chain, whose key is
                        // the session's lastRemoteEphemeralKey.
                        if (msgPreviousCounter !== undefined &&
                            !sessionClosed &&
                            !(isRecord(chain) && chain['chainType'] === 2) &&
                            isRecord(session['currentRatchet']) &&
                            typeof session['currentRatchet']['lastRemoteEphemeralKey'] === 'string') {
                            // HB-636 addendum 55: the stored spelling may be
                            // non-canonical (deserialisation decodes it
                            // leniently); the chain map is keyed canonically,
                            // so the lookup name is the canonical encoding
                            // of the decoded key, never the raw spelling.
                            const previousId = Buffer.from(session['currentRatchet']['lastRemoteEphemeralKey'], 'base64').toString('base64');
                            const previousChain = session['_chains'][previousId];
                            if (isRecord(previousChain) && previousChain['chainType'] === 2 && isRecord(previousChain['chainKey'])) {
                                const previousCounterStored = previousChain['chainKey']['counter'];
                                if (typeof previousCounterStored === 'number' && Number.isInteger(previousCounterStored)) {
                                    if (BigInt(previousCounterStored) === msgPreviousCounter) {
                                        freshPreviousMatches = true;
                                    }
                                    // fix1303: the fill-up window is fresh
                                    // evidence too — a previousCounter ahead
                                    // of the stored counter by at most the
                                    // engine's 2000 fill bound, on a previous
                                    // chain that still holds key material,
                                    // is the shape a genuine chain opening
                                    // takes when earlier messages are still
                                    // in transit; the engine fills those
                                    // keys in memory and can then only fail
                                    // at the new chain's MAC. The window
                                    // counts only when the peer's step is
                                    // plausible (sendingStepPlausible
                                    // above) and the fresh chain's
                                    // provenance is proven by trial
                                    // decryption (freshChainTrialDecrypts
                                    // above): a step the peer cannot have
                                    // taken, or an ephemeral that derives
                                    // no key this ciphertext decrypts
                                    // under, proves nothing.
                                    if (previousChain['chainKey']['key'] !== undefined &&
                                        msgPreviousCounter > BigInt(previousCounterStored) &&
                                        msgPreviousCounter - BigInt(previousCounterStored) <= 2000n &&
                                        sendingStepPlausible &&
                                        freshChainTrialDecrypts(session, sessionKey)) {
                                        freshPreviousMatches = true;
                                    }
                                    if (previousChain['chainKey']['key'] === undefined &&
                                        msgPreviousCounter > BigInt(previousCounterStored)) {
                                        throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: previous counter runs past a closed receiving chain', { peerId });
                                    }
                                    if (msgPreviousCounter - BigInt(previousCounterStored) > 2000n) {
                                        throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: previous counter is more than 2000 messages ahead of the previous chain', { peerId });
                                    }
                                }
                            }
                        }
                        // HB-609 addendum 103: the J2 facet for an
                        // archived entry, recorded not thrown —
                        // it speaks below only when no open entry
                        // matched, so an archived entry never
                        // vetoes the open session's message.
                        if (msgPreviousCounter !== undefined &&
                            sessionClosed &&
                            !(isRecord(chain) && chain['chainType'] === 2) &&
                            isRecord(session['currentRatchet']) &&
                            typeof session['currentRatchet']['lastRemoteEphemeralKey'] === 'string') {
                            const archivedPreviousId = Buffer.from(session['currentRatchet']['lastRemoteEphemeralKey'], 'base64').toString('base64');
                            const archivedPreviousChain = session['_chains'][archivedPreviousId];
                            if (isRecord(archivedPreviousChain) && archivedPreviousChain['chainType'] === 2 && isRecord(archivedPreviousChain['chainKey'])) {
                                const archivedPreviousStored = archivedPreviousChain['chainKey']['counter'];
                                if (typeof archivedPreviousStored === 'number' && Number.isInteger(archivedPreviousStored)) {
                                    if (BigInt(archivedPreviousStored) === msgPreviousCounter) {
                                        archivedFreshPreviousMatches = true;
                                        archivedSessionFresh = true;
                                        archivedFreshExact = true;
                                    }
                                    if (msgPreviousCounter > BigInt(archivedPreviousStored)) {
                                        const gap = msgPreviousCounter - BigInt(archivedPreviousStored);
                                        archivedPrevGap = gap > 2000n ? 2000 : Number(gap);
                                    }
                                    // fix1304: the archived mirror of the
                                    // fill-up window (fix1303) — the same
                                    // in-window ahead-of-stored shape on
                                    // the archived entry's open previous
                                    // chain is fresh evidence there too,
                                    // under the same step-plausibility
                                    // and trial-decryption provenance
                                    // proof as the open arm.
                                    if (archivedPreviousChain['chainKey']['key'] !== undefined &&
                                        msgPreviousCounter > BigInt(archivedPreviousStored) &&
                                        msgPreviousCounter - BigInt(archivedPreviousStored) <= 2000n &&
                                        sendingStepPlausible &&
                                        freshChainTrialDecrypts(session, sessionKey)) {
                                        archivedFreshPreviousMatches = true;
                                        archivedSessionFresh = true;
                                    }
                                    if ((archivedPreviousChain['chainKey']['key'] === undefined &&
                                        msgPreviousCounter > BigInt(archivedPreviousStored)) ||
                                        msgPreviousCounter - BigInt(archivedPreviousStored) > 2000n) {
                                        archivedJ2Violation = true;
                                    }
                                }
                            }
                        }
                        // fix1345: an archived session is a plausible
                        // trial only when this message names its
                        // chains — the ephemeral opens one of its
                        // receiving chains, its previousCounter
                        // continues its previous chain (the genuine
                        // lost-first-message step), or it never
                        // received and the message opens its first
                        // chain. Every other archived trial only
                        // fills message keys toward a MAC failure.
                        if (sessionClosed) {
                            const namesReceivingChain = isRecord(chain) && chain['chainType'] === 2;
                            const opensFirstChain = !archivedSessionHasReceivingChain && (msgPreviousCounter === undefined || msgPreviousCounter === 0n);
                            if (namesReceivingChain || archivedSessionFresh || opensFirstChain) {
                                // fix1345: rank the trial by naming
                                // strength — a named receiving chain
                                // first, then an exactly-continuing
                                // previous chain (the genuine
                                // lost-first-message step), then a
                                // fill-window continuation, then a
                                // first chain. Cost is the fill the
                                // engine would spend before the MAC
                                // check.
                                const counterNow = msgCounter > 2000n ? 2000 : Number(msgCounter);
                                let rank = 3;
                                let cost = counterNow + 1;
                                if (namesReceivingChain) {
                                    rank = 0;
                                    const storedCounter = isRecord(chain['chainKey']) && typeof chain['chainKey']['counter'] === 'number' ? chain['chainKey']['counter'] : 0;
                                    const gap = msgCounter - BigInt(storedCounter);
                                    cost = gap <= 0n || gap > 2000n ? 0 : Number(gap);
                                }
                                else if (archivedFreshExact) {
                                    rank = 1;
                                }
                                else if (archivedSessionFresh) {
                                    rank = 2;
                                    cost = archivedPrevGap + counterNow + 1;
                                }
                                const closedRaw = isRecord(session['indexInfo']) ? session['indexInfo']['closed'] : undefined;
                                archivedCandidates.push({
                                    sessionKey,
                                    rank,
                                    cost: Math.min(cost, 2000),
                                    closedAt: typeof closedRaw === 'number' && Number.isFinite(closedRaw) ? closedRaw : 0
                                });
                            }
                        }
                    }
                    // fix1345: publish the trial bound for
                    // the decrypt below — strongest naming
                    // first, most recently closed first
                    // inside a rank, until the archived
                    // fill budget (one engine window) is
                    // spent. The first candidate always
                    // trials: a genuine message names
                    // exactly one archived session, and
                    // its trial is the one the budget
                    // exists to protect.
                    archivedCandidates.sort((a, b) => a.rank - b.rank || b.closedAt - a.closedAt || a.cost - b.cost);
                    const plausibleArchived = new Set();
                    let archivedFillSpent = 0;
                    for (const candidate of archivedCandidates) {
                        if (plausibleArchived.size > 0 && archivedFillSpent + candidate.cost > 2000) {
                            archivedTrialExhaustive = false;
                            continue;
                        }
                        plausibleArchived.add(candidate.sessionKey);
                        archivedFillSpent += candidate.cost;
                    }
                    plausibleArchivedBaseKeys = plausibleArchived;
                    if (matchedCounter === undefined && sendingChainSeen) {
                        // Addendum 32: the ephemeral key names one of
                        // OUR OWN sending chains — the engine refuses
                        // it ('Tried to decrypt on a sending chain')
                        // before any MAC check, the msg-side mirror
                        // of addendum 25's own-base-key echo.
                        throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet message names our own sending chain', { peerId });
                    }
                    if (matchedClosed && matchedCounter !== undefined && msgCounter > BigInt(matchedCounter)) {
                        throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet counter runs past a closed receiving chain', { peerId });
                    }
                    // HB-609 addendum 80: the archived verdicts, drawn
                    // only when no open entry matched — an open match
                    // means the message is the open session's to
                    // decrypt or refuse, and the archived entry stays
                    // silent exactly as addenda 39/52 require.
                    if (matchedCounter === undefined && !sendingChainSeen) {
                        // HB-609 addendum 103: the archived J2
                        // veto — the previousCounter runs past
                        // the archived entry's closed previous
                        // chain (or 2000 ahead of it), the
                        // addendum 22 refusal one entry over.
                        // It stays silent when the OPEN entry's
                        // previous chain exactly continues
                        // (freshPreviousMatches): the message
                        // is then the open session's fresh
                        // chain, and addendum 39 forbids the
                        // archived entry vetoing it.
                        if (archivedJ2Violation && !freshPreviousMatches) {
                            throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: previous counter runs past a closed receiving chain', { peerId });
                        }
                        if (archivedMatchedClosed &&
                            archivedMatchedCounter !== undefined &&
                            msgCounter > BigInt(archivedMatchedCounter)) {
                            throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet counter runs past a closed receiving chain', { peerId });
                        }
                        if (archivedMatchedCounter === undefined && archivedSendingSeen) {
                            throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet message names our own sending chain', { peerId });
                        }
                        if (archivedMatchedCounter !== undefined) {
                            msgArchivedSlotPresent = archivedSlotPresent;
                            if (msgCounter <= BigInt(archivedMatchedCounter)) {
                                msgArchivedConsumed = !archivedSlotPresent;
                            }
                            else if (!archivedMatchedClosed &&
                                msgCounter - BigInt(archivedMatchedCounter) <= 2000n) {
                                msgArchivedKnown = true;
                            }
                        }
                    }
                    // HB-627 addendum 9: mirror the prune's
                    // evictions into the classification. A
                    // consumed-range counter with no slot at or
                    // below the chain's eviction watermark was
                    // pruned unused; an ephemeral naming no live
                    // chain but a whole-chain tombstone was
                    // pruned entire. A present slot (checked
                    // above) always wins — the key is still here.
                    if (!msgSkippedSlotPresent) {
                        const tombstone = pruneTombstones.get(ephemeralId);
                        if (tombstone !== undefined && tombstoneCoversCounter(tombstone, msgCounter)) {
                            if ((msgChainConsumed || msgArchivedConsumed) && !tombstone.wholeChain) {
                                msgPruneEvicted = true;
                            }
                            else if (matchedCounter === undefined && !sendingChainSeen && tombstone.wholeChain) {
                                msgPruneEvicted = true;
                            }
                        }
                        // HB-627 addendum 32: the whole-chain
                        // tombstone records the chain's final
                        // counter (evictedThrough) beside the
                        // slots it held (evictedRanges). A
                        // counter at or below that final counter
                        // with no held slot was consumed before
                        // the prune — the live chain answered
                        // its redelivery replayed-message, and
                        // the prune must not flip it into a
                        // strike. Counters in the ranges keep
                        // the prune-evicted verdict above;
                        // counters past the final counter keep
                        // the addendum 24 veto below.
                        if (tombstone !== undefined &&
                            tombstone.wholeChain &&
                            matchedCounter === undefined &&
                            archivedMatchedCounter === undefined &&
                            !sendingChainSeen &&
                            !archivedSendingSeen &&
                            msgCounter <= BigInt(tombstone.evictedThrough) &&
                            !tombstoneCoversCounter(tombstone, msgCounter)) {
                            msgWholeChainConsumed = true;
                        }
                        // HB-627 addendum 24: a counter past a
                        // whole-chain tombstone's final counter
                        // names a message the pruned chain could
                        // never have carried — before the prune
                        // the closed-chain veto above answered
                        // it invalid-ciphertext, but with the
                        // chain gone the engine's aggregate
                        // no-match landed as a decrypt-failed
                        // strike, so pruning flipped the same
                        // impossible message from a validation
                        // outcome into a strike. Reproduce the
                        // veto from the tombstone. Counters the
                        // tombstone covers (including the one
                        // derivable counter past a material-
                        // holding chain's end, recorded in its
                        // ranges) keep the prune-evicted verdict
                        // above; only counters beyond every
                        // recorded range take the veto.
                        if (tombstone !== undefined &&
                            tombstone.wholeChain &&
                            matchedCounter === undefined &&
                            archivedMatchedCounter === undefined &&
                            !sendingChainSeen &&
                            !archivedSendingSeen &&
                            msgCounter > BigInt(tombstone.evictedThrough)) {
                            throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet counter runs past a closed receiving chain', { peerId });
                        }
                    }
                    // HB-609 addendum 111: the fresh-chain
                    // window is the whole skip window, not
                    // counter 0 alone — a genuine reordered
                    // chain opening at counter 1..1999 with
                    // an exactly-matching previousCounter
                    // can only fail at its MAC (the
                    // previous-chain fill is a no-op at
                    // exact equality), so its MAC failure
                    // is the addendum-40 content verdict,
                    // not a strike. Counters past the
                    // window take the >2000 refusal below.
                    if (matchedCounter === undefined && !sendingChainSeen && msgCounter <= 1999n && freshPreviousMatches) {
                        msgChainFresh = true;
                    }
                    // fix1305: the first reply to a session this
                    // side initiated — no receiving chain is
                    // stored yet, so no previousCounter can
                    // continue one. A counter-0 message with
                    // previousCounter 0 against that state is
                    // the only shape the engine accepts there
                    // (a desynced peer re-initiates with a
                    // pre-key envelope, not a ratchet message),
                    // so its MAC failure is the fresh-chain
                    // content verdict, not a strike.
                    if (matchedCounter === undefined &&
                        !sendingChainSeen &&
                        archivedMatchedCounter === undefined &&
                        !archivedSendingSeen &&
                        openEntrySeen &&
                        !openReceivingChainSeen &&
                        msgCounter === 0n &&
                        msgPreviousCounter === 0n) {
                        msgChainFresh = true;
                    }
                    // HB-609 addendum 103: the archived
                    // fresh-chain verdict — the ephemeral
                    // opens a new chain against the archived
                    // entry and its previousCounter exactly
                    // continues that entry's last chain.
                    if (matchedCounter === undefined &&
                        !sendingChainSeen &&
                        archivedMatchedCounter === undefined &&
                        !archivedSendingSeen &&
                        msgCounter <= 1999n &&
                        archivedFreshPreviousMatches) {
                        msgArchivedFresh = true;
                    }
                    const chainCounter = matchedCounter ?? archivedMatchedCounter ?? -1;
                    // HB-1025 addendum 5 (fix1733): a
                    // tombstone-covered counter takes
                    // its prune verdict below, not this
                    // refusal — with the chain evicted
                    // the counter reads 2001 ahead of
                    // the absent chain (-1) at exactly
                    // the derivable window's edge, and
                    // the refusal pre-empted the
                    // corrupt-skipped-key the tombstone
                    // had already earned. Counters past
                    // the tombstone took the addendum 24
                    // veto above.
                    if (msgCounter - BigInt(chainCounter) > 2000n && !msgPruneEvicted && !msgWholeChainConsumed) {
                        throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet counter is more than 2000 messages ahead of the stored chain', { peerId });
                    }
                }
                if (kind === 'pkmsg' && pkInnerEphemeralKey !== undefined && pkInnerCounter !== undefined) {
                    // HB-627 addendum 7, pre-key arm: when a
                    // session already exists for this peer (both
                    // sides initiated), a redelivered first
                    // message decrypts its inner ratchet message
                    // against the stored chains — including a
                    // buffered skipped slot for its counter.
                    // Record that slot's presence so the catch
                    // classifies its MAC failure as the
                    // receipt-drawing corrupt-slot outcome, not
                    // the pre-key content failure below.
                    const innerEphemeralId = Buffer.from(pkInnerEphemeralKey).toString('base64');
                    let innerChainSeen = false;
                    // HB-609 addendum 104: the archived mirror
                    // of the inner slot bookkeeping. The arm
                    // skipped closed entries outright, so a
                    // slot (or a prune tombstone) belonging
                    // to an archived entry never classified:
                    // its MAC failure ack-dropped as generic
                    // pkmsg content failure, and its pruned
                    // slot answered replayed-message. The
                    // archived flags speak only when no open
                    // entry holds the inner chain.
                    let innerArchivedChainSeen = false;
                    let innerArchivedSlotPresent = false;
                    // HB-609 addendum 109: the inner counter
                    // takes the ratchet arm's pre-engine
                    // verdicts. A fabricated inner counter
                    // past a closed receiving chain reached
                    // the engine, whose buried 'Chain closed'
                    // surfaced as decrypt-failed — three such
                    // envelopes reset a healthy session. Track
                    // the inner chain's counter/closed state
                    // (and the previous-chain J2 facet) for
                    // the open entry, with the archived mirror
                    // speaking only when no open entry matched.
                    let innerMatchedCounter;
                    let innerMatchedClosed = false;
                    let innerSendingSeen = false;
                    let innerArchivedMatchedCounter;
                    let innerArchivedMatchedClosed = false;
                    let innerArchivedSendingSeen = false;
                    let innerFreshPreviousMatches = false;
                    let innerArchivedJ2Violation = false;
                    for (const session of Object.values(sessions)) {
                        if (!isRecord(session) || !isRecord(session['_chains']))
                            continue;
                        const sessionClosed = isRecord(session['indexInfo']) && isClosedFlag(session['indexInfo']['closed']);
                        const chain = session['_chains'][innerEphemeralId];
                        if (isRecord(chain) && isRecord(chain['chainKey'])) {
                            const counter = chain['chainKey']['counter'];
                            if (chain['chainType'] === 1) {
                                if (sessionClosed) {
                                    innerArchivedSendingSeen = true;
                                }
                                else {
                                    innerSendingSeen = true;
                                }
                            }
                            if (chain['chainType'] === 2 && typeof counter === 'number' && Number.isInteger(counter)) {
                                const slotPresent = pkInnerCounter <= BigInt(counter) &&
                                    isRecord(chain['messageKeys']) &&
                                    typeof chain['messageKeys'][String(pkInnerCounter)] === 'string' &&
                                    chain['messageKeys'][String(pkInnerCounter)].length > 0;
                                if (sessionClosed) {
                                    innerArchivedChainSeen = true;
                                    innerArchivedMatchedCounter = counter;
                                    innerArchivedMatchedClosed = chain['chainKey']['key'] === undefined;
                                    if (slotPresent) {
                                        innerArchivedSlotPresent = true;
                                    }
                                }
                                else {
                                    innerChainSeen = true;
                                    innerMatchedCounter = counter;
                                    innerMatchedClosed = chain['chainKey']['key'] === undefined;
                                    if (slotPresent) {
                                        msgSkippedSlotPresent = true;
                                    }
                                }
                            }
                        }
                        // The J2 facet for the inner message:
                        // when its ephemeral opens a new chain,
                        // the engine fills the previous chain
                        // up to the inner previousCounter first.
                        if (pkInnerPreviousCounter !== undefined &&
                            !(isRecord(chain) && chain['chainType'] === 2) &&
                            isRecord(session['currentRatchet']) &&
                            typeof session['currentRatchet']['lastRemoteEphemeralKey'] === 'string') {
                            // HB-636 addendum 55: the stored spelling may be
                            // non-canonical (deserialisation decodes it
                            // leniently); the chain map is keyed canonically,
                            // so the lookup name is the canonical encoding
                            // of the decoded key, never the raw spelling.
                            const previousId = Buffer.from(session['currentRatchet']['lastRemoteEphemeralKey'], 'base64').toString('base64');
                            const previousChain = session['_chains'][previousId];
                            if (isRecord(previousChain) && previousChain['chainType'] === 2 && isRecord(previousChain['chainKey'])) {
                                const previousCounterStored = previousChain['chainKey']['counter'];
                                if (typeof previousCounterStored === 'number' && Number.isInteger(previousCounterStored)) {
                                    if (sessionClosed) {
                                        if ((previousChain['chainKey']['key'] === undefined &&
                                            pkInnerPreviousCounter > BigInt(previousCounterStored)) ||
                                            pkInnerPreviousCounter - BigInt(previousCounterStored) > 2000n) {
                                            innerArchivedJ2Violation = true;
                                        }
                                    }
                                    else {
                                        if (BigInt(previousCounterStored) === pkInnerPreviousCounter) {
                                            innerFreshPreviousMatches = true;
                                        }
                                        if (previousChain['chainKey']['key'] === undefined &&
                                            pkInnerPreviousCounter > BigInt(previousCounterStored)) {
                                            throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: previous counter runs past a closed receiving chain', { peerId });
                                        }
                                        if (pkInnerPreviousCounter - BigInt(previousCounterStored) > 2000n) {
                                            throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: previous counter is more than 2000 messages ahead of the previous chain', { peerId });
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if (innerMatchedCounter === undefined && innerSendingSeen) {
                        throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet message names our own sending chain', { peerId });
                    }
                    if (innerMatchedClosed && innerMatchedCounter !== undefined && pkInnerCounter > BigInt(innerMatchedCounter)) {
                        throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet counter runs past a closed receiving chain', { peerId });
                    }
                    if (innerMatchedCounter === undefined && !innerSendingSeen) {
                        if (innerArchivedJ2Violation && !innerFreshPreviousMatches) {
                            throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: previous counter runs past a closed receiving chain', { peerId });
                        }
                        if (innerArchivedMatchedClosed &&
                            innerArchivedMatchedCounter !== undefined &&
                            pkInnerCounter > BigInt(innerArchivedMatchedCounter)) {
                            throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet counter runs past a closed receiving chain', { peerId });
                        }
                        if (innerArchivedMatchedCounter === undefined && innerArchivedSendingSeen) {
                            throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet message names our own sending chain', { peerId });
                        }
                    }
                    if (!innerChainSeen && innerArchivedSlotPresent) {
                        msgArchivedSlotPresent = true;
                    }
                    // HB-627 addendum 9, pre-key arm: the same
                    // prune mirror for the inner ratchet message.
                    // HB-609 addendum 104: a tombstone whose
                    // chain survives only in an archived entry
                    // classifies like the open arm's.
                    if (!msgSkippedSlotPresent && !msgArchivedSlotPresent) {
                        const tombstone = pruneTombstones.get(innerEphemeralId);
                        if (tombstone !== undefined && tombstoneCoversCounter(tombstone, pkInnerCounter)) {
                            if (((innerChainSeen || innerArchivedChainSeen) && !tombstone.wholeChain) ||
                                (!innerChainSeen && !innerArchivedChainSeen && tombstone.wholeChain)) {
                                msgPruneEvicted = true;
                            }
                        }
                        // HB-627 addendum 32, pre-key arm: the
                        // consumed-counter mirror — an inner
                        // counter the pruned chain had already
                        // passed, holding no slot at eviction,
                        // is the replay outcome.
                        if (tombstone !== undefined &&
                            tombstone.wholeChain &&
                            innerMatchedCounter === undefined &&
                            innerArchivedMatchedCounter === undefined &&
                            !innerSendingSeen &&
                            !innerArchivedSendingSeen &&
                            pkInnerCounter <= BigInt(tombstone.evictedThrough) &&
                            !tombstoneCoversCounter(tombstone, pkInnerCounter)) {
                            msgWholeChainConsumed = true;
                        }
                        // HB-627 addendum 24, pre-key arm: the
                        // whole-chain tombstone past-counter
                        // veto, mirrored from the ratchet arm.
                        if (tombstone !== undefined &&
                            tombstone.wholeChain &&
                            innerMatchedCounter === undefined &&
                            innerArchivedMatchedCounter === undefined &&
                            !innerSendingSeen &&
                            !innerArchivedSendingSeen &&
                            pkInnerCounter > BigInt(tombstone.evictedThrough)) {
                            throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet counter runs past a closed receiving chain', { peerId });
                        }
                    }
                }
            }
        }
        let plaintext;
        let winnerKey;
        // One-time pre-key removals that fail after a successful pkmsg
        // decrypt (HB-660 addendum 2) are captured here, not thrown:
        // the engine calls removePreKey as the last step of its atomic
        // pkmsg decrypt, after the session is stored and the message
        // key consumed — throwing there discards a won plaintext and
        // strands the message permanently. The list is drained after
        // the decrypt below: each removal is retried once, and a
        // still-failing one surfaces as signal/store-failed.
        const failedPreKeyRemovals = [];
        // Session-record writes that fail INSIDE the engine's atomic
        // pkmsg decrypt (HB-660 addendum 3) are captured the same
        // way: the session is never stored and the pre-key is intact,
        // so throwing there only misreports a store flake as a
        // decrypt failure. The list is drained after the decrypt
        // below: each write is retried once, and a still-failing
        // one surfaces as signal/store-failed. A removal the view
        // DEFERRED while the store was failing is only drained once
        // the session is durably stored — deleting the key before
        // that would strand the message permanently.
        const failedStoreSessions = [];
        const deferredPreKeyRemovals = [];
        try {
            // The capture sinks are registered for the pkmsg decrypt
            // only: it is the one engine path that stores a session
            // and removes a one-time pre-key inside a single atomic
            // call. Encrypt and ratchet-message decrypts keep the
            // plain cipher, so their behaviour is byte-identical.
            const cipher = this.cipherFor(peerId, kind === 'pkmsg'
                ? {
                    onRemovePreKeyFailed: (id, error) => {
                        failedPreKeyRemovals.push({ id, error });
                    },
                    onStoreSessionFailed: (id, payload, error) => {
                        failedStoreSessions.push({ id, payload, error });
                    },
                    onPreKeyRemovalDeferred: (id) => {
                        deferredPreKeyRemovals.push(id);
                    }
                }
                : undefined);
            if (kind === 'pkmsg') {
                // The envelope identity (field 3) and base key
                // (field 2) tell a genuine pin-move apart from
                // a corrupt record: they ride into the
                // suspension so the load guard still refuses
                // the entry this decrypt will actually use
                // when that entry disagrees with the pin the
                // envelope itself speaks for.
                // HB-636 addendum 58 (fix1575): the envelope
                // material comes from the mirror's own
                // capture above (pkIdentityKey/pkBaseKey,
                // key-validated in both the strict and the
                // trimmed branches), not from a second walk
                // here. The re-walk failed on exactly the
                // trimmed-fallback bodies the mirror had
                // already accepted, answered no envelope
                // material, and the suspension fell back to
                // the legacy identity-only bind — a corrupt
                // stored record then loaded without the
                // HB-800 addendum 3 guard and its redelivery
                // answered replayed-message where the
                // verdict owed corrupt-session.
                const envelopeIdentity = pkIdentityKey !== undefined && isBytes(pkIdentityKey) && byteLengthOf(pkIdentityKey) === 33 ? new Uint8Array(pkIdentityKey) : undefined;
                const envelopeBaseKey = pkBaseKey !== undefined && isBytes(pkBaseKey) && byteLengthOf(pkBaseKey) === 33 ? new Uint8Array(pkBaseKey) : undefined;
                if (envelopeIdentity === undefined || envelopeBaseKey === undefined) {
                    throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: pre-key envelope identity material was not captured by the mirror', { peerId });
                }
                const decrypted = await this.storage.withPinBindSuspended(address, () => cipher.decryptPreKeyWhisperMessage(Buffer.from(data)), {
                    identity: envelopeIdentity,
                    baseKey: envelopeBaseKey
                });
                plaintext = new Uint8Array(decrypted);
            }
            else {
                // Drive the engine's decryptWithSessions directly
                // instead of decryptWhisperMessage (HB-720): it
                // returns the WINNING session with the plaintext, so
                // the winner is known by identity — its baseKey —
                // rather than by the 1 ms `used` stamp, which ties
                // under a frozen clock. The steps below mirror
                // decryptWhisperMessage exactly (trust check, closed
                // warning, store) so behaviour is unchanged; the
                // per-peer serializeOp already provides the
                // serialisation the engine's per-instance queueJob
                // would add, and every cipher here is a fresh
                // instance anyway.
                const record = await cipher.getRecord();
                if (!record) {
                    // No session record at all (HB-609 addendum
                    // 27): a load-phase outcome, decided before any
                    // cryptography — the message layer answers it
                    // with a bundled retry receipt and never counts
                    // it as a decrypt failure.
                    throw new errors_js_1.SignalError('no-session', 'decryptFromPeer: no session record is stored for this peer', {
                        peerId
                    });
                }
                const storedSessions = record.getSessions();
                if (storedSessions.length === 0) {
                    // A record that exists but holds no sessions
                    // (HB-609 addendum 33): the engine's own
                    // 'No sessions available' is the same
                    // load-phase outcome as a missing record.
                    throw new errors_js_1.SignalError('no-session', 'decryptFromPeer: the stored session record holds no sessions', {
                        peerId
                    });
                }
                // fix1345 (HB-1090): bound the archived
                // trials — a closed session is tried only
                // when the pre-check found this message
                // plausibly naming its chains, and an
                // identical stanza already refused after
                // archived trials does not spend them
                // again (the negative cache). Open
                // sessions are always tried; when the
                // pre-check could not classify, every
                // stored session is tried as before.
                let trialSessions = storedSessions;
                if (plausibleArchivedBaseKeys !== undefined) {
                    const archivedCacheHit = archivedTrialCacheKey !== undefined && this.archivedTrialRefusals.has(archivedTrialCacheKey);
                    trialSessions = storedSessions.filter((session) => !record.isClosed(session) ||
                        (!archivedCacheHit && plausibleArchivedBaseKeys.has(session.indexInfo.baseKey.toString('base64'))));
                }
                if (trialSessions.length === 0) {
                    // No session may be tried: answer with
                    // the engine's own aggregate verdict so
                    // the catch below classifies exactly as
                    // a spent trial would have.
                    throw new Error('No matching sessions found for message');
                }
                const result = await cipher.decryptWithSessions(Buffer.from(data), trialSessions);
                const trusted = await cipher.storage.isTrustedIdentity(name, result.session.indexInfo.remoteIdentityKey);
                if (!trusted) {
                    // A trust refusal against the CLOSED winning
                    // session (HB-609 addendum 31): the message is a
                    // delayed one from before the peer's reinstall,
                    // decrypted under the archived session after the
                    // TOFU pin already moved to the new key. The
                    // refusal says nothing about the health of the
                    // current (open) session, so it is a validation
                    // outcome. A refusal against an OPEN session
                    // keeps the decrypt-failed classification
                    // (HB-660 addendum 5 prescription).
                    if (record.isClosed(result.session)) {
                        throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: message decrypted under a closed session whose identity key is no longer pinned', { peerId });
                    }
                    // HB-570 addendum 2: the open-session trust
                    // refusal carries the same identity-changed
                    // verdict as the bundle path, not a raw Error
                    // the catch below folds into decrypt-failed.
                    throw new errors_js_1.SignalError('identity-changed', 'decryptFromPeer: message decrypted under an open session whose identity key is no longer pinned; resetPeer is the recovery', { peerId });
                }
                if (record.isClosed(result.session)) {
                    console.warn('Decrypted message with closed session.');
                }
                winnerKey = result.session.indexInfo.baseKey.toString('base64');
                plaintext = new Uint8Array(result.plaintext);
                // fix1345: a won decrypt retires any
                // negative-cache entry for this stanza.
                if (archivedTrialCacheKey !== undefined) {
                    this.archivedTrialRefusals.delete(archivedTrialCacheKey);
                }
                // The record write is NOT part of the decrypt
                // (HB-660 addendum 1): the plaintext above is
                // already won, so a store write that fails here is
                // a store failure, not a decrypt failure — folding
                // it into the catch below misreported it as
                // 'signal/decrypt-failed', discarded the plaintext
                // and (via the caller's failure counter) escalated
                // against a healthy session. It is retried once
                // and then surfaced separately; the plaintext is
                // returned either way.
                try {
                    await cipher.storeRecord(record);
                }
                catch (storeErr) {
                    await this.retryStoreWrite(() => cipher.storeRecord(record), storeErr, { peerId });
                }
            }
        }
        catch (err) {
            this.storage.discardPendingPeerIdentity(address);
            if (isSignalError(err))
                throw err;
            // fix1345: the MAC-refusal branches below
            // memoise an exhaustive archived trial
            // (noteArchivedTrialRefusal) — only the
            // invalid-ciphertext verdicts whose cost
            // the fill bound exists to cap.
            // Engine rejections that are really pre-decrypt
            // validation outcomes (HB-609 addenda 22 and 25): a
            // ratchet counter more than the engine's 2000-message
            // window ahead of the stored chain is decided by the
            // counter value alone, before the MAC is checked; and
            // a pre-key envelope carrying OUR OWN base key makes
            // the engine's session lookup throw before any
            // cryptography — our base key is public (we send it in
            // our own envelopes), so echoing it back is never a
            // legitimate peer message. Neither says the stored
            // session is broken, so neither may land as a
            // 'decrypt-failed' escalation strike.
            const engineMessage = describe(err);
            if (engineMessage.includes('Over 2000 messages into the future') ||
                engineMessage.includes('Tried to lookup a session using our basekey')) {
                throw new errors_js_1.SignalError('invalid-ciphertext', `decryptFromPeer: ciphertext rejected before decryption: ${engineMessage}`, { peerId });
            }
            if (msgPruneEvicted &&
                (engineMessage.includes('Key used already or never filled') ||
                    engineMessage.includes('No matching sessions found for message') ||
                    engineMessage.includes('Bad MAC'))) {
                // A key the record prune evicted unused (HB-627
                // addendum 9): the pre-check proved this message
                // was never delivered and its key is gone by
                // eviction, not consumption — the
                // receipt-drawing corrupt-skipped-key outcome,
                // never the replay verdict below or a strike.
                throw new errors_js_1.SignalError('corrupt-skipped-key', 'decryptFromPeer: the message key was pruned from the stored session before this message was ever delivered', { peerId });
            }
            if (msgWholeChainConsumed &&
                (engineMessage.includes('Key used already or never filled') ||
                    engineMessage.includes('No matching sessions found for message') ||
                    engineMessage.includes('Bad MAC'))) {
                // HB-627 addendum 32: the whole-chain
                // tombstone proved this counter was
                // consumed before its chain was pruned
                // entire — the replay outcome the live
                // chain answered, never the strike the
                // engine's aggregate no-match would land.
                throw new errors_js_1.SignalError('replayed-message', 'decryptFromPeer: the message key was already consumed by an earlier decrypt of this message', { peerId });
            }
            if (engineMessage.includes('Key used already or never filled')) {
                // A consumed message key (HB-627 addendum 3): the
                // engine's own comment names this case — the message
                // was already decrypted once and is being processed
                // twice (a redelivery whose dedup and store traces
                // were both evicted). That is a replay outcome, not
                // evidence the stored session is broken, so it must
                // not land as a 'decrypt-failed' escalation strike
                // that resets the healthy session.
                throw new errors_js_1.SignalError('replayed-message', 'decryptFromPeer: the message key was already consumed by an earlier decrypt of this message', { peerId });
            }
            if (engineMessage.includes('Invalid PreKey ID')) {
                // A pre-key envelope naming a one-time pre-key we
                // no longer hold (HB-609 addendum 29 facet b): the
                // engine's session build fails in its LOAD phase,
                // before any session state is touched — the same
                // load-phase family as the missing signed pre-key
                // the adapter already reports structurally. The
                // message layer answers it with a bundled retry
                // receipt and never counts it as a decrypt failure.
                throw new errors_js_1.SignalError('missing-pre-key', 'decryptFromPeer: pre-key envelope names a one-time pre-key that is not stored', { peerId });
            }
            if (msgSkippedSlotPresent &&
                (engineMessage.includes('No matching sessions found for message') || engineMessage.includes('Bad MAC'))) {
                // A MAC failure against a skipped key that is
                // still stored (HB-627 addendum 7): the pre-check
                // proved the slot for this counter exists, so the
                // message was never committed and this is not a
                // replay. Either the stored key or the ciphertext
                // is corrupt; both heal when the peer re-sends
                // under a fresh counter, which only a receipt
                // provokes — the replay class (ack, no receipt)
                // swallowed the message without any signal.
                throw new errors_js_1.SignalError('corrupt-skipped-key', 'decryptFromPeer: ratchet message fails its MAC against a stored skipped message key', { peerId });
            }
            if (msgChainConsumed && engineMessage.includes('No matching sessions found for message')) {
                // A redelivery whose key is already consumed
                // (HB-627 addendum 3, ratchet arm): the engine's
                // per-session attempts bury the MessageCounterError
                // ('Key used already or never filled') and surface
                // only the aggregate no-match, but the pre-check
                // above proved the message is addressed to a known
                // receiving chain at a counter that chain has
                // already passed — the replay signature, disjoint
                // from the addendum 35 in-window MAC case below.
                throw new errors_js_1.SignalError('replayed-message', 'decryptFromPeer: the message key was already consumed by an earlier decrypt of this message', { peerId });
            }
            if (msgArchivedSlotPresent &&
                (engineMessage.includes('No matching sessions found for message') || engineMessage.includes('Bad MAC'))) {
                // HB-609 addendum 80, slot facet: the archived
                // entry still holds this counter's skipped key, so
                // the message was never committed under it — the
                // addendum 7 corrupt-slot outcome, one session
                // entry over. The engine's aggregate buries which
                // entry failed; the pre-check proved no open entry
                // names this chain.
                throw new errors_js_1.SignalError('corrupt-skipped-key', 'decryptFromPeer: ratchet message fails its MAC against a stored skipped message key', { peerId });
            }
            if (msgArchivedConsumed &&
                (engineMessage.includes('No matching sessions found for message') ||
                    engineMessage.includes('Key used already or never filled'))) {
                // HB-609 addendum 80, replay facet: a redelivery of
                // a pre-rekey message whose key the archived entry
                // already consumed. The engine buries its 'Key
                // used already' under the aggregate no-match; the
                // pre-check proved the archived chain has passed
                // this counter with no slot left — the replay
                // signature, never a strike against the open
                // session that replaced it.
                throw new errors_js_1.SignalError('replayed-message', 'decryptFromPeer: the message key was already consumed by an earlier decrypt of this message', { peerId });
            }
            if (msgArchivedKnown && engineMessage.includes('No matching sessions found for message')) {
                // HB-609 addendum 80, known-chain facet: the
                // archived entry holds this receiving chain with
                // key material and the counter is its in-window
                // next one, so the aggregate no-match can only be
                // the MAC failing on that chain — the addendum 35
                // content failure against the archived entry.
                noteArchivedTrialRefusal();
                throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet message fails its MAC on a known receiving chain', { peerId });
            }
            if (msgChainKnown && engineMessage.includes('No matching sessions found for message')) {
                // A MAC failure on a KNOWN open receiving chain
                // (HB-609 addendum 35): the pre-check above proved
                // the ephemeral key names a stored receiving chain
                // and the counter is the in-window next one, so
                // the engine's blanket no-match can only be its
                // MAC check failing on that chain — a content
                // failure (transit corruption, a buggy sender),
                // not evidence the stored session is broken.
                noteArchivedTrialRefusal();
                throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet message fails its MAC on a known receiving chain', { peerId });
            }
            if (msgArchivedFresh &&
                (engineMessage.includes('No matching sessions found for message') || engineMessage.includes('Bad MAC'))) {
                // HB-609 addendum 103: the fresh-chain MAC
                // failure against an archived entry — the
                // addendum 40 content verdict one entry
                // over, never a strike against the open
                // session that replaced it.
                noteArchivedTrialRefusal();
                throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet message fails its MAC on a fresh receiving chain', { peerId });
            }
            if (msgChainFresh &&
                (engineMessage.includes('No matching sessions found for message') || engineMessage.includes('Bad MAC'))) {
                // A MAC failure on a provably FRESH receiving chain
                // (HB-609 addendum 40): the pre-check proved the
                // ephemeral key opens a new chain whose
                // previousCounter exactly continues the stored
                // chain, so the engine's failure can only be its
                // MAC check on that new chain — the addendum 35
                // content failure, one ratchet step earlier.
                noteArchivedTrialRefusal();
                throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet message fails its MAC on a fresh receiving chain', { peerId });
            }
            if (kind === 'pkmsg' && engineMessage.includes('Bad MAC')) {
                // A MAC failure inside a pre-key envelope (HB-609
                // addendum 41): the engine builds the incoming
                // session in memory and fails the inner message's
                // MAC BEFORE storing the record or removing the
                // one-time pre-key, so no stored state was touched
                // at all — the same content failure as addendum 35,
                // never evidence the stored session is broken.
                // HB-1090 addendum 1: memoise the refusal under
                // the pkmsg key — the session build and inner
                // fill it just paid are the repeat cost.
                noteArchivedTrialRefusal();
                throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: pre-key message fails its inner MAC before any session is stored', { peerId });
            }
            if (isUntrustedIdentityRefusal(err)) {
                // HB-570 addendum 2: the engine's pre-key path
                // refuses an envelope whose identity key is not
                // the pinned one with the same trust error the
                // bundle path maps — surface it as
                // identity-changed, not a generic decrypt
                // failure against the stored session.
                throw new errors_js_1.SignalError('identity-changed', 'decryptFromPeer: pre-key envelope identity key does not match the pinned identity key; resetPeer is the recovery', { peerId });
            }
            // HB-1090 addendum 4: memoise the strike verdict
            // too — the fresh-chain trials above used to be
            // re-paid in full on every identical repeat
            // because only the invalid-ciphertext branches
            // wrote the memo. The MAC-failure class is
            // deterministic under the cache key (stanza +
            // record + tombstones), and the exhaustive gate
            // inside noteArchivedTrialRefusal keeps a
            // budget-skipped trial unmemoised.
            if (engineMessage.includes('No matching sessions found for message') || engineMessage.includes('Bad MAC')) {
                // The strike memo writes even when the
                // fresh-trial budget skipped a session:
                // it memoises an observed engine MAC
                // failure under a key binding the stanza
                // and record bytes, and the budget
                // allocation (sorted order, fixed cap)
                // reproduces identically under that key.
                // A genuine message never reaches this
                // verdict, so no genuine session is
                // memoised away.
                if (archivedTrialCacheKey !== undefined) {
                    this.archivedTrialRefusals.delete(archivedTrialCacheKey);
                    this.archivedTrialRefusals.set(archivedTrialCacheKey, 'decrypt-failed');
                    while (this.archivedTrialRefusals.size > 512) {
                        const oldest = this.archivedTrialRefusals.keys().next();
                        if (oldest.done)
                            break;
                        this.archivedTrialRefusals.delete(oldest.value);
                    }
                }
            }
            throw new errors_js_1.SignalError('decrypt-failed', `failed to decrypt message from peer: ${engineMessage}`, { peerId });
        }
        if (sessionSnapshot !== undefined) {
            await this.restoreNonWinningSessions(address, sessionSnapshot, winnerKey);
        }
        // A session-record write that failed INSIDE the engine's
        // atomic pkmsg decrypt (HB-660 addendum 3): the plaintext is
        // already won and the pre-key is intact, so the write is
        // retried once here and a still-failing one surfaces as
        // signal/store-failed via retryStoreWrite — never as a
        // decrypt failure, never counting toward escalation. A
        // deferred one-time pre-key removal only runs once the
        // session is durably stored; when the store never recovers
        // the key stays, and a byte-identical redelivery rebuilds
        // the session from it.
        let storeRecovered = true;
        for (const { id, payload, error } of failedStoreSessions) {
            const recovered = await this.retryStoreWrite(() => this.store.saveSession(id, payload), error, { peerId });
            if (!recovered)
                storeRecovered = false;
        }
        if (storeRecovered) {
            for (const id of deferredPreKeyRemovals) {
                // HB-1059 addendum 4: the deferred removal's
                // rollback re-saves the captured key if the
                // removal lands after abandonment.
                const priorPreKey = await this.capturePreKeyForRollback(id);
                await this.retryStoreWrite(() => this.store.removePreKey(id), new Error('one-time pre-key removal deferred: the session store failed during the pkmsg decrypt'), { peerId, preKeyId: id }, priorPreKey);
            }
        }
        // A one-time pre-key removal that failed after a successful
        // pkmsg decrypt (HB-660 addendum 2): the plaintext is already
        // won, so the removal is retried once here and a still-failing
        // one surfaces as signal/store-failed via retryStoreWrite —
        // never as a decrypt failure. A pre-key that still cannot be
        // removed lingers in the store: it is consumed on the next
        // re-key for this peer, and the session underneath it is
        // already stored and healthy.
        for (const { id, error } of failedPreKeyRemovals) {
            const priorPreKey = await this.capturePreKeyForRollback(id);
            await this.retryStoreWrite(() => this.store.removePreKey(id), error, { peerId, preKeyId: id }, priorPreKey);
        }
        // A first-contact pkmsg stages the sender's pin during the
        // engine's incoming-session build; it becomes durable only
        // now that the decrypt succeeded (HB-550 facet). A commit
        // failure must NOT discard the plaintext (HB-660): by this
        // point the engine has already saved the advanced session
        // and consumed the one-time pre-key, so reporting the decrypt
        // as failed loses the message permanently — a byte-identical
        // redelivery can never decrypt again. Retry the commit once;
        // if it still fails, return the plaintext anyway and leave
        // the pin staged, so the next successful operation for this
        // peer commits it then.
        try {
            await this.storage.commitPendingPeerIdentity(address);
        }
        catch {
            try {
                await this.storage.commitPendingPeerIdentity(address);
            }
            catch (commitError) {
                // HB-660 addendum 12: the pin is now OWED — this
                // decrypt succeeded and its session is durable,
                // so a later operation's failure must not
                // discard the staged pin (that silently
                // un-pinned the peer and let a reinstall in
                // without the HB-570 reset). The next peer
                // operation retries the commit at its head.
                this.storage.markPendingPeerIdentityOwed(address);
                // Pin stays staged in the adapter; the plaintext won.
                // HB-660 add. 7: this was the ONE post-decrypt store
                // write whose failure left no trace — every sibling
                // failure surfaces on the host seam (add. 1 /
                // HB-712 add. 2). Surface it the same way, exactly
                // once, without taking the plaintext back: a pin
                // that never commits is lost across a restart, and
                // the host cannot tell "committed" from "lost"
                // unless the seam says so.
                this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `peer identity pin commit failed after a successful decrypt: ${describe(commitError)}`, { peerId }));
            }
        }
        return plaintext;
    }
    /**
     * HB-660 addendum 8: capture the raw stored session record
     * before an operation that advances the ratchet (encrypt,
     * bundle init), so a failure AFTER the engine persisted
     * its advance can be rolled back.
     *
     * HB-660 addendum 11: the capture used to swallow a load
     * failure whole (captured: false, no retry, no host-seam
     * note) on the theory that the engine's own load would
     * surface the same failure first. A fail-once store
     * refutes it: the capture read eats the transient
     * failure, the engine read succeeds, the session
     * persists, the pin commit fails — and the rollback
     * no-ops on captured: false, leaving the advance durable
     * with no trace. The capture now retries once (the
     * snapshotSession discipline), notes a still-failing
     * read on the host seam, and fails closed with
     * store-failed before the engine can persist anything.
     */
    async captureSessionRollback(address) {
        try {
            return { captured: true, raw: await this.store.loadSession(address) };
        }
        catch (firstError) {
            try {
                return { captured: true, raw: await this.store.loadSession(address) };
            }
            catch {
                this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `session rollback capture load failed after one retry: ${describe(firstError)}`, { peerId: address }));
                throw new errors_js_1.SignalError('store-failed', `failed to capture the stored session for rollback: ${describe(firstError)}`, {
                    peerId: address
                });
            }
        }
    }
    /**
     * HB-660 addendum 8: undo a ratchet advance a failed
     * operation persisted. The encrypt path advances and
     * stores the sending chain inside the engine call, and
     * only then commits the staged peer pin — when that
     * commit failed, the operation reported encrypt-failed
     * while the counter burn stayed durable, so every retry
     * burned one more counter and past 2000 burns the peer
     * refused every later message as too far in the future,
     * locking the session until the peer re-initiated.
     * Restoring the pre-operation record makes a failed
     * operation leave the ratchet exactly where it found
     * it. The restore compares first: an operation that
     * failed before storing (a corrupt record, a trust
     * refusal) leaves the record byte-identical and pays no
     * write. A record the failed operation created where
     * none existed is removed when the store offers
     * removeSession; without it the record stays (the
     * encrypt-side rollback still prevents any counter
     * burn) and the gap is surfaced on the host seam. One
     * retry, then the failure is noted, never thrown — the
     * operation's own verdict is what the caller gets.
     */
    async rollbackSession(address, snapshot) {
        if (!snapshot.captured)
            return;
        let current;
        try {
            current = await this.store.loadSession(address);
        }
        catch (err) {
            this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `session rollback could not read the stored record: ${describe(err)}`, {
                peerId: address
            }));
            return;
        }
        if (current === snapshot.raw)
            return;
        const write = async () => {
            if (snapshot.raw !== undefined) {
                await this.store.saveSession(address, snapshot.raw);
                return;
            }
            let removeSession;
            try {
                removeSession = this.store === null || this.store === undefined ? undefined : this.store.removeSession;
            }
            catch {
                removeSession = undefined;
            }
            if (typeof removeSession !== 'function') {
                throw new errors_js_1.SignalError('store-failed', 'session rollback cannot remove the record a failed operation created: the store offers no removeSession', { peerId: address });
            }
            await removeSession.call(this.store, address);
        };
        try {
            await write();
        }
        catch (firstError) {
            try {
                await write();
            }
            catch {
                this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `session rollback failed after a failed operation: ${describe(firstError)}`, {
                    peerId: address
                }));
            }
        }
    }
    /**
     * HB-660 addendum 12: retry an owed pin commit at the head
     * of a peer operation, before anything is consumed. The
     * pin belongs to an earlier operation that already
     * succeeded; leaving it staged while this operation runs
     * would let this operation's failure discard it (the
     * discard now refuses owed pins, but the durable record
     * is the real fix). A still-failing commit answers
     * store-failed here — nothing has been consumed yet, so
     * the redelivery that follows a store recovery is whole.
     */
    async commitOwedPeerIdentity(address) {
        if (!this.storage.hasOwedPeerIdentity(address))
            return;
        try {
            await this.storage.commitPendingPeerIdentity(address);
        }
        catch (firstError) {
            try {
                await this.storage.commitPendingPeerIdentity(address);
            }
            catch {
                this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `owed peer identity pin commit failed after one retry: ${describe(firstError)}`, { peerId: address }));
                throw new errors_js_1.SignalError('store-failed', `failed to commit the owed peer identity pin: ${describe(firstError)}`, {
                    peerId: address
                });
            }
        }
    }
    /**
     * Read of the raw stored session record before a decrypt;
     * undefined only when the record is genuinely absent. A
     * failed read is retried once, surfaced on the host seam,
     * and then fails CLOSED with store-failed (HB-712 addendum
     * 5): this capture runs BEFORE the engine touches the
     * session, so answering undefined on a double failure let
     * an archived-session decrypt step the open session's
     * ratchet collaterally and persist the damage with no
     * snapshot to restore from — the next live message died
     * invalid-ciphertext permanently. Failing here costs one
     * redelivery; proceeding costs the session. (The
     * captureSessionRollback discipline, addendum 11.)
     */
    async snapshotSession(address) {
        try {
            return { captured: true, raw: await this.store.loadSession(address) };
        }
        catch (firstError) {
            try {
                return { captured: true, raw: await this.store.loadSession(address) };
            }
            catch {
                this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `session snapshot load failed after one retry: ${describe(firstError)}`, {
                    peerId: address
                }));
                // HB-712 addendum 5: fail closed — the
                // decrypt refuses here, before the engine
                // can step any ratchet without a snapshot
                // to restore from. (HB-1059 addendum 4
                // keeps the captured flag on the answer so
                // the abandonment rollback's snapshot
                // discipline stays explicit at its sites.)
                throw new errors_js_1.SignalError('store-failed', `failed to capture the stored session snapshot: ${describe(firstError)}`, {
                    peerId: address
                });
            }
        }
    }
    /** Surface a restore failure on the host seam without ever throwing (HB-712 addendum 2, JSON.parse facet). */
    noteRestoreFailure(error, address) {
        this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `session restore failed: ${describe(error)}`, { peerId: address }));
    }
    /**
     * Undo the collateral ratchet damage a multi-session decrypt
     * leaves behind (HB-712): every stored session except the one
     * that actually decrypted the message is restored to its
     * snapshot entry. The winner is identified by identity (HB-720):
     * decryptFromPeerLocked passes the winning session's baseKey,
     * as returned by the engine itself, and that key is never
     * guessed — the winner's legitimate chain advance is kept and
     * it is never rolled back (a rollback would resurrect its
     * consumed message keys). When no winner key is supplied the
     * fallback is strict: exactly one session may carry a strictly
     * advanced `used` stamp, otherwise nothing is restored, because
     * `used` is Date.now() at 1 ms resolution and a tie makes the
     * winner unknowable from stamps alone. Sessions the engine
     * dropped are not resurrected. Best-effort by design: a restore
     * failure must never lose a plaintext that was already won.
     */
    async restoreNonWinningSessions(address, snapshotRaw, winnerKey) {
        // HB-1059 addendum 3: an abandoned decrypt persisted
        // no record, so there is no collateral damage to
        // restore — and the restore's own save must not
        // become the write that lands the advance.
        if (this.operationAbandoned())
            return;
        try {
            const currentRaw = await this.store.loadSession(address);
            if (!currentRaw || currentRaw === snapshotRaw)
                return;
            // HB-982 addendum 79: both records take the pre-parse
            // cap before either is parsed — an oversize snapshot
            // or current record was parsed whole (and its entries
            // walked unbounded) on this best-effort path. Past the
            // cap the restore is skipped like any other failure,
            // surfaced on the host seam.
            if (typeof snapshotRaw !== 'string' ||
                typeof currentRaw !== 'string' ||
                snapshotRaw.length > MAX_SESSION_RECORD_TEXT_LENGTH ||
                currentRaw.length > MAX_SESSION_RECORD_TEXT_LENGTH) {
                this.noteRestoreFailure(new errors_js_1.SignalError('store-failed', 'session record exceeds the size cap; restore skipped'), address);
                return;
            }
            // A corrupt snapshot or current record skips the restore
            // like any other failure, but not silently (HB-712
            // addendum 2, folded JSON.parse facet): the host is told
            // the live session may still carry the collateral damage.
            // HB-1015 addendum 42: duplicate-key text on either
            // side is the same corruption — the restore must not
            // act on a last-wins reading of it.
            if ((0, stored_json_js_1.storedJsonHasDuplicateKeys)(snapshotRaw) || (0, stored_json_js_1.storedJsonHasDuplicateKeys)(currentRaw)) {
                this.noteRestoreFailure(new errors_js_1.SignalError('store-failed', 'session record carries duplicate JSON keys; restore skipped'), address);
                return;
            }
            let snapshot;
            let current;
            try {
                snapshot = JSON.parse(snapshotRaw);
                current = JSON.parse(currentRaw);
            }
            catch (parseError) {
                this.noteRestoreFailure(parseError, address);
                return;
            }
            // HB-712 addendum 6 (fix1721): a parsed record
            // that is not a record, or holds no session map,
            // skips the restore like the cap/duplicate/parse
            // facets above — surfaced, not silent. These two
            // returns were the only skips in this function
            // with no seam: the collateral ratchet damage
            // stayed in the live session, its next genuine
            // message died invalid-ciphertext, and the host
            // was never told the session may still carry
            // the damage (the addendum-2 rationale).
            if (!isRecord(snapshot) || !isRecord(current)) {
                this.noteRestoreFailure(new errors_js_1.SignalError('store-failed', 'session record shape invalid; restore skipped'), address);
                return;
            }
            const snapshotSessions = snapshot['_sessions'];
            const currentSessions = current['_sessions'];
            if (!isRecord(snapshotSessions) || !isRecord(currentSessions)) {
                this.noteRestoreFailure(new errors_js_1.SignalError('store-failed', 'session record shape invalid; restore skipped'), address);
                return;
            }
            // HB-982 addendum 79: the entry walks below (winner
            // scan, restore loop) take the per-record examined
            // budget — a record past it is not one this restore
            // may partially repair, so it is skipped and
            // surfaced like the cap above.
            const countEntries = (sessions) => {
                let count = 0;
                for (const entryKey in sessions) {
                    void entryKey;
                    count += 1;
                    if (count > MAX_SESSION_ENTRIES_PER_RECORD)
                        break;
                }
                return count;
            };
            if (countEntries(snapshotSessions) > MAX_SESSION_ENTRIES_PER_RECORD ||
                countEntries(currentSessions) > MAX_SESSION_ENTRIES_PER_RECORD) {
                this.noteRestoreFailure(new errors_js_1.SignalError('store-failed', 'session record holds too many entries; restore skipped'), address);
                return;
            }
            const usedOf = (sessions, key) => {
                const entry = sessions[key];
                if (!isRecord(entry))
                    return 0;
                const info = entry['indexInfo'];
                if (!isRecord(info))
                    return 0;
                const used = info['used'];
                return typeof used === 'number' && Number.isFinite(used) ? used : 0;
            };
            // Winner by identity when the engine reported it
            // (HB-720): the baseKey is the record's own key for the
            // session, so this holds under a frozen clock too.
            // Without it, fall back to the strict stamp rule: exactly
            // one session may carry a strictly advanced `used` stamp
            // — the engine stamps only the session that decrypted
            // the message. Zero advanced sessions (a `used` tie,
            // frozen clock, clock skew) or more than one means the
            // winner is unknown: restore nothing rather than guess.
            let winner = winnerKey;
            if (winner === undefined) {
                const advancedKeys = Object.keys(currentSessions).filter((key) => usedOf(currentSessions, key) > usedOf(snapshotSessions, key));
                if (advancedKeys.length !== 1)
                    return;
                winner = advancedKeys[0];
            }
            // HB-712 addendum 3: only an UNKNOWN winner stops the
            // restore. When the winner is known but its entry is no
            // longer in the stored record — a record over the
            // engine's session cap is pruned at save time, and the
            // oldest session, the one a delayed message arrives on,
            // is the first to go — the non-winning sessions still
            // carry the collateral ratchet step this restore exists
            // to repair, and skipping them wedged the LIVE session
            // permanently. The loop below already skips the winner's
            // own key and any entry the current record no longer
            // holds, so a pruned winner simply has nothing to skip.
            if (winner === undefined)
                return;
            let changed = false;
            for (const [key, snapshotEntry] of Object.entries(snapshotSessions)) {
                if (key === winner)
                    continue;
                const currentEntry = currentSessions[key];
                if (currentEntry === undefined)
                    continue;
                if (JSON.stringify(currentEntry) !== JSON.stringify(snapshotEntry)) {
                    currentSessions[key] = snapshotEntry;
                    changed = true;
                }
            }
            if (changed) {
                // The restore save gets the same discipline as every
                // other post-decrypt write (HB-712 addendum 1): one
                // retry via retryStoreWrite, and a still-failing save
                // surfaces on the host seam as signal/store-failed
                // instead of leaving the mutated live session in
                // place with no trace.
                // The restored snapshot entries predate this
                // decrypt's store, so they can carry receiving
                // chains the prune already removed from the
                // current record (HB-1025) — prune the merged
                // record again before it is written back.
                const restoredPrune = pruneSerializedReceivingChains(current);
                // HB-627 addendum 9: the restore's own re-prune
                // evictions take the same tombstone mirror as
                // every other prune (merging is idempotent).
                this.noteSessionPruneEvictions(address, restoredPrune.evictions);
                const payload = JSON.stringify(restoredPrune.serialized);
                try {
                    await this.store.saveSession(address, payload);
                }
                catch (saveError) {
                    await this.retryStoreWrite(() => this.store.saveSession(address, payload), saveError, { peerId: address });
                }
            }
        }
        catch (restoreError) {
            // Best-effort restore; see the doc comment above. The
            // failure is surfaced on the host seam (HB-712 add. 2),
            // never thrown — the plaintext was already won.
            this.noteRestoreFailure(restoreError, address);
        }
    }
    ownSenderKeyId(groupId) {
        return `own:${groupId}`;
    }
    peerSenderKeyId(groupId, senderAddress) {
        return `peer:${groupId}:${senderAddress}`;
    }
    /**
     * HB-695 addendum 8: the fallback slot for a peer's sender-key
     * chain — the chain a rotation replaced, retained beside the
     * current one (the 1:1 multi-session mirror). Distributions
     * and ciphertexts of the two chains can arrive in either
     * order, so the replaced chain stays decryptable until a
     * second replacement retires it for good.
     */
    previousPeerSenderKeyId(groupId, senderAddress) {
        return `peer-previous:${groupId}:${senderAddress}`;
    }
    encodeDistribution(state) {
        const payload = {
            v: 1,
            keyId: state.keyId,
            iteration: state.iteration,
            chainKey: encodeBase64(state.chainKey),
            signingPublicKey: encodeBase64(state.signingPublicKey)
        };
        return new TextEncoder().encode(JSON.stringify(payload));
    }
    decodeDistribution(bytes) {
        return parseDistributionEnvelope(bytes);
    }
    async createGroupSession(groupId) {
        const group = validateGroupId(groupId);
        return this.serializeOp(`own-group:${group}`, () => this.createGroupSessionLocked(group));
    }
    async createGroupSessionLocked(group) {
        await this.ensureIdentity();
        const stateKey = this.ownSenderKeyId(group);
        // HB-702 addendum 2 (completion): the create path's load and
        // save carry the same wrapping as the other group paths — a
        // throwing host store surfaces as signal/store-failed, never
        // a raw host error.
        // HB-695 addendum 9: a corrupt own slot heals by
        // minting over it — creation is a healing path, and
        // asserting the slot inline wedged the group behind
        // a state no rotation could replace either.
        const current = await this.loadSenderKeyStatePeeked(stateKey);
        // The validated one-read snapshot is what the branch below
        // consults (HB-1004 addendum 43): re-reading
        // `existing.signingPrivateKey` on the stored object let a
        // changing getter take the mint arm and overwrite a live
        // own state.
        const existing = current.state;
        if (current.corruptError !== undefined) {
            if (current.corruptKeyId !== undefined) {
                await this.noteRetiredSenderKeyId(stateKey, current.corruptKeyId);
            }
            return this.mintOwnSenderKeyState(stateKey, current.corruptKeyId);
        }
        if (existing && existing.signingPrivateKey && existing.iteration > MAX_KEY_ID - MAX_CHAIN_JUMP) {
            // HB-751 addendum 5: our own chain parked inside the
            // ceiling window encodes a distribution every
            // receiver arm refuses (fresh, rotation and
            // re-delivery alike) while encryptForGroup keeps
            // working for existing holders — onboarding dies
            // silently with no rotation signal. Rotate to a
            // fresh chain instead of handing out a distribution
            // that is certain to be rejected.
            await this.noteRetiredSenderKeyId(stateKey, existing.keyId);
            return this.mintOwnSenderKeyState(stateKey, existing.keyId);
        }
        if (existing && existing.signingPrivateKey) {
            // HB-1044: the distribution encodes the chain at its
            // CURRENT iteration, never the creation-time snapshot
            // this branch used to hand back. The chain only steps
            // forward (HMAC), so a member handed the current chain
            // key decrypts from this iteration onward and cannot
            // derive any earlier message key; the iteration-0
            // snapshot derived them all and opened pre-join
            // history to every late joiner. A recipient already
            // holding this chain accepts the re-delivery through
            // the same-key-id arm of processGroupDistribution,
            // which steps its stored chain forward and buffers
            // the skipped keys it jumps over.
            return {
                distributionMessage: this.encodeDistribution(existing),
                keyId: existing.keyId
            };
        }
        return this.mintOwnSenderKeyState(stateKey, existing?.keyId);
    }
    async rotateGroupSession(groupId) {
        const group = validateGroupId(groupId);
        // The same serial chain as create/encrypt: a rotation must
        // never interleave with an encrypt under the chain it
        // replaces (HB-1044).
        return this.serializeOp(`own-group:${group}`, () => this.rotateGroupSessionLocked(group));
    }
    async rotateGroupSessionLocked(group) {
        await this.ensureIdentity();
        const stateKey = this.ownSenderKeyId(group);
        // HB-695 addendum 9: rotation is the healing path for
        // a corrupt own slot — mint over it instead of
        // asserting it into a permanent wedge.
        const current = await this.loadSenderKeyStatePeeked(stateKey);
        const existing = current.state;
        if (current.corruptError !== undefined) {
            if (current.corruptKeyId !== undefined) {
                await this.noteRetiredSenderKeyId(stateKey, current.corruptKeyId);
            }
            return this.mintOwnSenderKeyState(stateKey, current.corruptKeyId);
        }
        // HB-1044: retire the replaced key id BEFORE minting, so
        // a failure anywhere below leaves the old chain intact
        // and a delayed copy of its distribution can never be
        // mistaken for a live one. Only our own state slot is
        // replaced — receiver states for other senders in this
        // group live under separate keys and stay untouched.
        if (existing && existing.signingPrivateKey) {
            await this.noteRetiredSenderKeyId(stateKey, existing.keyId);
        }
        return this.mintOwnSenderKeyState(stateKey, existing?.keyId);
    }
    /** Mint a fresh own sender-key state (iteration 0) and persist it; shared by create and rotation (HB-1044). */
    async mintOwnSenderKeyState(stateKey, replacedKeyId) {
        const signing = engine_api_js_1.engine.curve.generateKeyPair();
        let keyId = (0, node_crypto_1.randomInt)(0, 0xffffffff);
        // Key ids are random, but a mint that re-used the replaced
        // id would hand receivers a same-id distribution under a
        // different signing key — their forgery guard rejects
        // exactly that shape — so the fresh id must differ.
        while (replacedKeyId !== undefined && keyId === replacedKeyId) {
            keyId = (0, node_crypto_1.randomInt)(0, 0xffffffff);
        }
        const state = {
            keyId,
            iteration: 0,
            chainKey: new Uint8Array((0, node_crypto_1.randomBytes)(32)),
            signingPublicKey: new Uint8Array(signing.pubKey),
            signingPrivateKey: new Uint8Array(signing.privKey),
            skippedMessageKeys: []
        };
        state.distributionMessage = this.encodeDistribution(state);
        // HB-1059 addendum 3: an abandoned create/rotation
        // persists no mint — the slot keeps the chain it
        // had, and the caller's retry re-mints cleanly.
        if (this.operationAbandoned()) {
            return { distributionMessage: new Uint8Array(state.distributionMessage), keyId: state.keyId };
        }
        try {
            await this.store.saveSenderKeyState(stateKey, state);
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to persist the sender-key state: ${describe(err)}`, { stateKey });
        }
        // A copy, never the saved snapshot object itself (HB-559 facet).
        return { distributionMessage: new Uint8Array(state.distributionMessage), keyId: state.keyId };
    }
    /**
     * Load the recorded holders of our own sender-key chain for
     * a group (HB-1044 addendum 1): the snapshot the messaging
     * layer compares against a send's member list to detect a
     * departed holder and rotate. Hydrated from the store's
     * durable slot on first use per group, so the detection
     * survives a provider restart; a store without the slot
     * answers from this instance's cache only.
     */
    async loadGroupSenderKeyHolders(groupId) {
        const group = validateGroupId(groupId);
        return this.serializeOp(`group-holders:${group}`, () => this.loadGroupSenderKeyHoldersLocked(group));
    }
    async loadGroupSenderKeyHoldersLocked(group) {
        const cached = this.groupSenderKeyHolders.get(group);
        if (cached !== undefined) {
            // HB-1046 addendum 2: a cache hit refreshes recency.
            // Holders are saved once and read on every send, so
            // insertion-order eviction dropped the most active
            // groups first. The durable slot is touched the same
            // way — its own load-hit refresh keeps the baseline
            // alive across a restart — and a durable slot that
            // already evicted the snapshot gets it re-saved from
            // the cache. The touch is best-effort: the cache
            // answer stays authoritative for this instance.
            this.groupSenderKeyHolders.delete(group);
            this.groupSenderKeyHolders.set(group, cached);
            this.markGroupHoldersHydrated(group);
            await this.touchDurableGroupHolders(group, cached);
            return copyGroupHolders(cached);
        }
        if (this.groupHoldersHydrated.has(group)) {
            return undefined;
        }
        // Pin the capability once under a guard (HB-1004 addendum
        // 128): a throwing getter is a store failure, and the
        // pinned method is the one called.
        let loadSlot;
        try {
            loadSlot = this.store.loadGroupSenderKeyHolders;
        }
        catch (err) {
            throw new errors_js_1.SignalError('store-failed', `failed to load the group sender-key holders: ${describe(err)}`, {
                groupId: group
            });
        }
        if (typeof loadSlot !== 'function') {
            this.markGroupHoldersHydrated(group);
            return undefined;
        }
        let raw;
        try {
            raw = await loadSlot.call(this.store, group);
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to load the group sender-key holders: ${describe(err)}`, {
                groupId: group
            });
        }
        if (raw === undefined) {
            this.markGroupHoldersHydrated(group);
            return undefined;
        }
        // HB-1044 addendum 2: validate BEFORE marking the
        // group hydrated. Marking first poisoned the memo
        // when validation refused a corrupt record: the
        // next load answered undefined from the memo, the
        // messaging layer saw no departure baseline, and a
        // member who left during downtime kept decrypting
        // under the unrotated chain.
        let snapshot;
        try {
            snapshot = this.validateGroupHolders(raw, group, 'corrupt-sender-key-state');
        }
        catch (err) {
            if (!isSignalError(err) || signalCodeOf(err) !== 'signal/corrupt-sender-key-state')
                throw err;
            // HB-1044 addendum 12: addendum 2's fail-closed
            // verdict had no recovery surface — the send
            // path rethrew the corrupt verdict before any
            // distribution, rotation or save could run, so
            // one corrupt holders record wedged group
            // sends forever while the sender-key chain
            // itself stayed healthy. The baseline is
            // unknown, and unknown must never read as
            // "nobody departed" under the old chain: rotate
            // our own chain now (the departed member's
            // chain is retired), then answer a fresh empty
            // baseline under the NEW key id and overwrite
            // the corrupt slot with it. The messaging
            // layer distributes the new chain to the
            // current member list — the departed member
            // is not on it — and records the real holders.
            this.noteStoreFailure(err);
            const rotated = await this.serializeOp(`own-group:${group}`, () => this.rotateGroupSessionLocked(group));
            snapshot = { keyId: rotated.keyId, holders: [] };
            let saveSlot;
            try {
                saveSlot = this.store.saveGroupSenderKeyHolders;
            }
            catch {
                saveSlot = undefined;
            }
            if (typeof saveSlot === 'function') {
                try {
                    await saveSlot.call(this.store, group, copyGroupHolders(snapshot));
                }
                catch (saveErr) {
                    // HB-1044 addendum 17 (fix1730): the
                    // overwrite was a single attempt — a
                    // transient failure left the slot
                    // corrupt, and every restart repeated
                    // the healing rotation (keyId churn
                    // plus a full redistribution) until a
                    // save happened to land. One retry,
                    // then the seam, like
                    // retireReplacedSenderKeyId.
                    try {
                        await saveSlot.call(this.store, group, copyGroupHolders(snapshot));
                    }
                    catch {
                        this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to overwrite the corrupt group sender-key holders slot: ${describe(saveErr)}`, { groupId: group }));
                    }
                }
            }
        }
        this.cacheGroupHolders(group, snapshot);
        return copyGroupHolders(snapshot);
    }
    /**
     * Replace the recorded holders of our own sender-key chain
     * for a group (HB-1044 addendum 1): cached for this
     * instance and persisted through the store's durable slot
     * when it offers one, so the next restart compares
     * departures against the same baseline.
     */
    async saveGroupSenderKeyHolders(groupId, holders) {
        const group = validateGroupId(groupId);
        const snapshot = this.validateGroupHolders(holders, group, 'invalid-argument');
        return this.serializeOp(`group-holders:${group}`, async () => {
            let saveSlot;
            try {
                saveSlot = this.store.saveGroupSenderKeyHolders;
            }
            catch (err) {
                throw new errors_js_1.SignalError('store-failed', `failed to persist the group sender-key holders: ${describe(err)}`, {
                    groupId: group
                });
            }
            if (typeof saveSlot === 'function') {
                try {
                    await saveSlot.call(this.store, group, copyGroupHolders(snapshot));
                }
                catch (err) {
                    if (isSignalError(err))
                        throw err;
                    throw new errors_js_1.SignalError('store-failed', `failed to persist the group sender-key holders: ${describe(err)}`, {
                        groupId: group
                    });
                }
            }
            this.cacheGroupHolders(group, snapshot);
        });
    }
    /**
     * HB-1046 addendum 2: refresh the durable holder slot's
     * recency on a provider cache hit. A store without the slot
     * is skipped; a slot that answers undefined (its own eviction
     * already dropped the snapshot) is re-saved from the cache so
     * the baseline survives a restart. Failures are swallowed —
     * the cache remains this instance's answer either way.
     */
    async touchDurableGroupHolders(group, snapshot) {
        let loadSlot;
        let saveSlot;
        try {
            loadSlot = this.store.loadGroupSenderKeyHolders;
            saveSlot = this.store.saveGroupSenderKeyHolders;
        }
        catch {
            return;
        }
        if (typeof loadSlot !== 'function') {
            return;
        }
        try {
            const durable = await loadSlot.call(this.store, group);
            if (durable === undefined && typeof saveSlot === 'function') {
                await saveSlot.call(this.store, group, copyGroupHolders(snapshot));
            }
        }
        catch (touchError) {
            // HB-1044 addendum 16 (fix1719): the touch stays
            // best-effort and the cache answer stands, but a
            // failed re-save is no longer silent. This
            // re-save is the only write keeping the
            // departure baseline durable after the store
            // evicted its slot; swallowing its failure lost
            // the baseline across the next restart with no
            // trace, while the primary holders save beside
            // it is loud.
            this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to re-save the group holder baseline on touch: ${describe(touchError)}`, {
                groupId: group
            }));
        }
    }
    /** Mark a group's holder snapshot hydrated, keeping the memo bounded (the HB-695 addendum 6 discipline). */
    markGroupHoldersHydrated(group) {
        this.groupHoldersHydrated.delete(group);
        this.groupHoldersHydrated.add(group);
        while (this.groupHoldersHydrated.size > 1_000) {
            const oldest = this.groupHoldersHydrated.values().next().value;
            if (oldest === undefined || oldest === group)
                break;
            this.groupHoldersHydrated.delete(oldest);
        }
    }
    /** Cache a holder snapshot, evicting the oldest groups past the sender-key state budget from cache and memo together. */
    cacheGroupHolders(group, snapshot) {
        this.groupSenderKeyHolders.delete(group);
        this.groupSenderKeyHolders.set(group, snapshot);
        this.markGroupHoldersHydrated(group);
        while (this.groupSenderKeyHolders.size > 1_000) {
            const oldest = this.groupSenderKeyHolders.keys().next().value;
            if (oldest === undefined || oldest === group)
                break;
            this.groupSenderKeyHolders.delete(oldest);
            this.groupHoldersHydrated.delete(oldest);
        }
    }
    /**
     * Shape-validate a holder snapshot at the provider boundary:
     * caller input fails as invalid-argument, a stored record
     * as corrupt-sender-key-state. Holder ids are the messaging
     * layer's session peer ids — short, whitespace-free strings
     * — deduplicated under the per-group cap with a separate
     * examined budget (the HB-982 addendum 38 discipline).
     */
    validateGroupHolders(raw, group, failure) {
        const fail = (reason) => {
            throw new errors_js_1.SignalError(failure, `group sender-key holders ${reason}`, { groupId: group });
        };
        if (!isRecord(raw)) {
            fail('must be an object');
        }
        const record = raw;
        let keyIdRaw;
        let holdersRaw;
        let previousRaw;
        let accountsRaw;
        let recordKeys = [];
        try {
            keyIdRaw = record['keyId'];
            holdersRaw = record['holders'];
            previousRaw = record['previousHolders'];
            accountsRaw = record['holderAccounts'];
            recordKeys = Object.keys(record);
        }
        catch {
            fail('could not be read');
        }
        // HB-729 addendum 49 (fix1235): the holders key set is
        // closed — a typo'd `holderAccount` used to read as an
        // absent baseline, silently dropping the unpruned
        // departure baseline. An unknown key is refused with
        // this call's failure verdict, never dropped.
        for (const key of recordKeys) {
            if (key !== 'keyId' && key !== 'holders' && key !== 'previousHolders' && key !== 'holderAccounts') {
                fail('carries an unknown key');
            }
        }
        if (!isIntegerInRange(keyIdRaw, 0, 0xffffffff)) {
            fail('keyId is out of range');
        }
        const list = (value, what, accounts = false) => {
            // fix2219 (HB-1044 addendum 25): a lawful holders
            // array carrying a definitive field is a list
            // declared failed, not a departure baseline.
            if (!isArrayValue(value) || hasDefinitiveRefusalFields(value)) {
                fail(`${what} must be an array`);
            }
            const out = [];
            const seen = new Set();
            let examined = 0;
            try {
                for (const entry of value) {
                    examined += 1;
                    if (examined > MAX_GROUP_HOLDERS * 64) {
                        fail(`${what} examines more entries than the examined budget`);
                    }
                    if (typeof entry !== 'string') {
                        fail('a holder id is not a valid peer id string');
                    }
                    const holder = entry;
                    if (holder.length === 0 ||
                        holder.length > 256 ||
                        holder.trim().length === 0 ||
                        /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(holder)) {
                        fail('a holder id is not a valid peer id string');
                    }
                    // HB-729 addendum 47: a holder id is a
                    // session peer id in canonical spelling —
                    // a channel JID, a leading-zero ghost
                    // spelling beside its canonical twin, or
                    // user "0" used to save verbatim and
                    // shadow the departure baseline the list
                    // exists to record. Holders name devices
                    // (the canonical address); accounts name
                    // the bare user part.
                    let canonical = '';
                    try {
                        const parsed = (0, exports.parsePeerId)(holder);
                        canonical = accounts ? parsed.name : parsed.address;
                    }
                    catch {
                        fail('a holder id is not a valid peer id string');
                    }
                    if (canonical !== holder) {
                        fail('a holder id is not a valid peer id string');
                    }
                    if (seen.has(holder)) {
                        continue;
                    }
                    if (out.length >= MAX_GROUP_HOLDERS) {
                        fail(`${what} holds more than ${MAX_GROUP_HOLDERS} entries`);
                    }
                    seen.add(holder);
                    out.push(holder);
                }
            }
            catch (err) {
                if (isSignalError(err))
                    throw err;
                fail(`${what} could not be read`);
            }
            return out;
        };
        const validated = {
            keyId: keyIdRaw,
            holders: list(holdersRaw, 'holders'),
            ...(previousRaw !== undefined ? { previousHolders: list(previousRaw, 'previousHolders') } : {}),
            ...(accountsRaw !== undefined ? { holderAccounts: list(accountsRaw, 'holderAccounts', true) } : {})
        };
        // HB-1044 addendum 15: the departure baseline must
        // cover every holder account — a baseline missing an
        // account blinds departure detection for it, so the
        // account keeps decrypting the unrotated chain after
        // leaving.
        if (validated.holderAccounts !== undefined) {
            const baseline = new Set(validated.holderAccounts);
            for (const holder of validated.holders) {
                if (!baseline.has(holder.replace(/\.\d+$/, ''))) {
                    fail('holderAccounts does not cover every holder account');
                }
            }
            // HB-1044 addendum 20 (fix1969): the coherence check
            // covered only the current holders. A previous
            // holder whose account is absent from the baseline
            // was accepted verbatim; departure detection reads
            // the baseline, so once the per-device previous
            // list was pruned under companion churn that
            // account's departure rotated nothing and it kept
            // decrypting the unrotated chain.
            for (const holder of validated.previousHolders ?? []) {
                if (!baseline.has(holder.replace(/\.\d+$/, ''))) {
                    fail('holderAccounts does not cover every previous holder account');
                }
            }
        }
        return validated;
    }
    /**
     * Load a sender-key state with the HB-702 wrapping: the group
     * paths below reach the store without an `ensureIdentity()`
     * first, so a store that throws — or no store at all, whose
     * deref throws in place (HB-702 addendum 3) — surfaces as a
     * structured `signal/store-failed`, never a raw host error.
     */
    async loadSenderKeyStateWrapped(stateKey) {
        try {
            return await this.store.loadSenderKeyState(stateKey);
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to load the sender-key state: ${describe(err)}`, { stateKey });
        }
    }
    /** Persist a sender-key state with the same HB-702 wrapping as the load above. */
    async saveSenderKeyStateWrapped(stateKey, state) {
        // HB-1059 addendum 3: sender-key persists are
        // checkpoints like the 1:1 storeSession — an
        // abandoned distribution or rotation writes
        // nothing, and its redelivery re-runs whole.
        if (this.operationAbandoned())
            return;
        // HB-1059 addendum 4: a persist already in flight
        // when abandonment lands is rolled back to the
        // captured prior state on the chain. A creation
        // (no prior state) registers no rollback: the
        // store offers no sender-key removal, and a
        // distribution's redelivery re-installs whole.
        let prior;
        let captured = true;
        try {
            prior = await this.store.loadSenderKeyState(stateKey);
        }
        catch {
            captured = false;
        }
        if (captured && prior !== undefined) {
            const priorState = prior;
            this.chainContext.getStore()?.abandonRollbacks.push(async () => {
                await this.store.saveSenderKeyState(stateKey, priorState);
            });
        }
        else if (!captured) {
            this.chainContext.getStore()?.abandonRollbacks.push(async () => {
                throw new errors_js_1.SignalError('store-failed', 'sender-key rollback capture failed before the persist; the landed state could not be restored', {
                    stateKey
                });
            });
        }
        try {
            await this.store.saveSenderKeyState(stateKey, state);
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to persist the sender-key state: ${describe(err)}`, { stateKey });
        }
    }
    /**
     * HB-695 addendum 8: load the fallback chain retained beside
     * the current one. A corrupt fallback never blocks the paths
     * that do not need it — a distribution heals it by
     * overwriting the slot, and a ciphertext for the current
     * chain never reads it — so corruption is reported as a
     * peeked key id plus the load verdict, for the caller to
     * surface only when the artefact in hand names that chain.
     * A store failure still propagates: the store itself is
     * failing, not one slot's shape.
     *
     * HB-695 addendum 9: the CURRENT slot gets the same
     * peeked treatment. Asserting it inline made corruption
     * block every healing path at once — distribution
     * processing, own rotation/creation, and fallback
     * decryption all threw before reaching the artefact
     * that could replace the slot. Callers now decide per
     * path: healing paths install over the corrupt slot
     * (retiring its peeked id), decrypt surfaces the
     * corrupt verdict only for ciphertexts naming it.
     */
    async loadSenderKeyStatePeeked(stateKey) {
        const loaded = await this.loadSenderKeyStateWrapped(stateKey);
        if (!loaded)
            return {};
        try {
            return { state: assertSenderKeyState(loaded, stateKey) };
        }
        catch (err) {
            if (!isSignalError(err))
                throw err;
            let corruptKeyId;
            try {
                const peeked = loaded.keyId;
                if (isIntegerInRange(peeked, 0, 0xffffffff))
                    corruptKeyId = peeked;
            }
            catch {
                corruptKeyId = undefined;
            }
            return corruptKeyId === undefined ? { corruptError: err } : { corruptKeyId, corruptError: err };
        }
    }
    async loadPreviousSenderKeyState(previousKey) {
        return this.loadSenderKeyStatePeeked(previousKey);
    }
    /**
     * HB-1048 addendum 2: are two same-keyId sender-key
     * states copies of ONE chain, or two different chains
     * sharing a key id (a resync fork beside the genuine
     * chain it replaced)? The HB-695 addendum 11 duplicate
     * synchronisations may only overwrite a true copy —
     * overwriting the genuine fallback chain with the fork
     * state would re-wedge the (group, sender) chain the
     * demotion just healed. Copies are chain-consistent:
     * stepping the earlier chain key to the later iteration
     * lands on the later chain key. The stepping is bounded
     * by one decrypt advance; a copy lagging further used
     * to stay unsynchronised forever (addendum 5 below
     * advances it in bounded chunks until this check can
     * prove it).
     */
    senderKeyChainsConsistent(a, b) {
        if (!this.senderKeySameIdentity(a, b))
            return false;
        const [earlier, later] = a.iteration <= b.iteration ? [a, b] : [b, a];
        if (later.iteration - earlier.iteration > MAX_CHAIN_JUMP + 1)
            return false;
        let chainKey = earlier.chainKey;
        for (let at = earlier.iteration; at < later.iteration; at += 1) {
            chainKey = new Uint8Array(this.stepChain(chainKey).nextChainKey);
        }
        return (byteLengthOf(chainKey) === byteLengthOf(later.chainKey) &&
            chainKey.every((byte, index) => byte === later.chainKey[index]));
    }
    /** HB-1048 addendum 4: one key id, one signing identity — the identity gate every duplicate synchronisation shares. */
    senderKeySameIdentity(a, b) {
        return (a.keyId === b.keyId &&
            byteLengthOf(a.signingPublicKey) === byteLengthOf(b.signingPublicKey) &&
            a.signingPublicKey.every((byte, index) => byte === b.signingPublicKey[index]));
    }
    /**
     * HB-1048 addendum 5: advance a lagging duplicate
     * copy toward the live chain by at most one decrypt
     * advance of chain steps, deriving the skipped keys
     * for the stepped iterations exactly as a decrypt
     * advance does (bounded store, evictions noted).
     * Keys the live chain already consumed are pruned
     * from the copy's skipped set instead of buffered:
     * every iteration behind the live chain is either
     * still buffered there, evicted there, or consumed
     * there, and only the consumed ones would resurrect
     * a delivered message if the live slot were lost
     * before the next sync completes. Stepping the
     * copy's own chain key is chain-local, so a genuine
     * chain sharing the key id (the addendum 2 fork
     * case) advances as itself, never overwritten.
     */
    advanceSenderKeyCopyToward(copy, target) {
        const targetSkipped = new Set(target.skippedMessageKeys.map((entry) => entry.iteration));
        const targetEvicted = (iteration) => target.skippedEvictedRanges !== undefined
            ? (0, signal_store_js_1.evictedRangesContain)(target.skippedEvictedRanges, iteration)
            : target.skippedEvictedThrough !== undefined && iteration <= target.skippedEvictedThrough;
        const steps = Math.min(target.iteration - copy.iteration, MAX_CHAIN_JUMP + 1);
        let chainKey = copy.chainKey;
        for (let step = 0; step < steps; step += 1) {
            const at = copy.iteration + step;
            const derived = this.stepChain(chainKey);
            if (targetSkipped.has(at) || targetEvicted(at)) {
                copy.skippedMessageKeys.push({ iteration: at, messageKey: new Uint8Array(derived.messageKey) });
                while (copy.skippedMessageKeys.length > MAX_SKIPPED_MESSAGE_KEYS) {
                    const evicted = copy.skippedMessageKeys.shift();
                    if (evicted !== undefined)
                        noteSkippedEviction(copy, evicted.iteration);
                }
            }
            chainKey = new Uint8Array(derived.nextChainKey);
        }
        copy.chainKey = chainKey;
        copy.iteration += steps;
        // Prune buffered keys the live chain consumed
        // (including ones the copy buffered before this
        // advance): a consumed key left in the copy
        // resurrects its message the moment the live
        // slot is lost.
        copy.skippedMessageKeys = copy.skippedMessageKeys.filter((entry) => entry.iteration >= target.iteration || targetSkipped.has(entry.iteration) || targetEvicted(entry.iteration));
        syncSkippedEvictionScalar(copy);
    }
    /**
     * HB-1048 addendum 5: judge one duplicate-slot
     * synchronisation. 'synced' — the copy is proven
     * the same chain; the caller overwrites its slot
     * with the live state. 'advanced' — the copy lagged
     * past the consistency bound and was stepped toward
     * the live chain (mutated in place); the caller
     * persists the advanced copy so the next sync
     * resumes closer instead of re-proving from the
     * frozen position forever. 'left' — a different
     * identity, or a copy not behind the live chain:
     * nothing may overwrite it.
     */
    async synchroniseSenderKeyCopy(copy, target) {
        if (!this.senderKeySameIdentity(copy, target)) {
            return 'left';
        }
        if (this.senderKeyChainsConsistent(copy, target)) {
            return 'synced';
        }
        if (copy.iteration >= target.iteration) {
            return 'left';
        }
        // HB-1048 addendum 7: the chunk advance (addendum 5)
        // stepped the copy toward the live chain and persisted
        // the progress without ever proving the two are one
        // chain. Against a resync fork (addendum 2) that
        // advance walked the demoted genuine chain past the
        // iterations its promotion needed, discarding the
        // message keys the fork never consumed — the genuine
        // re-distribution then drew distribution-stale and
        // the healed chain could no longer open its own
        // traffic. Same-chain is now proven before anything
        // moves: walk the copy's chain key the whole gap
        // (bounded by the distribution resync budget, yielding
        // like the resync walk) and synchronise only when the
        // walk lands exactly on the live chain key. A copy
        // that cannot prove itself within the budget is left
        // exactly as stored.
        const gap = target.iteration - copy.iteration;
        if (gap > MAX_DISTRIBUTION_RESYNC_STEPS) {
            return 'left';
        }
        const walked = await this.walkSenderKeyChainKeyTo(copy, target.iteration, true);
        return byteLengthOf(walked) === byteLengthOf(target.chainKey) &&
            walked.every((byte, index) => byte === target.chainKey[index])
            ? 'synced'
            : 'left';
    }
    /**
     * Walk one chain's key forward to a target iteration,
     * resuming from the furthest checkpoint this chain has
     * already walked to (fix1324, HB-1048 addendum 8): the
     * walked key at an iteration is a function of the chain
     * alone, so a walk against a target one iteration
     * further costs one step, not the whole gap again. A
     * checkpoint past the target cannot step backward and
     * is ignored for this call. Callers bound the gap by
     * MAX_DISTRIBUTION_RESYNC_STEPS before calling. With
     * abandonCheck the walk checkpoints abandonment at its
     * yield cadence (HB-1059 addendum 15) and throws
     * lock-timeout, recording progress first.
     */
    async walkSenderKeyChainKeyTo(earlier, targetIteration, abandonCheck) {
        const gap = targetIteration - earlier.iteration;
        const walkKey = [earlier.keyId, earlier.iteration, Buffer.from(earlier.chainKey).toString('hex'), Buffer.from(earlier.signingPublicKey).toString('hex')].join(':');
        const checkpoint = this.senderKeySyncWalks.get(walkKey);
        let walked = earlier.chainKey;
        let walkedFrom = earlier.iteration;
        if (checkpoint !== undefined && checkpoint.iteration >= earlier.iteration && checkpoint.iteration <= targetIteration) {
            walked = new Uint8Array(checkpoint.chainKey);
            walkedFrom = checkpoint.iteration;
            // Refresh recency: the live chain's
            // checkpoint must not age out behind one-off
            // walks.
            this.senderKeySyncWalks.delete(walkKey);
            this.senderKeySyncWalks.set(walkKey, checkpoint);
        }
        for (let at = walkedFrom; at < targetIteration; at += 1) {
            walked = new Uint8Array(this.stepChain(walked).nextChainKey);
            // HB-1059 addendum 15 (fix1685): checkpoint
            // and yield every 128 steps — a 4096-step
            // chunk starves the abandon timer itself,
            // so the checkpoint must sit well inside
            // one timer tick of walk work.
            if (at % 128 === 127) {
                if (abandonCheck && this.operationAbandoned()) {
                    this.senderKeySyncWalks.delete(walkKey);
                    this.senderKeySyncWalks.set(walkKey, { iteration: at + 1, chainKey: new Uint8Array(walked) });
                    while (this.senderKeySyncWalks.size > MAX_SENDER_KEY_SYNC_WALKS) {
                        const oldest = this.senderKeySyncWalks.keys().next();
                        if (oldest.done)
                            break;
                        this.senderKeySyncWalks.delete(oldest.value);
                    }
                    throw new errors_js_1.SignalError('lock-timeout', 'sender-key synchronise walk abandoned after the caller timed out', {
                        operation: 'distribution-walk'
                    });
                }
                if (gap > MAX_CHAIN_JUMP) {
                    await yieldToEventLoop();
                }
            }
        }
        if (checkpoint === undefined || targetIteration >= checkpoint.iteration) {
            this.senderKeySyncWalks.delete(walkKey);
            this.senderKeySyncWalks.set(walkKey, { iteration: targetIteration, chainKey: new Uint8Array(walked) });
            while (this.senderKeySyncWalks.size > MAX_SENDER_KEY_SYNC_WALKS) {
                const oldest = this.senderKeySyncWalks.keys().next();
                if (oldest.done)
                    break;
                this.senderKeySyncWalks.delete(oldest.value);
            }
        }
        return walked;
    }
    /**
     * HB-1048 addendum 13 (fix1728): the full-gap same-chain
     * proof — the walk synchroniseSenderKeyCopy runs, to
     * the resync budget. senderKeyChainsConsistent proves
     * only within one chain-jump window and answers false
     * past it without proof either way; the decrypt
     * fallback gate read that false as "not a copy" and
     * let a true copy lagging further resurrect a consumed
     * iteration. A gap past the budget stays unproven
     * (false), exactly as the synchronisation leaves it.
     */
    async senderKeyChainsProvenSameChain(a, b) {
        if (!this.senderKeySameIdentity(a, b))
            return false;
        if (this.senderKeyChainsConsistent(a, b))
            return true;
        const [earlier, later] = a.iteration <= b.iteration ? [a, b] : [b, a];
        if (later.iteration - earlier.iteration > MAX_DISTRIBUTION_RESYNC_STEPS)
            return false;
        // HB-1059 addendum 15 (fix1685) x HB-1048 addendum 13
        // (fix1728): abandonment before the walk is the same
        // verdict as abandonment inside it — the checkpoint's
        // lock-timeout. Returning "not proven" here opened
        // the fallback gate for a dead caller (zombie decrypt
        // work behind a replayed verdict) instead of failing
        // the operation as abandoned.
        if (this.operationAbandoned()) {
            throw new errors_js_1.SignalError('lock-timeout', 'sender-key synchronise walk abandoned after the caller timed out', {
                operation: 'distribution-walk'
            });
        }
        // The proof walk takes the abandon checkpoint like
        // every other long walk — without it a caller that
        // timed out mid-proof left the walk running as a
        // zombie on the decrypt gate. The checkpoint's
        // lock-timeout propagates: the decrypt operation is
        // abandoned, so it fails as abandoned instead of
        // promoting slots on a dead caller's behalf.
        const walked = await this.walkSenderKeyChainKeyTo(earlier, later.iteration, true);
        return (byteLengthOf(walked) === byteLengthOf(later.chainKey) &&
            walked.every((byte, index) => byte === later.chainKey[index]));
    }
    /**
     * HB-695 addenda 7/8: retire a sender-key id whose chain has
     * left both slots, now that the replacement is durable. One
     * retry; a still-failing retirement is surfaced on the host
     * seam, never thrown — the distribution itself was accepted
     * and stored, and failing it here would misreport a landed
     * rotation.
     */
    async retireReplacedSenderKeyId(stateKey, keyId, group, senderId) {
        try {
            await this.noteRetiredSenderKeyId(stateKey, keyId);
        }
        catch (firstError) {
            try {
                await this.noteRetiredSenderKeyId(stateKey, keyId);
            }
            catch {
                this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to persist the retired sender-key ids after a group rotation: ${describe(firstError)}`, { stateKey, groupId: group, senderId }));
            }
        }
    }
    async processGroupDistribution(groupId, senderId, distributionMessage) {
        const group = validateGroupId(groupId);
        const sender = (0, exports.parsePeerId)(senderId);
        // HB-1004 addendum 6: copy the distribution bytes at call
        // time; the locked body decodes them after queueing, and a
        // caller mutating its array in between must not change
        // which chain gets installed.
        // fix2217 (HB-695 addendum 21): lawful distribution
        // bytes carrying a definitive field are material
        // declared failed, not a chain to install.
        if (!isBytes(distributionMessage) || byteLengthOf(distributionMessage) <= 0 || hasDefinitiveRefusalFields(distributionMessage)) {
            throw new errors_js_1.SignalError('invalid-distribution', 'group distribution message must be a non-empty Uint8Array');
        }
        // HB-982 addendum 23: cap before the snapshot copy — the
        // envelope is fixed-size material, so an oversize input is
        // refused here instead of being copied whole and parsed.
        if (byteLengthOf(distributionMessage) > MAX_DISTRIBUTION_ENVELOPE_BYTES) {
            throw new errors_js_1.SignalError('invalid-distribution', 'group distribution message exceeds the envelope size cap');
        }
        const snapshot = new Uint8Array(distributionMessage);
        return this.serializeOp(`peer-group:${group}:${sender.address}`, () => this.processGroupDistributionLocked(group, senderId, snapshot));
    }
    /**
     * fix1344 (HB-1048 addendum 9): the heal-arm and
     * ancestor-promotion verification walks take the same
     * bounded refusal memo and walk cache the
     * same-signing-key arm already had (addenda 3/7) — an
     * identical distribution re-ran up to
     * MAX_DISTRIBUTION_RESYNC_STEPS of HMAC steps per
     * redelivery at those two sites. The memo key names
     * both sides' iteration, chain key and signing key,
     * so only the identical (distribution, stored chain)
     * pair is answered from the memo; any advance of
     * either side re-verifies.
     */
    distributionRefusalMemoHit(stateKey, memoKey) {
        const refusals = this.distributionRefusals.get(stateKey);
        if (refusals === undefined || !refusals.has(memoKey)) {
            return false;
        }
        // HB-1048 addendum 10: refresh recency on a hit —
        // FIFO eviction let a 9-target cycle evict the
        // first target's memo entry every round, so the
        // cycle re-walked forever.
        refusals.delete(memoKey);
        refusals.add(memoKey);
        // HB-1048 addendum 14 (fix1786): refresh the OUTER
        // map too — a hot state key stayed oldest there and
        // 1,000 other state keys evicted its whole memo.
        this.distributionRefusals.delete(stateKey);
        this.distributionRefusals.set(stateKey, refusals);
        return true;
    }
    /**
     * HB-1048 addendum 10: the furthest cached walk of this
     * exact chain at or below the target iteration — a new
     * target resumes from it instead of re-walking the
     * shared prefix from the stored chain (the
     * senderKeySyncWalks checkpoint pattern, fix1324).
     * Walk keys end `:<fromIteration>:<fromChainKeyHex>:<toIteration>`
     * under every arm's prefix, so the chain identity is
     * matched on those trailing segments. The resumed
     * entry's recency refreshes like a hit.
     */
    distributionWalkResume(stateKey, fromChainKey, fromIteration, toIteration, tailWindow = 0) {
        const walks = this.distributionWalks.get(stateKey);
        // HB-1059 addendum 15 (fix1685): no completed
        // walk cached yet is not "nothing to resume
        // from" — an abandoned walk records ladder
        // rungs without ever creating the walks entry
        // (that lands at walk completion), and the
        // early return here discarded every rung, so
        // each retry of a far-jump walk restarted
        // from the stored chain and a caller bound
        // shorter than the whole walk could never
        // land the distribution. The ladder below is
        // consulted with or without a walks entry.
        const fromHex = Buffer.from(fromChainKey).toString('hex');
        // HB-1048 addendum 12: a cached walk is eligible
        // only when the buffered window
        // [toIteration - tailWindow, toIteration) stays
        // fully covered — either the resume point sits
        // at or below the window start (re-derivation
        // from there covers the window), or the entry
        // carries a derived tail reaching back to the
        // window start. Verification walks (heal,
        // ancestor promotion) cache chain keys with no
        // tail under keys whose tail segments match
        // this selection; resuming the merge from one
        // reported hasTail over an empty tail, the
        // window's keys were never derived, and a late
        // message inside it read signal/replayed-message
        // instead of decrypting.
        const windowStart = Math.max(fromIteration, toIteration - tailWindow);
        let bestKey;
        let bestIteration = fromIteration;
        for (const walkKey of walks?.keys() ?? []) {
            const parts = walkKey.split(':');
            if (parts.length < 3)
                continue;
            const target = Number(parts[parts.length - 1]);
            const hex = parts[parts.length - 2];
            const from = Number(parts[parts.length - 3]);
            if (hex !== fromHex || from !== fromIteration || !Number.isSafeInteger(target))
                continue;
            if (target <= bestIteration || target > toIteration)
                continue;
            const entry = walks?.get(walkKey);
            if (entry === undefined)
                continue;
            const coversWindow = target <= windowStart ||
                (entry.hasTail && entry.derivedSkipped.length > 0 && entry.derivedSkipped[0].iteration <= windowStart);
            if (!coversWindow)
                continue;
            bestIteration = target;
            bestKey = walkKey;
        }
        // HB-1048 addendum 10: a ladder rung below the best
        // cached walk still beats walking from the stored
        // chain when no cached walk sits at or below the
        // target.
        const ladder = this.distributionWalkLadders.get(`${stateKey}|${fromHex}|${fromIteration}`);
        let rung;
        if (ladder !== undefined) {
            for (const candidate of ladder) {
                // A rung carries no derived tail: with a
                // tail window to honour it is eligible
                // only when the window is fully
                // re-derived from the rung onward.
                if (candidate.iteration > bestIteration && candidate.iteration <= toIteration - tailWindow) {
                    rung = candidate;
                }
            }
        }
        if (bestKey === undefined && rung === undefined) {
            return undefined;
        }
        if (rung !== undefined && (bestKey === undefined || rung.iteration > bestIteration)) {
            return {
                iteration: rung.iteration,
                chainKey: new Uint8Array(rung.chainKey),
                derivedSkipped: [],
                hasTail: false
            };
        }
        const entry = walks?.get(bestKey);
        if (entry === undefined || walks === undefined) {
            return undefined;
        }
        walks.delete(bestKey);
        walks.set(bestKey, entry);
        // HB-1048 addendum 14 (fix1786): outer recency too.
        this.distributionWalks.delete(stateKey);
        this.distributionWalks.set(stateKey, walks);
        return {
            iteration: bestIteration,
            chainKey: new Uint8Array(entry.chainKey),
            derivedSkipped: entry.derivedSkipped.map((skipped) => ({ iteration: skipped.iteration, messageKey: new Uint8Array(skipped.messageKey) })),
            hasTail: entry.hasTail
        };
    }
    /**
     * HB-1048 addendum 10: record one ladder rung (every
     * 4096 walked steps and at the walk's end) so later
     * targets resume near their iteration.
     */
    noteDistributionWalkRung(stateKey, fromChainKey, fromIteration, iteration, chainKey) {
        const ladderKey = `${stateKey}|${Buffer.from(fromChainKey).toString('hex')}|${fromIteration}`;
        let ladder = this.distributionWalkLadders.get(ladderKey);
        if (ladder === undefined) {
            if (this.distributionWalkLadders.size >= 256) {
                const oldest = this.distributionWalkLadders.keys().next();
                if (!oldest.done)
                    this.distributionWalkLadders.delete(oldest.value);
            }
            ladder = [];
            this.distributionWalkLadders.set(ladderKey, ladder);
        }
        else {
            this.distributionWalkLadders.delete(ladderKey);
            this.distributionWalkLadders.set(ladderKey, ladder);
        }
        const existing = ladder.findIndex((rung) => rung.iteration === iteration);
        if (existing !== -1) {
            ladder[existing] = { iteration, chainKey: new Uint8Array(chainKey) };
        }
        else {
            ladder.push({ iteration, chainKey: new Uint8Array(chainKey) });
            ladder.sort((a, b) => a.iteration - b.iteration);
            while (ladder.length > 64) {
                ladder.shift();
            }
        }
    }
    noteDistributionRefusal(stateKey, memoKey) {
        let refusals = this.distributionRefusals.get(stateKey);
        if (refusals === undefined) {
            if (this.distributionRefusals.size >= MAX_DISTRIBUTION_REFUSAL_STATE_KEYS) {
                const oldest = this.distributionRefusals.keys().next();
                if (!oldest.done)
                    this.distributionRefusals.delete(oldest.value);
            }
            refusals = new Set();
            this.distributionRefusals.set(stateKey, refusals);
        }
        else {
            // HB-1048 addendum 14 (fix1786): noting another
            // refusal for a known state key is a use — refresh
            // its outer recency like a hit.
            this.distributionRefusals.delete(stateKey);
            this.distributionRefusals.set(stateKey, refusals);
        }
        refusals.add(memoKey);
        while (refusals.size > MAX_DISTRIBUTION_REFUSALS_PER_STATE_KEY) {
            const oldest = refusals.values().next();
            if (oldest.done)
                break;
            refusals.delete(oldest.value);
        }
    }
    /**
     * fix1344: one chain-key verification walk, served
     * from the bounded walk cache when this (earlier
     * chain, target iteration) pair was already walked.
     * The cache stores only the walked chain key; the
     * caller still judges its own later chain key
     * against it.
     */
    async walkChainKeyCached(stateKey, walkKey, fromChainKey, fromIteration, toIteration) {
        const walksBefore = this.distributionWalks.get(stateKey);
        const cached = walksBefore?.get(walkKey);
        if (cached !== undefined) {
            // HB-1048 addendum 10: refresh recency on a hit
            // (see distributionRefusalMemoHit).
            walksBefore?.delete(walkKey);
            walksBefore?.set(walkKey, cached);
            // HB-1048 addendum 14 (fix1786): outer recency too.
            if (walksBefore !== undefined) {
                this.distributionWalks.delete(stateKey);
                this.distributionWalks.set(stateKey, walksBefore);
            }
            return new Uint8Array(cached.chainKey);
        }
        const gap = toIteration - fromIteration;
        // HB-1048 addendum 10: resume from the furthest
        // cached walk of this chain at or below the target
        // instead of re-walking the shared prefix.
        const resume = this.distributionWalkResume(stateKey, fromChainKey, fromIteration, toIteration);
        let walked = resume?.chainKey ?? fromChainKey;
        const walkFrom = resume?.iteration ?? fromIteration;
        for (let at = walkFrom; at < toIteration; at += 1) {
            walked = new Uint8Array(this.stepChain(walked).nextChainKey);
            if ((at + 1 - fromIteration) % 4096 === 0) {
                this.noteDistributionWalkRung(stateKey, fromChainKey, fromIteration, at + 1, walked);
            }
            // HB-1059 addendum 15 (fix1685): the walk
            // checkpoints abandonment (and yields)
            // every 128 steps — a coarser chunk
            // starves the abandon timer itself, so
            // the checkpoint must sit well inside
            // one timer tick of walk work. Without
            // it a far-jump walk
            // outlived the caller's bound and held
            // the peer-group chain as a zombie, so
            // the next trivial operation also
            // answered lock-timeout. The rungs
            // already recorded stay, so the retry
            // resumes instead of restarting.
            if (at % 128 === 127) {
                if (this.operationAbandoned()) {
                    // Record the abandon point as a
                    // rung: progress between 4096-step
                    // rungs would otherwise be lost,
                    // and a caller bound shorter than
                    // one rung span could never advance
                    // the walk across retries.
                    this.noteDistributionWalkRung(stateKey, fromChainKey, fromIteration, at + 1, walked);
                    throw new errors_js_1.SignalError('lock-timeout', 'distribution verification walk abandoned after the caller timed out', {
                        operation: 'distribution-walk'
                    });
                }
                if (gap > MAX_CHAIN_JUMP) {
                    await yieldToEventLoop();
                }
            }
        }
        this.noteDistributionWalkRung(stateKey, fromChainKey, fromIteration, toIteration, walked);
        let walks = this.distributionWalks.get(stateKey);
        if (walks === undefined) {
            if (this.distributionWalks.size >= MAX_DISTRIBUTION_REFUSAL_STATE_KEYS) {
                const oldest = this.distributionWalks.keys().next();
                if (!oldest.done)
                    this.distributionWalks.delete(oldest.value);
            }
            walks = new Map();
            this.distributionWalks.set(stateKey, walks);
        }
        else {
            // HB-1048 addendum 14 (fix1786): outer recency on
            // a note for a known state key, like the memo.
            this.distributionWalks.delete(stateKey);
            this.distributionWalks.set(stateKey, walks);
        }
        // HB-1048 addendum 12: a verification walk caches
        // no derived tail — hasTail says so, so a merge
        // resume never mistakes this entry for one that
        // carries the buffered window.
        walks.set(walkKey, { chainKey: new Uint8Array(walked), derivedSkipped: [], hasTail: false });
        while (walks.size > MAX_DISTRIBUTION_WALKS_PER_STATE_KEY) {
            const oldest = walks.keys().next();
            if (oldest.done)
                break;
            walks.delete(oldest.value);
        }
        return walked;
    }
    /**
     * Merge a re-delivered distribution into the stored chain it
     * names (same key id): the signing identity must match, the
     * iteration must not roll back, and the (iteration, chainKey)
     * pair must be consistent with the stored chain — the merged
     * skipped keys and eviction watermark land on `state`, ready
     * to persist. Shared by the current-chain redelivery and the
     * HB-695 addendum 8 fallback-chain promotion, so both slots
     * apply one redelivery discipline.
     */
    async mergeRedeliveredDistribution(state, existing, group, senderId) {
        // One key id, one signing identity: a different signing
        // key under the same id is a forgery attempt, not a
        // rotation — rotations carry a fresh key id.
        if (byteLengthOf(existing.signingPublicKey) !== byteLengthOf(state.signingPublicKey) ||
            !existing.signingPublicKey.every((byte, index) => byte === state.signingPublicKey[index])) {
            // HB-609 addendum 117: the stored signing key can
            // itself be the diverged side — a well-formed but
            // wrong stored key fails every genuine message's
            // signature, and the sender's genuine
            // re-distribution (the healing artefact every
            // other sender-key failure draws) was refused
            // here as a forgery, wedging the channel until a
            // rotation nobody requested. The chain keys
            // arbitrate: a distribution whose (iteration,
            // chainKey) pair steps consistently to (or from)
            // the stored chain provably belongs to this same
            // chain — forging that proof needs the chain key
            // itself — so the stored signing key is the
            // diverged field and the distribution's key heals
            // it, keeping the stored chain position, skipped
            // keys and eviction watermark. A distribution
            // that cannot prove chain consistency keeps the
            // forgery verdict below.
            const [earlier, later] = state.iteration <= existing.iteration ? [state, existing] : [existing, state];
            const healJump = later.iteration - earlier.iteration;
            // fix1344: the heal walk is memoised like the
            // same-signing-key arm's — an identical
            // inconsistent distribution is refused
            // without re-walking, and the walk itself is
            // served from the walk cache.
            const healStateKey = this.peerSenderKeyId(group, (0, exports.parsePeerId)(senderId).address);
            const healMemoKey = [
                'heal',
                state.keyId,
                state.iteration,
                Buffer.from(state.chainKey).toString('hex'),
                Buffer.from(state.signingPublicKey).toString('hex'),
                existing.iteration,
                Buffer.from(existing.chainKey).toString('hex'),
                Buffer.from(existing.signingPublicKey).toString('hex')
            ].join(':');
            if (this.distributionRefusalMemoHit(healStateKey, healMemoKey)) {
                throw new errors_js_1.SignalError('distribution-mismatch', 'group distribution reuses an existing sender key id with a different signing key', { groupId: group, senderId });
            }
            let chainConsistent = false;
            if (healJump <= MAX_DISTRIBUTION_RESYNC_STEPS) {
                const healWalkKey = ['healwalk', state.keyId, earlier.iteration, Buffer.from(earlier.chainKey).toString('hex'), later.iteration].join(':');
                const walked = await this.walkChainKeyCached(healStateKey, healWalkKey, earlier.chainKey, earlier.iteration, later.iteration);
                chainConsistent =
                    byteLengthOf(walked) === byteLengthOf(later.chainKey) &&
                        walked.every((byte, index) => byte === later.chainKey[index]);
            }
            else {
                // HB-609 addendum 149 (fix1731): past
                // the stepping budget the heal stopped
                // and memoised a forgery verdict,
                // while the same-signing-key arm
                // accepts an unverified resync past
                // the same budget on the sender's
                // authenticated 1:1 channel — and the
                // resync replaces the whole chain,
                // trusting the sender strictly more
                // than this heal, which keeps the
                // stored position and only replaces
                // the diverged signing key. Past the
                // budget the heal takes the same
                // channel trust; no refusal is
                // memoised for a proof that was never
                // run.
                chainConsistent = true;
            }
            if (chainConsistent) {
                state.iteration = existing.iteration;
                state.chainKey = new Uint8Array(existing.chainKey);
                state.skippedMessageKeys = existing.skippedMessageKeys.map((entry) => ({
                    iteration: entry.iteration,
                    messageKey: new Uint8Array(entry.messageKey)
                }));
                if (existing.skippedEvictedThrough === undefined) {
                    delete state.skippedEvictedThrough;
                }
                else {
                    state.skippedEvictedThrough = existing.skippedEvictedThrough;
                }
                if (existing.skippedEvictedRanges === undefined) {
                    delete state.skippedEvictedRanges;
                }
                else {
                    state.skippedEvictedRanges = existing.skippedEvictedRanges.map((range) => ({ from: range.from, through: range.through }));
                }
                return;
            }
            // fix1344: memoise the heal refusal so the
            // next identical redelivery is refused
            // without the walk.
            this.noteDistributionRefusal(healStateKey, healMemoKey);
            throw new errors_js_1.SignalError('distribution-mismatch', 'group distribution reuses an existing sender key id with a different signing key', { groupId: group, senderId });
        }
        // A distribution older than the stored chain is a
        // rollback: the chain only moves forward.
        if (state.iteration < existing.iteration) {
            throw new errors_js_1.SignalError('distribution-stale', 'group distribution iteration is behind the stored chain', {
                groupId: group,
                senderId,
                iteration: state.iteration
            });
        }
        // HB-751 addendum 4: the rotation arm (below) and the
        // fresh arm refuse a chain parked within one
        // chain-jump window of the iteration ceiling, but a
        // RE-DELIVERY had no such guard — a re-delivery
        // jumping the stored chain to MAX - 1 was accepted,
        // and one decrypt then walked it to MAX, locking
        // the (group, sender) chain (the next decrypt would
        // persist MAX + 1, which the state loader refuses,
        // and the genuine re-distribution is stale). A chain
        // that close to the ceiling can never advance
        // usefully, so it is refused here — before the jump
        // cap and the chain-key consistency check, which
        // would otherwise accept a well-formed park.
        if (state.iteration > MAX_KEY_ID - MAX_CHAIN_JUMP) {
            throw new errors_js_1.SignalError('invalid-distribution', 'group distribution re-delivery iteration is too close to the maximum chain iteration', { groupId: group, senderId, iteration: state.iteration });
        }
        // Same chain, iteration at or ahead: a re-delivery. Its
        // (iteration, chainKey) pair must be CONSISTENT with the
        // stored chain (HB-517 addendum 1 facet B, addendum 2,
        // HB-647): step the stored chain key forward to the
        // claimed iteration and compare. A forked chain key at
        // the same iteration, or a stale chain key under an
        // inflated iteration, does not match and is rejected —
        // accepting either would silently fork or desync the
        // receiver's chain until the next rotation.
        // HB-1048: the consistency proof runs up to the resync
        // stepping budget, not one chain-jump window. Refusing
        // a distribution more than MAX_CHAIN_JUMP ahead wedged
        // the receiver permanently: every later ciphertext
        // also jumped past the cap, and the one artefact that
        // could heal the chain — a fresh distribution at the
        // running iteration — was refused for the same jump.
        // Past the stepping budget the distribution is accepted
        // as an unverified resync: it reached this method over
        // the sender's authenticated 1:1 session (the channel
        // guarantee the rotation arm relies on), and the sender
        // could rotate to a fresh chain at any time anyway, so
        // replacing the stored chain trusts the sender no more
        // than a rotation does. The chain-jump cap itself
        // stays where it belongs: on ciphertext decryption
        // without a distribution.
        const jump = state.iteration - existing.iteration;
        if (jump > MAX_DISTRIBUTION_RESYNC_STEPS) {
            // Unverified resync: replace the stored chain.
            // Buffered skipped keys behind the new iteration
            // carry over — they belong to this same chain —
            // and the jumped-over iterations derive nothing.
            const carried = existing.skippedMessageKeys.filter((entry) => entry.iteration < state.iteration);
            // HB-627 addendum 11: eviction takes the oldest
            // iterations by counter, never shift()'s victim
            // on a list whose order this merge did not build.
            carried.sort((a, b) => a.iteration - b.iteration);
            const carriedEvicted = [];
            while (carried.length > MAX_SKIPPED_MESSAGE_KEYS) {
                const shifted = carried.shift();
                if (shifted !== undefined)
                    carriedEvicted.push(shifted.iteration);
            }
            state.skippedMessageKeys = carried;
            // HB-627 addendum 8: every iteration behind the
            // new chain position that holds no carried key
            // was discarded unused by this resync — the
            // watermark carries that verdict forward (a
            // carried slot still decrypts; the slot check
            // runs first).
            carrySkippedEvictions(state, existing);
            for (const evictedIteration of carriedEvicted) {
                noteSkippedEviction(state, evictedIteration);
            }
            // HB-1048 addendum 1: the watermark may only
            // advance over iterations evicted UNUSED, so it
            // must stay behind the oldest carried key (the
            // HB-627 addendum 18 contract both guards
            // enforce). Writing iteration - 1 here put the
            // watermark past the very keys this arm
            // retained, the save guard refused the state,
            // and every later resync re-distribution failed
            // identically — the (group, sender) chain wedged
            // until a rotation. Cap the resync watermark at
            // the oldest carried iteration minus one; with
            // no carried keys it still names every jumped
            // iteration, and a carried key at iteration 0
            // leaves nothing behind it to name.
            const oldestCarried = carried[0];
            const resyncWatermark = oldestCarried === undefined
                ? state.iteration - 1
                : Math.min(state.iteration - 1, oldestCarried.iteration - 1);
            if (resyncWatermark >= 0)
                noteSkippedEviction(state, resyncWatermark);
            // HB-627 addendum 19: the range this resync
            // actually shed starts at the old chain
            // position — iterations below it were consumed
            // or carried, never shed by this jump, so the
            // scalar cap above must not sweep them into
            // the evicted verdict.
            noteSkippedEvictionRange(state, existing.iteration, state.iteration - 1);
        }
        else {
            // HB-1048 addendum 3: a distribution already proven
            // inconsistent with this exact stored chain is
            // refused from the memo — re-walking up to
            // MAX_DISTRIBUTION_RESYNC_STEPS of HMAC steps for
            // every redelivery of the same fork burned receiver
            // CPU per stanza with no repetition bound. The
            // memo key names both chain keys and iterations,
            // so only the identical (distribution, stored
            // chain) pair is answered from the memo; any
            // advance of either side re-verifies by walking.
            const refusalStateKey = this.peerSenderKeyId(group, (0, exports.parsePeerId)(senderId).address);
            const refusalKey = [
                state.keyId,
                state.iteration,
                Buffer.from(state.chainKey).toString('hex'),
                existing.iteration,
                Buffer.from(existing.chainKey).toString('hex')
            ].join(':');
            if (this.distributionRefusalMemoHit(refusalStateKey, refusalKey)) {
                throw new errors_js_1.SignalError('distribution-mismatch', 'group distribution chain key does not match the stored chain at its claimed iteration', { groupId: group, senderId, iteration: state.iteration });
            }
            // fix1323 (HB-1048 addendum 7): the walk outcome
            // depends only on the stored chain and the
            // claimed iteration — a one-byte variant of a
            // refused fork's chain key re-ran the whole
            // walk because the refusal memo keys on the
            // claimed key. Serve the walk from the cache
            // when this (stored chain, iteration) pair was
            // already walked; the comparison below still
            // judges the distribution's own claimed key.
            const walkKey = [state.keyId, existing.iteration, Buffer.from(existing.chainKey).toString('hex'), state.iteration].join(':');
            const cachedWalk = this.distributionWalks.get(refusalStateKey)?.get(walkKey);
            let chainKey;
            let derivedSkipped;
            // HB-1048 addendum 12: only a merge-written
            // entry carries the derived tail this hit
            // would serve — a tail-less entry under this
            // key (written by a verification walk) is a
            // miss, and the resume below re-derives the
            // buffered window.
            if (cachedWalk !== undefined && cachedWalk.hasTail) {
                // HB-1048 addendum 10: refresh recency on a
                // hit (see distributionRefusalMemoHit).
                const hitWalks = this.distributionWalks.get(refusalStateKey);
                hitWalks?.delete(walkKey);
                hitWalks?.set(walkKey, cachedWalk);
                // HB-1048 addendum 14 (fix1786): outer recency too.
                if (hitWalks !== undefined) {
                    this.distributionWalks.delete(refusalStateKey);
                    this.distributionWalks.set(refusalStateKey, hitWalks);
                }
                chainKey = new Uint8Array(cachedWalk.chainKey);
                derivedSkipped = cachedWalk.derivedSkipped.map((entry) => ({ iteration: entry.iteration, messageKey: new Uint8Array(entry.messageKey) }));
            }
            else {
                // HB-1048 addendum 10: resume from the
                // furthest cached walk of this chain at
                // or below the target — its derived tail
                // rides along, and the walk derives only
                // the remainder.
                // The buffered window (the last
                // MAX_SKIPPED_MESSAGE_KEYS iterations)
                // must be fully covered by the resume
                // point's tail plus re-derivation — the
                // resume selection honours it.
                const resume = this.distributionWalkResume(refusalStateKey, existing.chainKey, existing.iteration, state.iteration, MAX_SKIPPED_MESSAGE_KEYS);
                chainKey = resume?.chainKey ?? existing.chainKey;
                derivedSkipped = resume?.derivedSkipped ?? [];
                for (let at = resume?.iteration ?? existing.iteration; at < state.iteration; at += 1) {
                    const step = this.stepChain(chainKey);
                    derivedSkipped.push({ iteration: at, messageKey: new Uint8Array(step.messageKey) });
                    // Only the newest skipped keys can still be
                    // buffered (the merge below caps at
                    // MAX_SKIPPED_MESSAGE_KEYS), so derivation
                    // retains a bounded tail instead of one entry
                    // per jumped iteration.
                    if (derivedSkipped.length > MAX_SKIPPED_MESSAGE_KEYS) {
                        derivedSkipped.shift();
                    }
                    chainKey = new Uint8Array(step.nextChainKey);
                    if ((at + 1 - existing.iteration) % 4096 === 0) {
                        this.noteDistributionWalkRung(refusalStateKey, existing.chainKey, existing.iteration, at + 1, chainKey);
                    }
                    // A long verification walk must not starve
                    // timers on a synchronous store (the HB-864
                    // addendum 1 discipline at this site).
                    // HB-1059 addendum 15 (fix1685): the
                    // same cadence checkpoints
                    // abandonment — the zombie walk held
                    // the peer-group chain past the
                    // caller's bound; the rungs recorded
                    // above stay for the retry's resume.
                    if (at % 128 === 127) {
                        if (this.operationAbandoned()) {
                            // Record the abandon point as a
                            // rung (see walkChainKeyCached):
                            // sub-rung progress must survive
                            // the abandonment or retries
                            // shorter than one rung span
                            // never advance the walk.
                            this.noteDistributionWalkRung(refusalStateKey, existing.chainKey, existing.iteration, at + 1, chainKey);
                            throw new errors_js_1.SignalError('lock-timeout', 'distribution merge walk abandoned after the caller timed out', {
                                groupId: group,
                                senderId,
                                operation: 'distribution-walk'
                            });
                        }
                        if (jump > MAX_CHAIN_JUMP) {
                            await yieldToEventLoop();
                        }
                    }
                }
                let walks = this.distributionWalks.get(refusalStateKey);
                if (walks === undefined) {
                    if (this.distributionWalks.size >= MAX_DISTRIBUTION_REFUSAL_STATE_KEYS) {
                        const oldest = this.distributionWalks.keys().next();
                        if (!oldest.done)
                            this.distributionWalks.delete(oldest.value);
                    }
                    walks = new Map();
                    this.distributionWalks.set(refusalStateKey, walks);
                }
                else {
                    // HB-1048 addendum 14 (fix1786): outer recency on
                    // a note for a known state key, like the memo.
                    this.distributionWalks.delete(refusalStateKey);
                    this.distributionWalks.set(refusalStateKey, walks);
                }
                this.noteDistributionWalkRung(refusalStateKey, existing.chainKey, existing.iteration, state.iteration, chainKey);
                walks.set(walkKey, {
                    chainKey: new Uint8Array(chainKey),
                    derivedSkipped: derivedSkipped.map((entry) => ({ iteration: entry.iteration, messageKey: new Uint8Array(entry.messageKey) })),
                    hasTail: true
                });
                while (walks.size > MAX_DISTRIBUTION_WALKS_PER_STATE_KEY) {
                    const oldest = walks.keys().next();
                    if (oldest.done)
                        break;
                    walks.delete(oldest.value);
                }
            }
            if (byteLengthOf(chainKey) !== byteLengthOf(state.chainKey) ||
                !chainKey.every((byte, index) => byte === state.chainKey[index])) {
                // HB-1048 addendum 3: memoise the refusal
                // (bounded per state key and overall,
                // oldest evicted) so the next identical
                // redelivery is refused without the walk.
                let refusals = this.distributionRefusals.get(refusalStateKey);
                if (refusals === undefined) {
                    if (this.distributionRefusals.size >= MAX_DISTRIBUTION_REFUSAL_STATE_KEYS) {
                        const oldest = this.distributionRefusals.keys().next();
                        if (!oldest.done)
                            this.distributionRefusals.delete(oldest.value);
                    }
                    refusals = new Set();
                    this.distributionRefusals.set(refusalStateKey, refusals);
                }
                else {
                    // HB-1048 addendum 14 (fix1786): outer recency on
                    // a note for a known state key, like the memo.
                    this.distributionRefusals.delete(refusalStateKey);
                    this.distributionRefusals.set(refusalStateKey, refusals);
                }
                refusals.add(refusalKey);
                while (refusals.size > MAX_DISTRIBUTION_REFUSALS_PER_STATE_KEY) {
                    const oldest = refusals.values().next();
                    if (oldest.done)
                        break;
                    refusals.delete(oldest.value);
                }
                throw new errors_js_1.SignalError('distribution-mismatch', 'group distribution chain key does not match the stored chain at its claimed iteration', { groupId: group, senderId, iteration: state.iteration });
            }
            // Accept, without losing buffered work (HB-675 and its
            // addendum 1, HB-517 addendum 1 facet A): skipped keys
            // already buffered stay valid — they derive from this
            // same chain — and the iterations this re-delivery jumps
            // over get their message keys derived and buffered too,
            // so a late arrival below the new iteration still
            // decrypts instead of reading as already consumed.
            const carried = existing.skippedMessageKeys.filter((entry) => entry.iteration < state.iteration);
            const carriedIterations = new Set(carried.map((entry) => entry.iteration));
            const merged = [...carried, ...derivedSkipped.filter((entry) => !carriedIterations.has(entry.iteration))];
            // HB-627 addendum 8: the watermark carries over
            // and advances over every key this merge drops
            // unused — including derived keys the bounded
            // tail above already shed (the jump range below
            // the retained tail's first iteration).
            carrySkippedEvictions(state, existing);
            if (jump > MAX_SKIPPED_MESSAGE_KEYS) {
                // HB-627 addendum 19: the shed range is
                // [existing.iteration, iteration - 201] —
                // the derived keys the bounded tail dropped.
                // Noting the scalar alone swept every
                // consumed iteration below the old chain
                // position into the evicted verdict.
                noteSkippedEvictionRange(state, existing.iteration, state.iteration - MAX_SKIPPED_MESSAGE_KEYS - 1);
            }
            // HB-627 addendum 11: sort by iteration before
            // evicting, so the victims are the oldest keys
            // by counter and the watermark advances over
            // exactly what was dropped.
            merged.sort((a, b) => a.iteration - b.iteration);
            while (merged.length > MAX_SKIPPED_MESSAGE_KEYS) {
                const evicted = merged.shift();
                if (evicted !== undefined)
                    noteSkippedEviction(state, evicted.iteration);
            }
            state.skippedMessageKeys = merged;
            syncSkippedEvictionScalar(state);
        }
    }
    async processGroupDistributionLocked(group, senderId, distributionMessage) {
        const sender = (0, exports.parsePeerId)(senderId);
        if (!isBytes(distributionMessage) || byteLengthOf(distributionMessage) <= 0) {
            throw new errors_js_1.SignalError('invalid-distribution', 'group distribution message must be a non-empty Uint8Array');
        }
        const state = this.decodeDistribution(distributionMessage);
        const stateKey = this.peerSenderKeyId(group, sender.address);
        // HB-695 addendum 9: peek the CURRENT slot instead of
        // asserting it — a distribution is the healing
        // artefact for a corrupt slot, and asserting inline
        // refused it with the very corruption it replaces.
        const current = await this.loadSenderKeyStatePeeked(stateKey);
        // Snapshot before ANY field is consulted (HB-1004 addendum
        // 43): the retired check, the signing-key compare, the
        // skipped-key carry and the retire-on-rotation below all
        // read the same validated values. Re-reading the stored
        // object let a changing keyId getter retire a wrong id and
        // reopen the rollback guard, and changing byte/array
        // getters escaped as raw TypeErrors.
        const existing = current.state;
        // HB-695 addendum 1: the retired check runs BEFORE the
        // stored-state branch, not only inside its rotation arm —
        // when the stored state is gone (evicted at the store cap
        // while this provider lived on) the rotation arm is never
        // reached, and a stale distribution would be saved as if it
        // were a fresh chain. The live chain's own id is exempt: it
        // is by definition not retired.
        const retiredIds = await this.retiredSenderKeyIdsFor(stateKey);
        // HB-695 addendum 9: the live-id exemption needs a
        // VALID current state to vouch for the id — a corrupt
        // slot's peeked id earns no exemption, so a retired
        // id stays stale even when the corrupt slot names it.
        if (retiredIds.includes(state.keyId) && !(existing && existing.keyId === state.keyId)) {
            throw new errors_js_1.SignalError('distribution-stale', 'group distribution uses a sender key id that was already replaced by a rotation', { groupId: group, senderId, keyId: state.keyId });
        }
        // HB-695 addendum 7: the replaced id is retired only AFTER
        // the new state is durably saved (below). Retiring first
        // persisted the retirement while the state save could
        // still fail — the stored chain stayed on the old id, the
        // middle rotation was never recorded as retired, and its
        // delayed copy was later accepted as a rotation onto the
        // abandoned chain.
        if (existing && existing.keyId === state.keyId) {
            // HB-1048 addendum 2: an unverified resync (past
            // the stepping budget) replaces the stored chain
            // on the sender-channel trust alone — a forked
            // chain key at a far iteration was accepted, the
            // genuine traffic then failed no-sender-key, and
            // the sender's genuine re-distribution was
            // refused distribution-stale against the fork:
            // the (group, sender) chain wedged until a
            // rotation. The replaced chain is therefore
            // demoted to the fallback slot (the HB-695
            // addendum 8 pattern), and a re-distribution the
            // current chain refuses as stale or mismatched
            // is tried against that fallback chain: a match
            // promotes it back, demoting the fork in turn.
            const resync = state.iteration - existing.iteration > MAX_DISTRIBUTION_RESYNC_STEPS;
            try {
                await this.mergeRedeliveredDistribution(state, existing, group, senderId);
            }
            catch (mergeError) {
                if (isSignalError(mergeError) &&
                    (mergeError.code === 'signal/distribution-stale' || mergeError.code === 'signal/distribution-mismatch')) {
                    const fallbackKey = this.previousPeerSenderKeyId(group, sender.address);
                    const fallback = await this.loadPreviousSenderKeyState(fallbackKey);
                    if (fallback.state && fallback.state.keyId === state.keyId) {
                        const promoted = this.decodeDistribution(distributionMessage);
                        // Promotion is a VERIFIED match only: past
                        // the stepping budget the merge would
                        // accept on sender-channel trust alone,
                        // and a far fork refused by the current
                        // chain would promote itself over the
                        // genuine fallback. Beyond-budget
                        // candidates keep the current chain's
                        // refusal.
                        if (promoted.iteration - fallback.state.iteration > MAX_DISTRIBUTION_RESYNC_STEPS) {
                            throw mergeError;
                        }
                        if (promoted.iteration < fallback.state.iteration) {
                            // HB-1048 addendum 6: duplicate synchronisation
                            // (addendum 5) may have stepped the demoted
                            // genuine chain forward along its own chain
                            // while the fork held the current slot, so
                            // the genuine re-distribution now arrives
                            // BEHIND the fallback position and the merge
                            // judged it a rollback. An ancestor
                            // distribution whose chain key steps
                            // exactly onto the fallback chain key is a
                            // verified match of the same chain (forging
                            // the walk needs the chain key itself): it
                            // promotes the fallback position as stored.
                            // Anything else keeps the current chain's
                            // refusal.
                            const gap = fallback.state.iteration - promoted.iteration;
                            // fix1344: the ancestor walk takes
                            // the same bounded refusal memo
                            // and walk cache as the heal arm
                            // — an identical inconsistent
                            // ancestor distribution kept the
                            // current chain's refusal only
                            // after re-walking the whole gap
                            // per redelivery.
                            const ancestorStateKey = this.peerSenderKeyId(group, sender.address);
                            const ancestorMemoKey = [
                                'ancestor',
                                promoted.keyId,
                                promoted.iteration,
                                Buffer.from(promoted.chainKey).toString('hex'),
                                Buffer.from(promoted.signingPublicKey).toString('hex'),
                                fallback.state.iteration,
                                Buffer.from(fallback.state.chainKey).toString('hex'),
                                Buffer.from(fallback.state.signingPublicKey).toString('hex')
                            ].join(':');
                            let ancestorConsistent = false;
                            // HB-609 addendum 150 (fix1732):
                            // the walk no longer demands
                            // signing identity first — a
                            // fallback whose stored signing
                            // key diverged could never
                            // promote through the snapshot
                            // re-distribution, while the
                            // merge arm healed the identical
                            // divergence. The walk itself
                            // proves the chain (forging it
                            // needs the chain key), and the
                            // promoted state already carries
                            // the distribution's signing key
                            // beside the fallback position —
                            // the heal the merge arm takes.
                            // The memo key already names
                            // both signing keys, so a refused
                            // walk stays refused per pair.
                            if (gap <= MAX_DISTRIBUTION_RESYNC_STEPS &&
                                !this.distributionRefusalMemoHit(ancestorStateKey, ancestorMemoKey)) {
                                const ancestorWalkKey = ['ancestorwalk', promoted.keyId, promoted.iteration, Buffer.from(promoted.chainKey).toString('hex'), fallback.state.iteration].join(':');
                                const walked = await this.walkChainKeyCached(ancestorStateKey, ancestorWalkKey, promoted.chainKey, promoted.iteration, fallback.state.iteration);
                                ancestorConsistent =
                                    byteLengthOf(walked) === byteLengthOf(fallback.state.chainKey) &&
                                        walked.every((byte, index) => byte === fallback.state?.chainKey[index]);
                                if (!ancestorConsistent) {
                                    this.noteDistributionRefusal(ancestorStateKey, ancestorMemoKey);
                                }
                            }
                            if (!ancestorConsistent) {
                                throw mergeError;
                            }
                            promoted.iteration = fallback.state.iteration;
                            promoted.chainKey = new Uint8Array(fallback.state.chainKey);
                            promoted.skippedMessageKeys = fallback.state.skippedMessageKeys.map((entry) => ({
                                iteration: entry.iteration,
                                messageKey: new Uint8Array(entry.messageKey)
                            }));
                            if (fallback.state.skippedEvictedThrough === undefined) {
                                delete promoted.skippedEvictedThrough;
                            }
                            else {
                                promoted.skippedEvictedThrough = fallback.state.skippedEvictedThrough;
                            }
                            if (fallback.state.skippedEvictedRanges === undefined) {
                                delete promoted.skippedEvictedRanges;
                            }
                            else {
                                promoted.skippedEvictedRanges = fallback.state.skippedEvictedRanges.map((range) => ({ from: range.from, through: range.through }));
                            }
                        }
                        else {
                            try {
                                await this.mergeRedeliveredDistribution(promoted, fallback.state, group, senderId);
                            }
                            catch {
                                throw mergeError;
                            }
                        }
                        await this.saveSenderKeyStateWrapped(stateKey, promoted);
                        // The fork this promotion displaced
                        // takes the fallback slot (retry
                        // once, then the host seam — the
                        // addendum 7 discipline); the
                        // promoted chain is already durable.
                        try {
                            await this.saveSenderKeyStateWrapped(fallbackKey, existing);
                        }
                        catch (firstError) {
                            try {
                                await this.saveSenderKeyStateWrapped(fallbackKey, existing);
                            }
                            catch {
                                this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to retain the displaced sender-key chain after a fallback promotion: ${describe(firstError)}`, { stateKey, groupId: group, senderId }));
                            }
                        }
                        await this.healRetiredSlotIfOwed(stateKey);
                        return;
                    }
                }
                throw mergeError;
            }
            if (resync) {
                // Demote before replacing, like the rotation
                // arm: the chain this resync replaces takes
                // the fallback slot first, so a failing
                // replacement save leaves both slots naming
                // live chains. The chain the demotion
                // overwrites has been replaced twice and
                // retires for good, unless it is this same
                // chain's duplicate copy.
                const fallbackKey = this.previousPeerSenderKeyId(group, sender.address);
                const overwrittenSlot = await this.loadPreviousSenderKeyState(fallbackKey);
                await this.saveSenderKeyStateWrapped(fallbackKey, existing);
                const overwritten = overwrittenSlot.state?.keyId ?? overwrittenSlot.corruptKeyId;
                if (overwritten !== undefined && overwritten !== existing.keyId) {
                    await this.retireReplacedSenderKeyId(stateKey, overwritten, group, senderId);
                }
                await this.saveSenderKeyStateWrapped(stateKey, state);
                await this.healRetiredSlotIfOwed(stateKey);
                return;
            }
            await this.saveSenderKeyStateWrapped(stateKey, state);
            // HB-695 addendum 11: a fallback copy of this same
            // chain (left by a promotion heal) must take the
            // merged state too, or it freezes at the
            // pre-merge iteration and resurrects consumed
            // keys when the current slot corrupts.
            const duplicateKey = this.previousPeerSenderKeyId(group, sender.address);
            const duplicate = await this.loadPreviousSenderKeyState(duplicateKey);
            // HB-1048 addendum 2: synchronise only a true copy
            // of this chain — a fallback slot holding the
            // genuine chain a resync fork replaced shares the
            // key id but is not a copy, and overwriting it
            // with the merged fork state would re-wedge the
            // chain.
            // HB-1048 addendum 5: a copy diverged past
            // the consistency bound advances toward the
            // merged state in bounded chunks instead of
            // staying frozen.
            const syncVerdict = duplicate.state ? await this.synchroniseSenderKeyCopy(duplicate.state, state) : 'left';
            if (syncVerdict !== 'left') {
                const syncState = syncVerdict === 'synced' ? state : duplicate.state;
                try {
                    await this.saveSenderKeyStateWrapped(duplicateKey, syncState);
                }
                catch (firstError) {
                    try {
                        await this.saveSenderKeyStateWrapped(duplicateKey, syncState);
                    }
                    catch {
                        this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to synchronise the duplicate sender-key slot after a re-delivery: ${describe(firstError)}`, { stateKey, groupId: group, senderId }));
                    }
                }
            }
            await this.healRetiredSlotIfOwed(stateKey);
            return;
        }
        // HB-695 addendum 8: a distribution whose key id is
        // neither the current chain's nor retired used to be
        // accepted as a rotation outright, retiring the current
        // chain. When the sender rotated A→B and the two
        // distributions arrived out of order (B first, a delayed
        // A behind it), A was never stored, so nothing had
        // retired it: A landed as the rotation, B was retired,
        // B ciphertexts failed no-sender-key, and B's
        // redistribution was refused distribution-stale — a
        // wedge only a further rotation could break. The
        // replaced chain is now retained in a fallback slot
        // beside the current one: decrypt tries both, a
        // distribution naming the fallback chain promotes it
        // back (the slots swap), and an id retires permanently
        // only when a second replacement pushes its chain out
        // of the fallback slot.
        const previousKey = this.previousPeerSenderKeyId(group, sender.address);
        const previous = await this.loadPreviousSenderKeyState(previousKey);
        if (previous.state && previous.state.keyId === state.keyId) {
            // HB-1048 addendum 2: an unverified resync against
            // the fallback chain replaces THAT chain on
            // channel trust alone, exactly like the current
            // arm — the pre-resync fallback chain must stay
            // in the fallback slot so the sender's genuine
            // re-distribution can still promote it back.
            // The displaced current chain is neither demoted
            // over it nor retired: its own re-distribution
            // re-enters as a rotation and heals its slot.
            const promotionResync = state.iteration - previous.state.iteration > MAX_DISTRIBUTION_RESYNC_STEPS;
            await this.mergeRedeliveredDistribution(state, previous.state, group, senderId);
            await this.saveSenderKeyStateWrapped(stateKey, state);
            // HB-695 addendum 11: with a corrupt CURRENT slot
            // there is no displaced chain to demote — but the
            // fallback must not keep its pre-promotion copy of
            // the promoted chain either. Decryption advances
            // only the CURRENT slot, so the frozen fallback
            // copy sat at the pre-consumption iteration and a
            // second CURRENT corruption resurrected it: the
            // replay decrypted a second time through the
            // stale copy. Overwrite the fallback with the
            // promoted state itself, now that the promotion
            // is durable — both slots then name the same
            // chain at the same position, and the fallback
            // copy can never speak for an iteration the
            // current slot already consumed. A failing
            // overwrite retries once and takes the host seam
            // (the addendum 7 discipline); the promoted chain
            // is already durable either way.
            if (!existing && !promotionResync) {
                try {
                    await this.saveSenderKeyStateWrapped(previousKey, state);
                }
                catch (firstError) {
                    try {
                        await this.saveSenderKeyStateWrapped(previousKey, state);
                    }
                    catch {
                        this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to synchronise the fallback sender-key slot after a promotion heal: ${describe(firstError)}`, { stateKey, groupId: group, senderId }));
                    }
                }
            }
            if (existing && !promotionResync) {
                // The swap's second half: the chain this
                // promotion displaced takes the fallback slot.
                // The promoted chain is already durable, so a
                // failing demotion retries once and then takes
                // the host seam (the addendum 7 discipline) —
                // the displaced chain's next redistribution
                // re-enters as a rotation and heals the slot.
                try {
                    await this.saveSenderKeyStateWrapped(previousKey, existing);
                }
                catch (firstError) {
                    try {
                        await this.saveSenderKeyStateWrapped(previousKey, existing);
                    }
                    catch {
                        this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to retain the displaced sender-key chain after a group distribution swap: ${describe(firstError)}`, { stateKey, groupId: group, senderId }));
                    }
                }
            }
            await this.healRetiredSlotIfOwed(stateKey);
            // HB-695 addendum 16: a promotion over a corrupt
            // CURRENT slot retires the corrupt chain's id
            // once the promoted chain is durable — the
            // corrupt slot vouched for nothing, and its id
            // left both slots with it. Leaving it unretired
            // let its delayed distribution re-enter as a
            // rotation and roll the receiver back onto the
            // abandoned chain (the corrupt-slot heal arm
            // below already retires on the same terms).
            if (!existing &&
                current.corruptKeyId !== undefined &&
                current.corruptKeyId !== state.keyId &&
                previous.state?.keyId !== current.corruptKeyId) {
                await this.retireReplacedSenderKeyId(stateKey, current.corruptKeyId, group, senderId);
            }
            return;
        }
        let overwrittenPreviousKeyId;
        if (existing) {
            // A different keyId from the same sender is a rotation
            // and replaces the chain — unless the id was already
            // retired by an earlier rotation (HB-695): key ids are
            // random and never reused, so a distribution carrying a
            // retired id is a delayed backlog copy of an abandoned
            // chain, and accepting it would roll the receiver off
            // the live chain. That is only safe because the caller
            // guarantees the channel: distributions reach this
            // method solely after decryption from the sender's
            // authenticated 1:1 session (MessagesService rejects a
            // distribution that arrives in the clear and never
            // passes it here).
            if (retiredIds.includes(state.keyId)) {
                throw new errors_js_1.SignalError('distribution-stale', 'group distribution uses a sender key id that was already replaced by a rotation', { groupId: group, senderId, keyId: state.keyId });
            }
            // HB-751 addendum: a rotation landing within one
            // chain-jump window of the iteration ceiling parks
            // the new chain at the edge of the same brick — its
            // remaining decrypts walk it to MAX, and the next
            // one would persist MAX + 1, which the state loader
            // refuses. A chain that close to the ceiling can
            // never advance usefully, so it is refused here.
            if (state.iteration > MAX_KEY_ID - MAX_CHAIN_JUMP) {
                throw new errors_js_1.SignalError('invalid-distribution', 'group distribution rotation iteration is too close to the maximum chain iteration', { groupId: group, senderId, iteration: state.iteration });
            }
            // Demote before replacing: the outgoing chain takes
            // the fallback slot first, so a failing replacement
            // save leaves both slots naming live chains and a
            // retried distribution re-runs the rotation cleanly.
            // The chain the demotion overwrites has now been
            // replaced twice — once as current, once as
            // fallback — and retires for good below.
            await this.saveSenderKeyStateWrapped(previousKey, existing);
            const overwritten = previous.state?.keyId ?? previous.corruptKeyId;
            if (overwritten !== undefined && overwritten !== existing.keyId) {
                overwrittenPreviousKeyId = overwritten;
                // HB-695 addendum 14: the demotion save just
                // overwrote the fallback chain — that chain is
                // gone from both slots NOW, so retire its id
                // immediately, not after the replacement save
                // below. Retiring only on replacement success
                // left the overwritten id unretired whenever
                // that save failed: the chain was nowhere, yet
                // its delayed distribution was later accepted
                // as a rotation onto the abandoned chain.
                await this.retireReplacedSenderKeyId(stateKey, overwritten, group, senderId);
                overwrittenPreviousKeyId = undefined;
            }
        }
        else if (current.corruptError !== undefined) {
            // HB-695 addendum 9: heal a corrupt CURRENT slot by
            // installing the incoming chain over it. The
            // corrupt slot vouches for nothing — no signing
            // identity to compare, no skipped keys to carry —
            // so the install is a fresh one under the fresh
            // ceiling guard, over the sender's authenticated
            // 1:1 channel the rotation arm already trusts.
            // Iterations below the distribution's position
            // that the corrupt slot may have buffered are
            // lost; the watermark says so, drawing
            // redistributions instead of replay strikes. The
            // peeked corrupt id retires once the replacement
            // is durable — unless the fallback slot still
            // holds that chain validly, in which case it
            // stays the retained fallback.
            if (state.iteration > MAX_KEY_ID - MAX_CHAIN_JUMP) {
                throw new errors_js_1.SignalError('invalid-distribution', 'group distribution fresh iteration is too close to the maximum chain iteration', { groupId: group, senderId, iteration: state.iteration });
            }
            if (state.iteration > 0) {
                noteSkippedEvictionRange(state, 0, state.iteration - 1);
            }
            await this.saveSenderKeyStateWrapped(stateKey, state);
            await this.healRetiredSlotIfOwed(stateKey);
            if (current.corruptKeyId !== undefined &&
                current.corruptKeyId !== state.keyId &&
                previous.state?.keyId !== current.corruptKeyId) {
                await this.retireReplacedSenderKeyId(stateKey, current.corruptKeyId, group, senderId);
            }
            return;
        }
        else {
            // HB-751 addendum 3: the rotation arm above refuses a chain
            // parked within one chain-jump window of the iteration
            // ceiling, but a FRESH distribution had no such guard — a
            // chain parked that close to the ceiling can never advance
            // usefully (its remaining decrypts walk it to MAX, and the
            // next one would persist MAX + 1, which the state loader
            // refuses), so accepting it bricks the (group, sender)
            // chain exactly like the rotation case. Legitimate senders
            // always start a fresh chain at iteration 0, so a fresh
            // distribution in this window has no legitimate origin.
            if (state.iteration > MAX_KEY_ID - MAX_CHAIN_JUMP) {
                throw new errors_js_1.SignalError('invalid-distribution', 'group distribution fresh iteration is too close to the maximum chain iteration', { groupId: group, senderId, iteration: state.iteration });
            }
            // HB-695 addendum 10: a fresh install past
            // iteration 0 (a late join, or the slot this
            // chain lived in was evicted) never held the
            // earlier keys — they are unavailable, not
            // consumed. The watermark says so, drawing the
            // receipt/redistribution verdict instead of a
            // replay strike, exactly as the corrupt-slot
            // heal arm (addendum 9) records its loss.
            if (state.iteration > 0) {
                noteSkippedEvictionRange(state, 0, state.iteration - 1);
            }
        }
        await this.saveSenderKeyStateWrapped(stateKey, state);
        await this.healRetiredSlotIfOwed(stateKey);
        if (overwrittenPreviousKeyId !== undefined) {
            await this.retireReplacedSenderKeyId(stateKey, overwrittenPreviousKeyId, group, senderId);
        }
    }
    /**
     * HB-695 addendum 15: mark a retired-id slot owed an
     * overwrite inside the 1,000-key budget every sibling
     * memo keeps, evicting the oldest mark past the cap. An
     * evicted mark loses its next heal attempt only: the
     * distribution still proceeds on the in-memory list, and
     * a later rotation's merged-list persist overwrites the
     * slot regardless of the mark.
     */
    noteRetiredSlotHealOwed(stateKey) {
        if (this.retiredSlotHealOwed.size >= 1_000 && !this.retiredSlotHealOwed.has(stateKey)) {
            const oldest = this.retiredSlotHealOwed.values().next();
            if (!oldest.done)
                this.retiredSlotHealOwed.delete(oldest.value);
        }
        this.retiredSlotHealOwed.add(stateKey);
    }
    /**
     * HB-695 addendum 12: overwrite a shape-corrupt retired-id
     * slot with the merged in-memory list, once the healing
     * distribution's state save has landed. Best-effort with
     * one retry and the host seam — the distribution itself
     * already landed, and a still-failing overwrite leaves
     * the owed mark for the next distribution to retry.
     */
    async healRetiredSlotIfOwed(stateKey) {
        if (this.operationAbandoned())
            return;
        if (!this.retiredSlotHealOwed.has(stateKey))
            return;
        let saveRetired;
        try {
            saveRetired = this.store.saveRetiredSenderKeyIds;
        }
        catch {
            return;
        }
        if (typeof saveRetired !== 'function') {
            this.retiredSlotHealOwed.delete(stateKey);
            return;
        }
        const merged = [...(this.retiredSenderKeyIds.get(stateKey) ?? [])];
        try {
            await saveRetired.call(this.store, stateKey, merged);
            this.retiredSlotHealOwed.delete(stateKey);
        }
        catch (firstError) {
            try {
                await saveRetired.call(this.store, stateKey, merged);
                this.retiredSlotHealOwed.delete(stateKey);
            }
            catch {
                this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to overwrite the corrupt retired sender-key id slot: ${describe(firstError)}`, { stateKey }));
            }
        }
    }
    /**
     * The retired sender-key ids for a state key, hydrated from
     * the store's durable slot on first use (HB-695 addendum 2).
     * Load-side shape validation mirrors the pre-key slots
     * (HB-625 addendum 3): a host store returning strings or other
     * shapes is rejected here, before the values feed a membership
     * check, and store failures surface as structured SignalErrors
     * (HB-702), never raw host errors.
     */
    async retiredSenderKeyIdsFor(stateKey) {
        if (!this.retiredHydrated.has(stateKey)) {
            // HB-1004 addendum 128: pin the capability once under
            // a guard — a throwing getter escaped raw from the
            // typeof check. Unreadable is a store failure.
            let loadRetired;
            try {
                loadRetired = this.store.loadRetiredSenderKeyIds;
            }
            catch (err) {
                throw new errors_js_1.SignalError('store-failed', `failed to load the retired sender-key ids: ${describe(err)}`, {
                    stateKey
                });
            }
            if (typeof loadRetired === 'function') {
                let raw;
                try {
                    raw = await loadRetired.call(this.store, stateKey);
                }
                catch (err) {
                    // HB-695 addendum 12: a store that answers
                    // the corrupt slot with its own corrupt
                    // verdict (a stored-text parse refusal) is
                    // the same healable shape corruption as a
                    // wrong-shaped return — proceed on the
                    // in-memory list and owe the slot an
                    // overwrite. Genuine store failures keep
                    // the store-failed verdict below.
                    const retiredCode = signalCodeOf(err);
                    if (retiredCode !== undefined && retiredCode.startsWith('signal/corrupt') && isSignalError(err)) {
                        this.noteStoreFailure(err);
                        this.noteRetiredSlotHealOwed(stateKey);
                        raw = undefined;
                    }
                    else if (retiredCode !== undefined) {
                        throw err;
                    }
                    else {
                        throw new errors_js_1.SignalError('store-failed', `failed to load the retired sender-key ids: ${describe(err)}`, {
                            stateKey
                        });
                    }
                }
                if (raw !== undefined) {
                    // HB-695 addendum 12: a shape-corrupt retired
                    // slot used to throw corrupt-sender-key-state
                    // here, at the head of every distribution —
                    // and noteRetiredSenderKeyId hydrated through
                    // this same function, so no path could ever
                    // overwrite the slot: one corrupt read
                    // wedged the (group, sender) chain forever,
                    // the rotation that revokes a departed
                    // member never landed, and the old chain kept
                    // decrypting. The slot is auxiliary
                    // classification data like the CURRENT slot
                    // addendum 9 heals: validate the whole list
                    // first, and on any shape failure proceed on
                    // the in-memory list, note the corruption on
                    // the host seam, and mark the slot owed an
                    // overwrite once the healing distribution's
                    // state save lands.
                    const validatedIds = [];
                    let shapeValid = isArrayValue(raw);
                    // HB-695 addendum 17 (fix1236): a readable
                    // array is salvaged entry by entry — valid
                    // ids survive (deduped, newest cap kept),
                    // invalid entries are dropped — instead of
                    // the whole list being discarded for one
                    // bad entry or an over-cap length, which
                    // reopened retired-chain rollback. The
                    // whole-drop heal below remains for a
                    // non-array or unreadable slot only.
                    let salvaged = false;
                    if (shapeValid) {
                        const seenRetired = new Set();
                        let examinedRetired = 0;
                        try {
                            for (const id of raw) {
                                examinedRetired += 1;
                                if (examinedRetired > MAX_RETIRED_SENDER_KEY_IDS * 64) {
                                    shapeValid = false;
                                    break;
                                }
                                if (!isIntegerInRange(id, 0, 0xffffffff)) {
                                    salvaged = true;
                                    continue;
                                }
                                if (seenRetired.has(id)) {
                                    continue;
                                }
                                seenRetired.add(id);
                                validatedIds.push(id);
                            }
                        }
                        catch {
                            shapeValid = false;
                        }
                        if (shapeValid && validatedIds.length > MAX_RETIRED_SENDER_KEY_IDS) {
                            validatedIds.splice(0, validatedIds.length - MAX_RETIRED_SENDER_KEY_IDS);
                            salvaged = true;
                        }
                    }
                    if (!shapeValid) {
                        this.noteStoreFailure(new errors_js_1.SignalError('corrupt-sender-key-state', 'the store returned an invalid retired sender-key id list; continuing on the in-memory list and overwriting the slot after the next state save', { stateKey }));
                        this.noteRetiredSlotHealOwed(stateKey);
                    }
                    else {
                        const merged = [...(this.retiredSenderKeyIds.get(stateKey) ?? [])];
                        for (const id of validatedIds) {
                            if (!merged.includes(id))
                                merged.push(id);
                        }
                        while (merged.length > MAX_RETIRED_SENDER_KEY_IDS) {
                            merged.shift();
                        }
                        this.retiredSenderKeyIds.set(stateKey, merged);
                        if (salvaged) {
                            this.noteStoreFailure(new errors_js_1.SignalError('corrupt-sender-key-state', 'the store returned a retired sender-key id list with invalid or excess entries; the valid ids were salvaged and the slot is overwritten after the next state save', { stateKey }));
                            this.noteRetiredSlotHealOwed(stateKey);
                        }
                        // HB-695 addendum 6: the hydration path grows
                        // the map by one entry per (group, sender)
                        // whose store answers the retired slot at
                        // all — even with an empty list — while the
                        // 1,000-key cap lived only on the rotation
                        // path. Apply the same cap here: evict the
                        // oldest keys past 1,000 and drop them from
                        // the hydration memo too, so a later read
                        // re-hydrates the evicted key from its
                        // durable slot instead of serving an empty
                        // in-memory list.
                        while (this.retiredSenderKeyIds.size > 1_000) {
                            let evicted = false;
                            for (const candidate of this.retiredSenderKeyIds.keys()) {
                                if (candidate === stateKey)
                                    continue;
                                this.retiredSenderKeyIds.delete(candidate);
                                this.retiredHydrated.delete(candidate);
                                evicted = true;
                                break;
                            }
                            if (!evicted)
                                break;
                        }
                    }
                }
            }
            // The state key is marked hydrated ONLY once the
            // durable slot has actually been read (HB-695
            // addendum 4): the memo used to be written before the
            // load, so one transient load failure poisoned it for
            // the provider's whole lifetime — every later call
            // skipped the hydration and consulted an in-memory
            // list that had never seen the persisted ids, and
            // the retirement guard went blind to everything a
            // previous life had recorded. A failed load now
            // leaves the key un-hydrated, so the next call
            // retries the read instead of trusting the empty
            // list.
            if (this.retiredHydrated.size >= 1_000) {
                const oldest = this.retiredHydrated.values().next();
                if (!oldest.done)
                    this.retiredHydrated.delete(oldest.value);
            }
            this.retiredHydrated.add(stateKey);
        }
        // HB-1046 addendum 11 (fix1820): refresh recency on a
        // hit, map and hydrated set alike — a hot state key
        // stayed oldest in both and the next retirement
        // evicted its list (on a slotless store, the only
        // copy of the retirement record).
        const retiredIds = this.retiredSenderKeyIds.get(stateKey);
        if (retiredIds !== undefined) {
            this.retiredSenderKeyIds.delete(stateKey);
            this.retiredSenderKeyIds.set(stateKey, retiredIds);
        }
        if (this.retiredHydrated.has(stateKey)) {
            this.retiredHydrated.delete(stateKey);
            this.retiredHydrated.add(stateKey);
        }
        return retiredIds ?? [];
    }
    /** Remember a replaced sender-key id so a stale copy of its distribution is rejected later (HB-695). */
    async noteRetiredSenderKeyId(stateKey, keyId) {
        // HB-1059 addendum 3: retiring an id whose
        // replacement state an abandoned operation never
        // persisted would retire the LIVE chain — skip the
        // retirement (in-memory list included) whole.
        if (this.operationAbandoned())
            return;
        // Hydrate first, so the persisted write below carries the
        // merged list instead of clobbering ids a previous life
        // recorded (HB-695 addendum 2).
        await this.retiredSenderKeyIdsFor(stateKey);
        // HB-1059 addendum 17 (fix1723): a second checkpoint
        // after the hydration await — abandonment landing
        // while the retired list loaded must not retire an
        // id whose replacement state the abandoned operation
        // never persisted (the entry checkpoint alone left
        // this window open).
        if (this.operationAbandoned())
            return;
        let retired = this.retiredSenderKeyIds.get(stateKey);
        if (retired === undefined) {
            if (this.retiredSenderKeyIds.size >= 1_000) {
                const oldest = this.retiredSenderKeyIds.keys().next();
                if (!oldest.done) {
                    this.retiredSenderKeyIds.delete(oldest.value);
                    // HB-695 addendum 5: the evicted key must leave the
                    // hydration memo too. While the memo kept it, the
                    // next read served the (now empty) in-memory list
                    // instead of re-reading the durable slot, so the
                    // ids a previous life had retired were forgotten
                    // and a stale distribution was accepted as a
                    // rotation, rolling the chain back.
                    this.retiredHydrated.delete(oldest.value);
                }
            }
            retired = [];
            this.retiredSenderKeyIds.set(stateKey, retired);
        }
        // HB-1059 addendum 17 (fix1723): capture the
        // pre-retirement list before mutating it — the
        // abandon rollback below restores exactly this.
        const priorRetired = [...retired];
        if (!retired.includes(keyId)) {
            retired.push(keyId);
            while (retired.length > MAX_RETIRED_SENDER_KEY_IDS) {
                retired.shift();
            }
        }
        const saveRetiredSlot = this.store.saveRetiredSenderKeyIds;
        if (typeof saveRetiredSlot === 'function') {
            // HB-1059 addendum 17 (fix1723): register the
            // abandon rollback before the persist, mirroring
            // saveSenderKeyStateWrapped. A retired-list
            // persist already in flight when abandonment
            // lands used to stick while the state saves
            // around it rolled back — the fallback chain
            // the rollback revived stayed retired forever,
            // its resync distribution refused
            // distribution-stale, slot and retired list
            // naming one chain alive and retired at once.
            // The rollback restores the prior list in
            // memory and in the durable slot, so the pair
            // agrees again.
            this.chainContext.getStore()?.abandonRollbacks.push(async () => {
                this.retiredSenderKeyIds.set(stateKey, [...priorRetired]);
                await saveRetiredSlot.call(this.store, stateKey, [...priorRetired]);
                this.retiredSlotHealOwed.delete(stateKey);
            });
            try {
                await saveRetiredSlot.call(this.store, stateKey, [...retired]);
                // The merged-list persist above is itself the
                // HB-695 addendum 12 slot overwrite.
                this.retiredSlotHealOwed.delete(stateKey);
            }
            catch (err) {
                if (isSignalError(err))
                    throw err;
                throw new errors_js_1.SignalError('store-failed', `failed to persist the retired sender-key ids: ${describe(err)}`, {
                    stateKey
                });
            }
        }
    }
    /** Merge one tombstone into an address map: counters only advance, whole-chain only widens. */
    mergePruneTombstone(into, tombstone) {
        const existing = into.get(tombstone.chainId);
        into.delete(tombstone.chainId);
        // HB-627 addendum 20: ranges union like the scalar
        // max — a legacy side without ranges stands for
        // its whole scalar span, so merging never narrows
        // a verdict either side recorded.
        const rangesOf = (entry) => entry === undefined ? undefined : (entry.evictedRanges ?? (0, signal_store_js_1.legacyEvictedRanges)(entry.evictedThrough));
        const existingRanges = rangesOf(existing);
        const incomingRanges = rangesOf(tombstone);
        const mergedRanges = existingRanges === undefined && incomingRanges === undefined
            ? undefined
            : (0, signal_store_js_1.mergeEvictedRanges)([...(existingRanges ?? []), ...(incomingRanges ?? [])]);
        into.set(tombstone.chainId, {
            chainId: tombstone.chainId,
            evictedThrough: Math.max(existing?.evictedThrough ?? -1, tombstone.evictedThrough),
            wholeChain: (existing?.wholeChain ?? false) || tombstone.wholeChain,
            ...(mergedRanges !== undefined ? { evictedRanges: mergedRanges } : {})
        });
        while (into.size > MAX_PRUNE_TOMBSTONES_PER_ADDRESS) {
            const oldest = into.keys().next();
            if (oldest.done)
                break;
            into.delete(oldest.value);
        }
    }
    /** The tombstone map for an address, creating it inside the overall address budget. */
    tombstoneMapFor(address) {
        let map = this.sessionPruneTombstones.get(address);
        if (map === undefined) {
            if (this.sessionPruneTombstones.size >= 1_000) {
                // HB-627 addendum 35 (fix1729): the
                // victim was simply the oldest map —
                // when its persist was still waiting
                // on the hydration load, the eviction
                // discarded tombstones that had not
                // landed durable yet, and the write
                // woke to a missing map and gave up
                // silently. A map with an in-flight
                // persist is never the victim; when
                // every map is mid-persist the cap
                // yields transiently (bounded by the
                // in-flight persists, each tied to a
                // running operation) instead of
                // discarding unlanded tombstones.
                for (const candidate of this.sessionPruneTombstones.keys()) {
                    if (!this.tombstonePersists.has(candidate)) {
                        this.sessionPruneTombstones.delete(candidate);
                        this.tombstonesHydrated.delete(candidate);
                        break;
                    }
                }
            }
            map = new Map();
            this.sessionPruneTombstones.set(address, map);
        }
        else {
            // fix1346 (HB-1046 addendum 7): a hit refreshes
            // recency — FIFO eviction used to drop a hot
            // address's tombstones (on a slotless store,
            // the only copy) while one-off empty maps
            // held their budget slots.
            this.sessionPruneTombstones.delete(address);
            this.sessionPruneTombstones.set(address, map);
        }
        return map;
    }
    /**
     * fix1346: the tombstone map for an address WITHOUT
     * creating one — a read for an address with no
     * tombstones must not spend an address-budget slot
     * (an empty map created by a single decrypt pushed a
     * hot address's real tombstones out of the budget).
     * A hit still refreshes recency: the read is a use.
     */
    tombstoneMapPeek(address) {
        const map = this.sessionPruneTombstones.get(address);
        if (map !== undefined) {
            this.sessionPruneTombstones.delete(address);
            this.sessionPruneTombstones.set(address, map);
        }
        return map;
    }
    /**
     * HB-627 addendum 9: record what a record prune evicted. The
     * in-memory merge is synchronous (the next decrypt's
     * pre-check consults it); persistence through the store's
     * optional slot is best-effort behind it — a failing slot
     * surfaces on the host seam, never into the session save
     * that reported the evictions.
     */
    noteSessionPruneEvictions(address, evictions) {
        const map = this.tombstoneMapFor(address);
        for (const eviction of evictions) {
            this.mergePruneTombstone(map, eviction);
        }
        void this.persistSessionPruneTombstones(address).catch(() => undefined);
    }
    persistSessionPruneTombstones(address) {
        // HB-1059 addendum 2: coalesce per address. The first
        // note starts the write; notes landing while it runs
        // only set the dirty flag, and the loop writes once
        // more with the then-current map — at most two writes
        // per burst, however many evictions the burst carried.
        // Each write snapshots the map when its turn runs
        // (HB-627 addendum 10), so no write overwrites a newer
        // list with an older snapshot. The returned promise
        // never rejects: a failing slot is reported on the
        // host seam inside the write.
        const existing = this.tombstonePersists.get(address);
        if (existing !== undefined) {
            existing.dirty = true;
            return existing.running;
        }
        // HB-627 addendum 37 (fix1785): bound the in-flight
        // persists themselves. A hung store slot kept every
        // fire-and-forget persist (resetPeer completes while
        // its persist hangs) in this map forever, and each
        // hung entry also pinned its tombstone map against
        // the address cap — all three collections grew
        // without bound. Past the address budget the new
        // persist is skipped with a seam; the map stays
        // in-memory and evictable.
        if (this.tombstonePersists.size >= 1_000) {
            this.noteStoreFailure(new errors_js_1.SignalError('store-failed', 'session prune tombstone persist skipped: too many in-flight persists', {
                address
            }));
            return Promise.resolve();
        }
        const entry = {
            dirty: false,
            running: Promise.resolve()
        };
        entry.running = (async () => {
            do {
                entry.dirty = false;
                await this.writeSessionPruneTombstones(address);
            } while (entry.dirty);
        })();
        this.tombstonePersists.set(address, entry);
        void entry.running.then(() => {
            if (this.tombstonePersists.get(address) === entry) {
                this.tombstonePersists.delete(address);
            }
        });
        return entry.running;
    }
    async writeSessionPruneTombstones(address) {
        let saveSlot;
        try {
            saveSlot = this.store.saveSessionPruneTombstones;
        }
        catch {
            return;
        }
        if (typeof saveSlot !== 'function')
            return;
        // HB-627 addendum 13: hydrate before the first persist
        // for an address. The write replaces the durable list
        // wholesale, so persisting a map that never read the
        // durable slot clobbered a previous life's tombstones
        // whenever the first post-restart operation was an
        // encrypt-side prune instead of a decrypt. Hydration
        // merges the durable entries into the map first; when
        // the load itself failed (the address stays
        // un-hydrated) the write is skipped entirely — a
        // transient read failure must not become a durable
        // overwrite.
        await this.sessionPruneTombstonesFor(address);
        if (!this.tombstonesHydrated.has(address))
            return;
        const map = this.sessionPruneTombstones.get(address);
        if (map === undefined) {
            // HB-627 addendum 35 (fix1729): the map
            // vanished between the note and this write
            // (cap eviction) — the noted tombstones
            // never landed. That loss seams instead of
            // returning silently.
            this.noteStoreFailure(new errors_js_1.SignalError('store-failed', 'session prune tombstones were evicted before their persist landed', {
                address
            }));
            return;
        }
        try {
            await saveSlot.call(this.store, address, [...map.values()]);
        }
        catch (err) {
            this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to persist the session prune tombstones: ${describe(err)}`, {
                address
            }));
        }
    }
    /**
     * HB-627 addendum 9: the tombstones for an address, hydrated
     * from the store's durable slot on first use (the HB-695
     * pattern). A failed load leaves the address un-hydrated so
     * the next call retries; the in-memory map answers meanwhile.
     */
    async sessionPruneTombstonesFor(address) {
        if (!this.tombstonesHydrated.has(address)) {
            let loadSlot;
            try {
                loadSlot = this.store.loadSessionPruneTombstones;
            }
            catch (slotError) {
                this.noteTombstoneLoadFailure(address, slotError);
                return this.tombstoneMapPeek(address) ?? new Map();
            }
            if (typeof loadSlot === 'function') {
                let raw;
                try {
                    raw = await loadSlot.call(this.store, address);
                }
                catch (loadError) {
                    // HB-627 addendum 36 (fix1734): one
                    // transient load failure flipped the
                    // verdict with no retry — the sibling
                    // snapshotSession discipline retries
                    // once before degrading. A recovered
                    // load hydrates normally; a
                    // still-failing one seams (addendum
                    // 34) and leaves the address
                    // un-hydrated for the next call.
                    try {
                        raw = await loadSlot.call(this.store, address);
                    }
                    catch {
                        this.noteTombstoneLoadFailure(address, loadError);
                        return this.tombstoneMapPeek(address) ?? new Map();
                    }
                }
                if (raw !== undefined) {
                    // HB-627 addendum 14: a shape-corrupt list is
                    // auxiliary classification data gone bad,
                    // not session corruption. Throwing
                    // corrupt-session here made every decrypt
                    // for the address take the reset path —
                    // destroying a healthy session and pin to
                    // heal a slot whose only job is telling
                    // pruned keys from replays — while a slot
                    // that THREW degraded silently. Validate
                    // the whole list first; on any shape
                    // failure, note it on the host seam, mark
                    // the address hydrated on the in-memory
                    // map, and let the persist below overwrite
                    // the corrupt slot with the merged list
                    // (the HB-695 addendum 9/12 heal pattern).
                    const validated = [];
                    let shapeValid = isArrayValue(raw);
                    // HB-627 addendum 31: one corrupt entry (or a
                    // list past the examined cap) used to drop
                    // the whole validated list, and the heal
                    // persist then overwrote the durable slot
                    // without the valid tombstones — a late
                    // message on a pruned chain read as a replay
                    // instead of a corrupt skipped key, and the
                    // message was lost. Salvage per entry: a
                    // bad entry drops alone, the examined cap
                    // stops the walk, and the merge below caps
                    // the result at 64. Whole-drop remains only
                    // for a slot that is not a readable array.
                    let droppedEntries = false;
                    if (shapeValid) {
                        let examined = 0;
                        try {
                            for (const entry of raw) {
                                examined += 1;
                                if (examined > MAX_PRUNE_TOMBSTONES_PER_ADDRESS * 64) {
                                    droppedEntries = true;
                                    break;
                                }
                                // fix2389 (HB-627 addendum 43): a lawful tombstone
                                // entry beside a definitive field is a classification
                                // record the store declared failed — it drops like the
                                // error-only entry, seam and heal included, instead of
                                // hydrating as a lawful prune verdict.
                                if (hasDefinitiveRefusalFields(entry) ||
                                    !isRecord(entry) ||
                                    typeof entry['chainId'] !== 'string' ||
                                    entry['chainId'].length === 0 ||
                                    entry['chainId'].length > 256 ||
                                    !isIntegerInRange(entry['evictedThrough'], 0, MAX_WIRE_COUNTER) ||
                                    typeof entry['wholeChain'] !== 'boolean') {
                                    droppedEntries = true;
                                    continue;
                                }
                                // HB-627 addendum 17: the chainId is a
                                // receiving chain's ratchet public
                                // key, looked up by its canonical
                                // base64 spelling — a non-canonical
                                // spelling names a slot no lookup
                                // can reach and only eats budget.
                                const chainId = entry['chainId'];
                                const chainKeyBytes = Buffer.from(chainId, 'base64');
                                if (chainKeyBytes.toString('base64') !== chainId || !isPublicKey(new Uint8Array(chainKeyBytes))) {
                                    droppedEntries = true;
                                    continue;
                                }
                                // HB-627 addendum 20: recorded
                                // ranges validate like the rest
                                // of the shape — bounded,
                                // integer, sorted, and never
                                // past the scalar they refine.
                                let evictedRanges;
                                const rangesRaw = entry['evictedRanges'];
                                if (rangesRaw !== undefined) {
                                    // fix2389 (HB-627 addendum 43): the ranges array and
                                    // each range entry take the same judgement — a
                                    // definitive eviction record proves no counter was shed.
                                    if (!isArrayValue(rangesRaw) || hasDefinitiveRefusalFields(rangesRaw)) {
                                        droppedEntries = true;
                                        continue;
                                    }
                                    evictedRanges = [];
                                    let previousThrough = -1;
                                    let rangesValid = true;
                                    // HB-982 addendum 155: count while
                                    // iterating — the length check alone
                                    // let a hostile iterator yield past
                                    // the cap unbounded.
                                    for (const rangeEntry of rangesRaw) {
                                        if (evictedRanges.length >= signal_store_js_1.MAX_EVICTED_RANGES) {
                                            rangesValid = false;
                                            break;
                                        }
                                        if (hasDefinitiveRefusalFields(rangeEntry) ||
                                            !isRecord(rangeEntry) ||
                                            !isIntegerInRange(rangeEntry['from'], 0, MAX_WIRE_COUNTER) ||
                                            !isIntegerInRange(rangeEntry['through'], 0, MAX_WIRE_COUNTER) ||
                                            rangeEntry['from'] > rangeEntry['through'] ||
                                            rangeEntry['through'] > entry['evictedThrough'] ||
                                            rangeEntry['from'] <= previousThrough) {
                                            rangesValid = false;
                                            break;
                                        }
                                        previousThrough = rangeEntry['through'];
                                        evictedRanges.push({ from: rangeEntry['from'], through: rangeEntry['through'] });
                                    }
                                    // HB-627 addendum 26: a partial
                                    // prune's ranges must reach its
                                    // watermark, or classification by
                                    // range membership answers replay
                                    // for counters the watermark says
                                    // were pruned unused.
                                    if (rangesValid &&
                                        !(0, signal_store_js_1.tombstoneEvictionCoherent)(evictedRanges, entry['evictedThrough'], entry['wholeChain'])) {
                                        rangesValid = false;
                                    }
                                    if (!rangesValid) {
                                        droppedEntries = true;
                                        continue;
                                    }
                                }
                                validated.push({
                                    chainId,
                                    evictedThrough: entry['evictedThrough'],
                                    wholeChain: entry['wholeChain'],
                                    ...(evictedRanges !== undefined ? { evictedRanges } : {})
                                });
                            }
                        }
                        catch {
                            // The walk itself became unreadable:
                            // keep the entries already validated
                            // and drop the unreadable remainder.
                            droppedEntries = true;
                        }
                    }
                    if (shapeValid) {
                        // fix1346: an address whose slot
                        // held no tombstones gets no map —
                        // the hydrated mark is its
                        // negative cache, on its own
                        // budget. A map is created only
                        // when tombstones land (or a
                        // dropped entry owes the slot a
                        // heal overwrite).
                        if (validated.length === 0 && !droppedEntries) {
                            this.markTombstonesHydrated(address);
                            return this.tombstoneMapPeek(address) ?? new Map();
                        }
                        const map = this.tombstoneMapFor(address);
                        for (const tombstone of validated) {
                            this.mergePruneTombstone(map, tombstone);
                        }
                        if (droppedEntries) {
                            this.noteStoreFailure(new errors_js_1.SignalError('corrupt-session', 'the store returned invalid session prune tombstone entries; salvaging the valid entries and overwriting the slot', { address }));
                            this.markTombstonesHydrated(address);
                            void this.persistSessionPruneTombstones(address).catch(() => undefined);
                            return map;
                        }
                    }
                    else {
                        this.noteStoreFailure(new errors_js_1.SignalError('corrupt-session', 'the store returned an invalid session prune tombstone list; continuing on the in-memory tombstones and overwriting the slot', { address }));
                        this.markTombstonesHydrated(address);
                        void this.persistSessionPruneTombstones(address).catch(() => undefined);
                        return this.tombstoneMapFor(address);
                    }
                }
            }
            this.markTombstonesHydrated(address);
        }
        return this.tombstoneMapPeek(address) ?? new Map();
    }
    /** Mark an address's tombstones hydrated, keeping the memo bounded like the retired-id memo. */
    markTombstonesHydrated(address) {
        if (this.tombstonesHydrated.size >= 1_000 && !this.tombstonesHydrated.has(address)) {
            const oldest = this.tombstonesHydrated.values().next();
            if (!oldest.done)
                this.tombstonesHydrated.delete(oldest.value);
        }
        this.tombstonesHydrated.add(address);
        // HB-627 addendum 34 (fix1720): hydration succeeded —
        // the load-failure episode for this address is over.
        this.tombstoneLoadFailuresNoted.delete(address);
    }
    /**
     * HB-627 addendum 34 (fix1720): surface a tombstone slot
     * load failure on the host seam, once per address per
     * failure episode. The shape-corrupt facet of this slot
     * already seams and heals (addenda 14/31), but a load
     * that THREW degraded silently: the address stayed
     * un-hydrated, classification answered from an empty
     * map, and a never-delivered pruned-chain message read
     * as replayed-message — acked silently by the message
     * layer — instead of the receipt-drawing
     * corrupt-skipped-key, for as long as the store fault
     * lasted, with no trace anywhere. Classification and
     * the per-decrypt hydration retry are unchanged; only
     * the silence is gone.
     */
    noteTombstoneLoadFailure(address, error) {
        // HB-627 addendum 36 (fix1734): the addendum 34
        // seam body was dead code behind an unconditional
        // return — the silence addendum 34 claimed to
        // remove was still there. The seam notes again.
        if (this.tombstoneLoadFailuresNoted.has(address)) {
            // HB-627 addendum 38 (fix1821): refresh recency on a
            // hit — FIFO eviction re-seamed the same failure
            // episode after 1,000 other failing addresses.
            this.tombstoneLoadFailuresNoted.delete(address);
            this.tombstoneLoadFailuresNoted.add(address);
            return;
        }
        if (this.tombstoneLoadFailuresNoted.size >= 1_000) {
            const oldest = this.tombstoneLoadFailuresNoted.values().next();
            if (!oldest.done && oldest.value !== undefined)
                this.tombstoneLoadFailuresNoted.delete(oldest.value);
        }
        this.tombstoneLoadFailuresNoted.add(address);
        this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to load the session prune tombstones: ${describe(error)}`, {
            address
        }));
    }
    /** One sender-key chain step: message key for the current position, then advance. */
    stepChain(chainKey) {
        const key = Buffer.from(chainKey);
        return {
            messageKey: engine_api_js_1.engine.crypto.calculateMAC(key, Buffer.from([0x01])),
            nextChainKey: engine_api_js_1.engine.crypto.calculateMAC(key, Buffer.from([0x02]))
        };
    }
    messageKeysFor(messageKey) {
        const derived = engine_api_js_1.engine.crypto.deriveSecrets(messageKey, Buffer.alloc(32), Buffer.from('WhisperMessageKeys'));
        const cipherKey = derived[0];
        const ivSource = derived[2];
        if (!cipherKey || !ivSource) {
            throw new errors_js_1.SignalError('group-crypto-failed', 'engine key derivation returned an incomplete result');
        }
        return { cipherKey, iv: Buffer.from(ivSource.subarray(0, 16)) };
    }
    async encryptForGroup(groupId, plaintext) {
        const group = validateGroupId(groupId);
        const snapshot = validatePlaintext(plaintext, 'encryptForGroup');
        return this.serializeOp(`own-group:${group}`, () => this.encryptForGroupLocked(group, snapshot));
    }
    async encryptForGroupLocked(group, plaintext) {
        const data = validatePlaintext(plaintext, 'encryptForGroup');
        const stateKey = this.ownSenderKeyId(group);
        const loaded = await this.loadSenderKeyStateWrapped(stateKey);
        // The guard returns a one-read copy (HB-559, HB-1004
        // addendum 43): the chain advance below mutates the copy,
        // never a live-reference store object, and no field is
        // re-read from the stored object after validation.
        const state = loaded ? assertSenderKeyState(loaded, stateKey) : undefined;
        if (!state || !state.signingPrivateKey) {
            throw new errors_js_1.SignalError('no-sender-key', 'encryptForGroup: no sender-key state exists for this group; call createGroupSession first', { groupId: group });
        }
        // HB-751 addendum 2: a chain parked AT the iteration ceiling
        // passes the load assertion (which allows MAX), but this
        // encrypt would persist MAX + 1 — a value the loader refuses
        // forever after, bricking the chain with no in-API recovery
        // (createGroupSession loads through the same assertion).
        // Refuse the encrypt instead of persisting the brick; the
        // envelope for iteration MAX would be refused by every
        // receiver's distribution/message bounds anyway.
        if (state.iteration >= MAX_KEY_ID) {
            throw new errors_js_1.SignalError('corrupt-sender-key-state', 'encryptForGroup: the sender-key chain is parked at the maximum iteration and cannot advance', { groupId: group, iteration: state.iteration });
        }
        // HB-1059 addendum 14 (fix1684): snapshot the
        // pre-encrypt state and register its abandon
        // rollback before the advance persists, like
        // the group decrypt (addendum 7). The
        // checkpoint below only refuses a save STARTED
        // after abandonment; a save already in flight
        // when the caller's wait expired landed with
        // the iteration advanced while the envelope
        // was discarded by the race — one sender-key
        // iteration burned per timed-out encrypt,
        // until receivers refuse the chain as too far
        // ahead. The rollback restores the snapshot
        // on this operation's chain before the next
        // operation reads the slot, so the retry
        // re-derives the same iteration.
        const preEncryptSnapshot = {
            keyId: state.keyId,
            iteration: state.iteration,
            chainKey: new Uint8Array(state.chainKey),
            signingPublicKey: new Uint8Array(state.signingPublicKey),
            ...(state.signingPrivateKey === undefined ? {} : { signingPrivateKey: new Uint8Array(state.signingPrivateKey) }),
            skippedMessageKeys: state.skippedMessageKeys.map((entry) => ({
                iteration: entry.iteration,
                messageKey: new Uint8Array(entry.messageKey)
            })),
            ...(state.skippedEvictedThrough === undefined ? {} : { skippedEvictedThrough: state.skippedEvictedThrough }),
            ...(state.skippedEvictedRanges === undefined
                ? {}
                : { skippedEvictedRanges: state.skippedEvictedRanges.map((range) => ({ from: range.from, through: range.through })) }),
            ...(state.distributionMessage === undefined ? {} : { distributionMessage: new Uint8Array(state.distributionMessage) })
        };
        this.chainContext.getStore()?.abandonRollbacks.push(async () => {
            await this.store.saveSenderKeyState(stateKey, preEncryptSnapshot);
        });
        try {
            const iteration = state.iteration;
            const { messageKey, nextChainKey } = this.stepChain(state.chainKey);
            const { cipherKey, iv } = this.messageKeysFor(messageKey);
            const ciphertext = engine_api_js_1.engine.crypto.encrypt(cipherKey, Buffer.from(data), iv);
            const header = Buffer.alloc(8);
            header.writeUInt32BE(state.keyId, 0);
            header.writeUInt32BE(iteration, 4);
            const signature = engine_api_js_1.engine.curve.calculateSignature(Buffer.from(state.signingPrivateKey), Buffer.concat([header, ciphertext]));
            state.chainKey = new Uint8Array(nextChainKey);
            state.iteration = iteration + 1;
            // HB-660 addendum 10: the persist is classified like
            // every other sender-key save (mint, distribution) —
            // a store failure here is signal/store-failed, not
            // the group-encrypt-failed the catch below reports
            // for a genuine encryption failure, so the host can
            // tell a transient store fault from a broken chain.
            // The envelope is still withheld: the advanced state
            // never landed, and a retry re-derives this same
            // iteration from the stored chain.
            // HB-1059 addendum 3: an abandoned group encrypt
            // persists no advance — its envelope is discarded
            // with the settled race, and the retry re-derives
            // this same iteration from the stored chain.
            if (!this.operationAbandoned()) {
                try {
                    await this.store.saveSenderKeyState(stateKey, state);
                }
                catch (err) {
                    if (isSignalError(err))
                        throw err;
                    throw new errors_js_1.SignalError('store-failed', `failed to persist the sender-key state: ${describe(err)}`, { stateKey });
                }
            }
            const envelope = {
                v: 1,
                keyId: state.keyId,
                iteration,
                ciphertext: encodeBase64(ciphertext),
                signature: encodeBase64(signature)
            };
            return new TextEncoder().encode(JSON.stringify(envelope));
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('group-encrypt-failed', `failed to encrypt for group: ${describe(err)}`, {
                groupId: group
            });
        }
    }
    decodeGroupMessage(body) {
        const fail = invalidGroupCiphertext;
        let parsed;
        try {
            parsed = JSON.parse(new TextDecoder().decode(body));
        }
        catch {
            fail('not valid group ciphertext data');
        }
        if (!isRecord(parsed) || parsed['v'] !== 1)
            fail('unsupported shape or version');
        const record = parsed;
        // HB-982 addendum 39: the envelope is a fixed five-field
        // shape (the distribution decode's addendum 23 discipline
        // for the message envelope) — an unknown field is refused
        // instead of ignored, and the JSON overhead around the
        // declared ciphertext/signature is capped, so a peer
        // cannot pad a valid envelope with megabytes of inert
        // text that every receiver copies and parses whole.
        for (const key of Object.keys(record)) {
            if (key !== 'v' && key !== 'keyId' && key !== 'iteration' && key !== 'ciphertext' && key !== 'signature') {
                fail('envelope carries an unknown field');
            }
        }
        if (!isIntegerInRange(record['keyId'], 0, 0xffffffff))
            fail('keyId is out of range');
        // HB-751: same bound as the distribution decode — an
        // envelope at MAX_KEY_ID would advance the stored chain to
        // MAX + 1, which the state loader refuses forever after.
        if (!isIntegerInRange(record['iteration'], 0, MAX_KEY_ID - 1))
            fail('iteration is out of range');
        const ciphertextField = record['ciphertext'];
        const signatureField = record['signature'];
        if (typeof ciphertextField !== 'string' || !BASE64_PATTERN.test(ciphertextField))
            fail('ciphertext is not base64');
        // HB-982 addendum 7: 64 bytes encode to at most 88 chars —
        // cap before the regex scan and decode allocation.
        if (typeof signatureField !== 'string' || signatureField.length > 88 || !BASE64_PATTERN.test(signatureField)) {
            fail('signature exceeds the maximum encoded length for 64 bytes');
        }
        // HB-982 addendum 39 (continued): bound the structural
        // overhead — everything in the body that is not the two
        // base64 payloads is field names, punctuation and the two
        // small integers, a few dozen bytes in a genuine envelope.
        if (byteLengthOf(body) - ciphertextField.length - signatureField.length > 1024) {
            fail('envelope overhead exceeds the maximum for its declared ciphertext');
        }
        const ciphertext = new Uint8Array(Buffer.from(ciphertextField, 'base64'));
        const signature = new Uint8Array(Buffer.from(signatureField, 'base64'));
        // HB-636 addendum 27: both payloads must be canonical
        // base64 (the distribution decode's addendum 25 rule) —
        // a padding-bit variant decoded to the same bytes and
        // decrypted, giving one envelope two accepted spellings.
        if (encodeBase64(ciphertext) !== ciphertextField)
            fail('ciphertext is not canonical base64');
        if (encodeBase64(signature) !== signatureField)
            fail('signature is not canonical base64');
        if (byteLengthOf(ciphertext) <= 0)
            fail('ciphertext is empty');
        if (byteLengthOf(signature) !== 64)
            fail('signature must be 64 bytes');
        return {
            keyId: record['keyId'],
            iteration: record['iteration'],
            ciphertext,
            signature
        };
    }
    async decryptFromGroup(groupId, senderId, body) {
        const group = validateGroupId(groupId);
        const sender = (0, exports.parsePeerId)(senderId);
        // HB-1004 addendum 48: validate + copy synchronously at
        // the call boundary, before queueing (see decryptFromPeer).
        const snapshot = validateCiphertextBody(body, 'decryptFromGroup');
        return this.serializeOp(`peer-group:${group}:${sender.address}`, () => this.decryptFromGroupLocked(group, senderId, snapshot));
    }
    async decryptFromGroupLocked(group, senderId, body) {
        const sender = (0, exports.parsePeerId)(senderId);
        const data = validateCiphertextBody(body, 'decryptFromGroup');
        const envelope = this.decodeGroupMessage(data);
        const stateKey = this.peerSenderKeyId(group, sender.address);
        // HB-695 addendum 9: peek the CURRENT slot — asserting
        // it inline threw the corrupt verdict before the
        // fallback chain was ever consulted, so a corrupt
        // CURRENT slot wedged even the traffic the retained
        // fallback could still decrypt.
        const current = await this.loadSenderKeyStatePeeked(stateKey);
        const validated = current.state;
        const previousKey = this.previousPeerSenderKeyId(group, sender.address);
        if (validated && envelope.keyId === validated.keyId) {
            // HB-1048 addendum 6: a same-keyId fork resync
            // demotes the genuine chain to the fallback
            // slot (addendum 2), but the decrypt path only
            // consulted that slot when the current slot was
            // absent, corrupt, or named another keyId — so
            // genuine traffic under the fork's keyId failed
            // against the fork chain and acked away while
            // the chain that could open it sat retained.
            // On a verdict another chain could heal, try
            // the fallback slot too; its success promotes
            // it exactly like the distribution heal, and
            // failure on both keeps the current verdict.
            const pristineCurrent = {
                keyId: validated.keyId,
                iteration: validated.iteration,
                chainKey: new Uint8Array(validated.chainKey),
                signingPublicKey: new Uint8Array(validated.signingPublicKey),
                ...(validated.signingPrivateKey === undefined ? {} : { signingPrivateKey: new Uint8Array(validated.signingPrivateKey) }),
                skippedMessageKeys: validated.skippedMessageKeys.map((entry) => ({
                    iteration: entry.iteration,
                    messageKey: new Uint8Array(entry.messageKey)
                })),
                ...(validated.skippedEvictedThrough === undefined ? {} : { skippedEvictedThrough: validated.skippedEvictedThrough }),
                ...(validated.skippedEvictedRanges === undefined
                    ? {}
                    : { skippedEvictedRanges: validated.skippedEvictedRanges.map((range) => ({ from: range.from, through: range.through })) }),
                ...(validated.distributionMessage === undefined ? {} : { distributionMessage: new Uint8Array(validated.distributionMessage) })
            };
            try {
                return await this.decryptWithSenderKeyState(validated, stateKey, previousKey, envelope, group, senderId);
            }
            catch (currentErr) {
                const code = currentErr instanceof errors_js_1.SignalError ? currentErr.code : undefined;
                if (code !== 'signal/no-sender-key' && code !== 'signal/replayed-message' && code !== 'signal/invalid-ciphertext' && code !== 'signal/corrupt-skipped-key') {
                    throw currentErr;
                }
                const fallback = await this.loadPreviousSenderKeyState(previousKey);
                // HB-1048 addendum 13 (fix1728): the
                // copy gate takes the full-gap proof —
                // the bounded check read a true copy
                // lagging past one chain-jump window
                // as "not a copy" and let it resurrect
                // a consumed iteration.
                if (!fallback.state || envelope.keyId !== fallback.state.keyId || (await this.senderKeyChainsProvenSameChain(fallback.state, pristineCurrent))) {
                    throw currentErr;
                }
                const fallbackState = fallback.state;
                const pristineFallback = {
                    keyId: fallbackState.keyId,
                    iteration: fallbackState.iteration,
                    chainKey: new Uint8Array(fallbackState.chainKey),
                    signingPublicKey: new Uint8Array(fallbackState.signingPublicKey),
                    ...(fallbackState.signingPrivateKey === undefined ? {} : { signingPrivateKey: new Uint8Array(fallbackState.signingPrivateKey) }),
                    skippedMessageKeys: fallbackState.skippedMessageKeys.map((entry) => ({
                        iteration: entry.iteration,
                        messageKey: new Uint8Array(entry.messageKey)
                    })),
                    ...(fallbackState.skippedEvictedThrough === undefined ? {} : { skippedEvictedThrough: fallbackState.skippedEvictedThrough }),
                    ...(fallbackState.skippedEvictedRanges === undefined
                        ? {}
                        : { skippedEvictedRanges: fallbackState.skippedEvictedRanges.map((range) => ({ from: range.from, through: range.through })) }),
                    ...(fallbackState.distributionMessage === undefined ? {} : { distributionMessage: new Uint8Array(fallbackState.distributionMessage) })
                };
                let plaintext;
                try {
                    plaintext = await this.decryptWithSenderKeyState(fallbackState, previousKey, stateKey, envelope, group, senderId);
                }
                catch {
                    throw currentErr;
                }
                // The fallback chain opened genuine traffic
                // the current slot could not: promote it,
                // demoting the displaced current chain to
                // the fallback slot first (the addendum 2
                // order, so a failing promotion save never
                // loses either chain). The plaintext is
                // already won; a failing promotion save
                // retries once and then surfaces through
                // the store-write path, never discarding it.
                // HB-1059 addendum 7, promotion leg: an
                // abandoned decrypt discards the plaintext,
                // so the promotion must roll back with it —
                // both slots restore to their pre-decrypt
                // chains and the redelivery decrypts fresh.
                this.chainContext.getStore()?.abandonRollbacks.push(async () => {
                    await this.store.saveSenderKeyState(stateKey, pristineCurrent);
                    await this.store.saveSenderKeyState(previousKey, pristineFallback);
                });
                if (!this.operationAbandoned()) {
                    try {
                        await this.store.saveSenderKeyState(previousKey, pristineCurrent);
                        await this.store.saveSenderKeyState(stateKey, fallbackState);
                    }
                    catch (storeErr) {
                        await this.retryStoreWrite(async () => {
                            await this.store.saveSenderKeyState(previousKey, pristineCurrent);
                            await this.store.saveSenderKeyState(stateKey, fallbackState);
                        }, storeErr, { groupId: group, senderId });
                    }
                }
                return plaintext;
            }
        }
        // HB-695 addendum 8: the fallback chain retained beside
        // the current one decrypts too — a ciphertext made under
        // the replaced chain (its distribution or the ciphertext
        // itself arrived out of order around a rotation) is
        // genuine traffic, not a missing distribution.
        const previous = await this.loadPreviousSenderKeyState(previousKey);
        if (previous.state && envelope.keyId === previous.state.keyId) {
            return this.decryptWithSenderKeyState(previous.state, previousKey, stateKey, envelope, group, senderId);
        }
        // The corrupt verdict speaks only for the chain the
        // envelope names (or, when the slot's id could not
        // even be peeked, for the unreadable slot itself);
        // an envelope naming another chain takes the
        // no-sender-key verdict below, which draws the
        // redistribution that heals the slot.
        if (current.corruptError && (current.corruptKeyId === undefined || current.corruptKeyId === envelope.keyId)) {
            throw current.corruptError;
        }
        if (previous.corruptError && previous.corruptKeyId === envelope.keyId) {
            throw previous.corruptError;
        }
        if (!validated && !previous.state) {
            throw new errors_js_1.SignalError('no-sender-key', 'decryptFromGroup: no sender-key state for this sender in this group; process their distribution message first', { groupId: group, senderId });
        }
        // A ciphertext under a sender key we have not learned
        // yet (rotation raced ahead of the distribution
        // message) is a pre-decrypt validation outcome
        // (HB-609 addendum 20): the sender-key state we hold
        // is simply not the one this was made under, which
        // says nothing about the peer's 1:1 session health —
        // the same class as having no sender-key state at all.
        throw new errors_js_1.SignalError('no-sender-key', 'group ciphertext was made under a different sender key than the stored one', {
            groupId: group,
            senderId
        });
    }
    /**
     * Decrypt one group envelope under a validated sender-key
     * state and persist the advanced chain to the slot it came
     * from — the current slot or the HB-695 addendum 8 fallback
     * slot. The state is the guard's one-read snapshot (HB-559,
     * HB-1004 addendum 43): the skipped-key splice and chain
     * advance run before the decrypt, and a failed decrypt
     * throws without saving — mutating the stored object in
     * place would already have consumed the key, making the
     * genuine message unretryable.
     */
    async decryptWithSenderKeyState(state, saveStateKey, otherSlotKey, envelope, group, senderId) {
        // HB-1059 addendum 7: snapshot the pre-decrypt state
        // and register an abandon rollback before any save
        // below can land. The checkpoints further down only
        // refuse saves STARTED after abandonment; a save
        // already in flight when the caller's wait expired
        // landed with the chain advanced, the plaintext was
        // discarded by the race, and the redelivery answered
        // replayed-message — the group message lost
        // permanently. The rollback restores both slots this
        // decrypt may write (the winning slot, the duplicate
        // slot it synchronises, and the corrupt-slot
        // eviction save rides the same winning slot), on
        // this operation's chain before the next operation
        // reads either.
        const copySenderKeyStateSnapshot = (source) => ({
            keyId: source.keyId,
            iteration: source.iteration,
            chainKey: new Uint8Array(source.chainKey),
            signingPublicKey: new Uint8Array(source.signingPublicKey),
            ...(source.signingPrivateKey === undefined ? {} : { signingPrivateKey: new Uint8Array(source.signingPrivateKey) }),
            skippedMessageKeys: source.skippedMessageKeys.map((entry) => ({
                iteration: entry.iteration,
                messageKey: new Uint8Array(entry.messageKey)
            })),
            ...(source.skippedEvictedThrough === undefined ? {} : { skippedEvictedThrough: source.skippedEvictedThrough }),
            ...(source.skippedEvictedRanges === undefined
                ? {}
                : { skippedEvictedRanges: source.skippedEvictedRanges.map((range) => ({ from: range.from, through: range.through })) }),
            ...(source.distributionMessage === undefined ? {} : { distributionMessage: new Uint8Array(source.distributionMessage) })
        });
        const stateSnapshot = copySenderKeyStateSnapshot(state);
        let otherSnapshot;
        try {
            const otherPeek = await this.loadSenderKeyStatePeeked(otherSlotKey);
            // HB-1048 addendum 5: the snapshot gate is
            // the identity, not the bounded consistency
            // proof — the duplicate sync below may now
            // advance a far-apart copy, and the abandon
            // rollback must be able to restore it.
            if (otherPeek.state && this.senderKeySameIdentity(otherPeek.state, state)) {
                otherSnapshot = copySenderKeyStateSnapshot(otherPeek.state);
            }
        }
        catch {
            otherSnapshot = undefined;
        }
        this.chainContext.getStore()?.abandonRollbacks.push(async () => {
            await this.store.saveSenderKeyState(saveStateKey, copySenderKeyStateSnapshot(stateSnapshot));
            if (otherSnapshot !== undefined) {
                await this.store.saveSenderKeyState(otherSlotKey, copySenderKeyStateSnapshot(otherSnapshot));
            }
        });
        try {
            const header = Buffer.alloc(8);
            header.writeUInt32BE(envelope.keyId, 0);
            header.writeUInt32BE(envelope.iteration, 4);
            const signed = Buffer.concat([header, Buffer.from(envelope.ciphertext)]);
            if (!engine_api_js_1.engine.curve.verifySignature(Buffer.from(state.signingPublicKey), signed, Buffer.from(envelope.signature))) {
                // A group CONTENT failure (HB-609 addendum 28):
                // the signature covers the ciphertext, so a
                // mismatch is transit/relay corruption or a buggy
                // sender — the stored sender-key state was loaded
                // fine and matches the envelope's key id, so this
                // says nothing about the peer's session health and
                // takes the non-strike validation class, mirroring
                // addendum 20's load-phase classification.
                // HB-609 addendum 117: the verdict carries the
                // structured signatureFailure marker (the
                // macFailure pattern) — a stored signing key
                // diverged from the sender's fails EVERY genuine
                // message with this same verdict, and without a
                // named class the service could not tell that
                // persistent run from one corrupted stanza, so
                // the channel wedged forever with no escalation.
                throw new errors_js_1.SignalError('invalid-ciphertext', 'group ciphertext signature does not verify', {
                    groupId: group,
                    senderId,
                    signatureFailure: true
                });
            }
            let messageKey;
            const skippedIndex = state.skippedMessageKeys.findIndex((entry) => entry.iteration === envelope.iteration);
            const fromSkippedSlot = skippedIndex >= 0;
            // HB-1090 addendum 3: the refill-memo key for
            // the fill arm below; undefined on the slot and
            // replay arms, which pay no fill.
            let groupRefillCacheKey;
            if (skippedIndex >= 0) {
                const skipped = state.skippedMessageKeys[skippedIndex];
                messageKey = Buffer.from(skipped.messageKey);
                state.skippedMessageKeys.splice(skippedIndex, 1);
            }
            else if (envelope.iteration < state.iteration) {
                // HB-627 addendum 8: an iteration at or below the
                // eviction watermark whose key was pruned unused
                // was never delivered — classifying it as a
                // replay acked it silently with no recovery
                // signal. It takes the no-sender-key class
                // instead, which draws a redistribution.
                // HB-627 addendum 19: membership in the
                // recorded evicted ranges decides; the
                // scalar is the legacy fallback for states
                // written before ranges existed.
                const iterationEvicted = state.skippedEvictedRanges !== undefined
                    ? (0, signal_store_js_1.evictedRangesContain)(state.skippedEvictedRanges, envelope.iteration)
                    : state.skippedEvictedThrough !== undefined && envelope.iteration <= state.skippedEvictedThrough;
                if (iterationEvicted) {
                    throw new errors_js_1.SignalError('no-sender-key', 'group ciphertext iteration was evicted from the skipped-key window before it was ever delivered', {
                        groupId: group,
                        senderId,
                        iteration: envelope.iteration
                    });
                }
                // A group iteration the chain has already passed
                // (HB-627 addendum 4): the mirror of the 1:1
                // consumed-key classification (addendum 3). The
                // stanza is a redelivery of a message already
                // committed once — its dedup and store traces were
                // both evicted, or it would never have reached
                // decryption — so it is a replay outcome, never a
                // strike against the sender's session.
                throw new errors_js_1.SignalError('replayed-message', 'group ciphertext iteration was already consumed', {
                    groupId: group,
                    senderId,
                    iteration: envelope.iteration
                });
            }
            else {
                // HB-1090 addendum 3: consult the refill memo
                // before paying the chain fill — an identical
                // envelope against the identical stored chain
                // already proved its body does not decrypt
                // under the derived key, and the failed state
                // was never saved, so the fill would re-derive
                // the same verdict at full cost.
                groupRefillCacheKey = [
                    saveStateKey,
                    (0, node_crypto_1.createHash)('sha256')
                        .update(header)
                        .update(envelope.ciphertext)
                        .update(envelope.signature)
                        .digest('hex'),
                    (0, node_crypto_1.createHash)('sha256')
                        .update([
                        state.keyId,
                        state.iteration,
                        (0, node_crypto_1.createHash)('sha256').update(state.chainKey).digest('hex'),
                        (0, node_crypto_1.createHash)('sha256').update(state.signingPublicKey).digest('hex'),
                        state.skippedEvictedThrough ?? -1,
                        state.skippedEvictedRanges === undefined
                            ? ''
                            : (0, signal_store_js_1.mergeEvictedRanges)(state.skippedEvictedRanges)
                                .map((range) => `${range.from}-${range.through}`)
                                .join(',')
                    ].join(':'))
                        .digest('hex')
                ].join(':');
                if (this.groupRefillRefusals.has(groupRefillCacheKey)) {
                    // HB-1090 addendum 7 (fix1819): refresh recency on
                    // a hit — filler envelopes evicted a hot entry and
                    // the repeat paid the chain fill again.
                    this.groupRefillRefusals.delete(groupRefillCacheKey);
                    this.groupRefillRefusals.set(groupRefillCacheKey, true);
                    throw new errors_js_1.SignalError('invalid-ciphertext', 'group ciphertext does not decrypt under the derived message key', {
                        groupId: group,
                        senderId
                    });
                }
                if (envelope.iteration - state.iteration > MAX_CHAIN_JUMP) {
                    // Same classification as the key-id mismatch
                    // above (HB-609 addendum 20): a chain jump past
                    // the cap means the sender-key chain we hold is
                    // not the one this ciphertext belongs to yet —
                    // a pre-decrypt validation outcome, not evidence
                    // the peer's 1:1 session is broken.
                    throw new errors_js_1.SignalError('no-sender-key', 'group ciphertext iteration is too far ahead of the stored chain', {
                        groupId: group,
                        senderId,
                        iteration: envelope.iteration
                    });
                }
                let chainKey = state.chainKey;
                let derived;
                for (let at = state.iteration; at <= envelope.iteration; at += 1) {
                    derived = this.stepChain(chainKey);
                    if (at < envelope.iteration) {
                        state.skippedMessageKeys.push({ iteration: at, messageKey: new Uint8Array(derived.messageKey) });
                        while (state.skippedMessageKeys.length > MAX_SKIPPED_MESSAGE_KEYS) {
                            const evicted = state.skippedMessageKeys.shift();
                            if (evicted !== undefined)
                                noteSkippedEviction(state, evicted.iteration);
                        }
                    }
                    chainKey = new Uint8Array(derived.nextChainKey);
                }
                if (!derived) {
                    throw new errors_js_1.SignalError('decrypt-failed', 'could not derive a message key for the group ciphertext');
                }
                messageKey = derived.messageKey;
                state.chainKey = chainKey;
                state.iteration = envelope.iteration + 1;
            }
            const { cipherKey, iv } = this.messageKeysFor(messageKey);
            let plaintext;
            try {
                plaintext = engine_api_js_1.engine.crypto.decrypt(cipherKey, Buffer.from(envelope.ciphertext), iv);
            }
            catch {
                if (fromSkippedSlot) {
                    // HB-627 addendum 21: the signature
                    // verified, so the ciphertext is the
                    // sender's genuine body — the failure
                    // is OUR stored slot key, which no
                    // shape guard can vouch for. That is
                    // the 1:1 corrupt-slot verdict (the
                    // heal class), never the sender's
                    // content failure. The slot is
                    // already spliced out above; note
                    // its iteration evicted and persist,
                    // so no later merge carries the
                    // corrupt key again and a redelivery
                    // draws redistribution instead.
                    noteSkippedEviction(state, envelope.iteration);
                    if (!this.operationAbandoned()) {
                        // HB-627 addendum 33 (fix1717): the
                        // eviction persist takes the same
                        // retry-and-seam discipline as every
                        // other post-decrypt write. The bare
                        // swallow left no trace when the
                        // eviction never landed — the corrupt
                        // slot stayed durable, every redelivery
                        // re-derived the same verdict, and a
                        // redistribution merge in the window
                        // carried the corrupt key again, the
                        // exact state this eviction exists to
                        // prevent. The verdict below stands
                        // either way; only the silence is gone.
                        try {
                            await this.store.saveSenderKeyState(saveStateKey, state);
                        }
                        catch (persistError) {
                            await this.retryStoreWrite(() => this.store.saveSenderKeyState(saveStateKey, state), persistError, { groupId: group, senderId });
                        }
                    }
                    throw new errors_js_1.SignalError('corrupt-skipped-key', 'group ciphertext does not decrypt under the stored skipped message key', {
                        groupId: group,
                        senderId,
                        iteration: envelope.iteration
                    });
                }
                // A validly-signed ciphertext that does not
                // decrypt under the derived message key (HB-609
                // addendum 28 facet B2): the sender signed a body
                // its own chain cannot open — a content failure,
                // not evidence the stored sender-key state or the
                // peer's 1:1 session is broken.
                // HB-1090 addendum 3: the fill above was
                // exhaustive and the state is not saved, so
                // memoise the refusal — the identical repeat
                // answers from the cache instead of re-paying
                // the fill.
                if (groupRefillCacheKey !== undefined) {
                    this.groupRefillRefusals.delete(groupRefillCacheKey);
                    this.groupRefillRefusals.set(groupRefillCacheKey, true);
                    while (this.groupRefillRefusals.size > 512) {
                        const oldest = this.groupRefillRefusals.keys().next();
                        if (oldest.done)
                            break;
                        this.groupRefillRefusals.delete(oldest.value);
                    }
                }
                throw new errors_js_1.SignalError('invalid-ciphertext', 'group ciphertext does not decrypt under the derived message key', {
                    groupId: group,
                    senderId
                });
            }
            const decrypted = new Uint8Array(plaintext);
            // HB-1090 addendum 3: a won decrypt retires any
            // refill-memo entry for this envelope (the state
            // advance changes the fingerprint anyway).
            if (groupRefillCacheKey !== undefined) {
                this.groupRefillRefusals.delete(groupRefillCacheKey);
            }
            // The state write is NOT part of the decrypt (HB-660
            // addendum 1, group path): the plaintext is already
            // won, so a failing save is a store failure, not a
            // decrypt failure — folding it into the catch below
            // misreported it as 'signal/decrypt-failed' and
            // discarded the plaintext. It is retried once and
            // then surfaced separately; the plaintext is returned
            // either way, and the unsaved chain state means a
            // redelivery derives the same message key again.
            // HB-1059 addendum 3: the group persist
            // checkpoint — an abandoned decrypt leaves the
            // stored chain at its pre-decrypt position, so
            // the redelivery derives the same message key
            // and decrypts fresh instead of replayed.
            if (!this.operationAbandoned()) {
                try {
                    await this.store.saveSenderKeyState(saveStateKey, state);
                }
                catch (storeErr) {
                    await this.retryStoreWrite(() => this.store.saveSenderKeyState(saveStateKey, state), storeErr, {
                        groupId: group,
                        senderId
                    });
                }
                // HB-695 addendum 11: when the OTHER slot holds
                // a copy of this same chain (the promotion
                // heal leaves both slots naming it), the
                // winning decrypt must advance that copy too
                // — a copy frozen at the pre-consumption
                // iteration resurrects the consumed key the
                // moment the winning slot corrupts, and the
                // replay decrypts a second time. Best-effort
                // like the save above: the plaintext is won,
                // a failing sync surfaces on the host seam.
                try {
                    const other = await this.loadSenderKeyStatePeeked(otherSlotKey);
                    // HB-1048 addendum 2: synchronise only a
                    // true copy of this chain — after a
                    // resync demotion the other slot holds
                    // the genuine chain under the same key
                    // id, and a decrypt under the fork
                    // (through a carried skipped key) must
                    // not overwrite it with the fork state.
                    // HB-1048 addendum 5: a copy diverged
                    // past the consistency bound advances
                    // toward this chain in bounded chunks
                    // (persisted), so the sync completes
                    // over the next decrypts instead of
                    // never.
                    const syncVerdict = other.state ? await this.synchroniseSenderKeyCopy(other.state, state) : 'left';
                    if (syncVerdict === 'synced') {
                        try {
                            await this.store.saveSenderKeyState(otherSlotKey, state);
                        }
                        catch (syncErr) {
                            await this.retryStoreWrite(() => this.store.saveSenderKeyState(otherSlotKey, state), syncErr, {
                                groupId: group,
                                senderId
                            });
                        }
                    }
                    else if (syncVerdict === 'advanced' && other.state) {
                        const advanced = other.state;
                        try {
                            await this.store.saveSenderKeyState(otherSlotKey, advanced);
                        }
                        catch (syncErr) {
                            await this.retryStoreWrite(() => this.store.saveSenderKeyState(otherSlotKey, advanced), syncErr, {
                                groupId: group,
                                senderId
                            });
                        }
                    }
                    else if (other.state && fromSkippedSlot && other.state.keyId === state.keyId) {
                        // HB-627 addendum 27: the other slot is
                        // not a copy this decrypt may overwrite
                        // (a genuine chain demoted by a resync
                        // fork), but the skipped slot this
                        // decrypt just consumed was CARRIED
                        // from that chain — the fork state
                        // inherited its buffered keys. Leaving
                        // the identical slot in the genuine
                        // copy resurrects the consumed key the
                        // moment that chain is promoted back,
                        // and the replay decrypts a second
                        // time. Retire the identical slot
                        // (same iteration, same key bytes) from
                        // the other copy; its chain position
                        // and remaining slots stay its own.
                        const twinIndex = other.state.skippedMessageKeys.findIndex((entry) => entry.iteration === envelope.iteration &&
                            byteLengthOf(entry.messageKey) === byteLengthOf(messageKey) &&
                            entry.messageKey.every((byte, index) => byte === messageKey[index]));
                        if (twinIndex >= 0) {
                            other.state.skippedMessageKeys.splice(twinIndex, 1);
                            try {
                                await this.store.saveSenderKeyState(otherSlotKey, other.state);
                            }
                            catch (syncErr) {
                                await this.retryStoreWrite(() => this.store.saveSenderKeyState(otherSlotKey, other.state), syncErr, { groupId: group, senderId });
                            }
                        }
                    }
                }
                catch (syncLoadErr) {
                    // HB-1059 addendum 15 (fix1685): an
                    // abandonment checkpoint in the sync
                    // walk is not a store failure — the
                    // caller already holds the
                    // lock-timeout verdict and the
                    // abandon rollback restores both
                    // slots; noting store-failed here
                    // would misreport a healthy store.
                    if (!(isSignalError(syncLoadErr) && syncLoadErr.code === 'signal/lock-timeout')) {
                        this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to synchronise the duplicate sender-key slot after a group decrypt: ${describe(syncLoadErr)}`, { groupId: group, senderId }));
                    }
                }
            }
            return decrypted;
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('decrypt-failed', `failed to decrypt group message: ${describe(err)}`, {
                groupId: group,
                senderId
            });
        }
    }
}
exports.EngineSignalProvider = EngineSignalProvider;
//# sourceMappingURL=engine-provider.js.map