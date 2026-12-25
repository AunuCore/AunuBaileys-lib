"use strict";
// Legacy auth-state converter (migration phase 3 core).
//
// Reads a predecessor multi-file auth-state directory (a `creds.json`
// object plus one JSON file per key/session entity) and produces a
// structured, store-ready conversion result for the v3 stores.
//
// Design rules honoured here:
// - Pure with respect to the v3 stores: this module only reads the
//   source directory. `applyMigration` is the single place that writes
//   a conversion result into caller-supplied stores.
// - All credential key material enters v3 through the one
//   normalization boundary (`normalizeCredentials`); per-entity key
//   bytes are length-checked through the same `normalizeKeyMaterial`
//   utility. No second normalization path exists in this module.
// - Every external-file dereference is shape-guarded first. A corrupt
//   credentials file is a fatal structured `migration/*` error; a
//   corrupt per-entity file is a per-component rejection in the
//   report, never a raw TypeError and never a silent drop.
// - Components the v3 schema cannot hold are reported as
//   'lost-accepted' with a reason, following the loss matrix in
//   spec/migration-map.md Bagian 7.
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.applyMigration = exports.convertLegacyAuthState = void 0;
const node_fs_1 = require("node:fs");
const node_path_1 = __importDefault(require("node:path"));
const identity_js_1 = require("../identity/identity.js");
const errors_js_1 = require("../kernel/errors.js");
const stored_json_js_1 = require("../kernel/stored-json.js");
const thenable_js_1 = require("../kernel/thenable.js");
const creds_js_1 = require("../kernel/session/creds.js");
const signal_store_js_1 = require("../signal/signal-store.js");
// Collection budgets mirror the v3 store caps (invariant A): a source
// directory larger than the target store is rejected per component
// past the cap instead of being silently truncated by eviction.
const MAX_PRE_KEY_FILES = 10_000;
const MAX_SESSION_FILES = 2_000;
const MAX_SENDER_KEY_FILES = 1_000;
const MAX_PEER_IDENTITIES = 10_000;
// HB-975 addendum 75: the converter budgets mirror the creds
// caps exactly — a 17th key reported moved here only vetoed
// the whole migration at apply time.
const MAX_APP_STATE_KEYS = creds_js_1.MAX_APP_STATE_SYNC_KEYS;
const MAX_APP_STATE_VERSIONS = creds_js_1.MAX_APP_STATE_COLLECTIONS;
/** HB-974 addendum 13: written ceiling on one app-state collection version counter. */
const MAX_APP_STATE_VERSION = 2_147_483_647;
const MAX_LID_MAPPINGS = 10_000;
// Numeric ranges of the v3 provider contract, enforced at this
// boundary so a converted entry never lands under a key the provider
// cannot query: peer devices are 0-255 and pre-key ids are plain
// decimals within the provider key id range.
const MAX_DEVICE_ID = 255;
const MAX_PRE_KEY_ID = 0x7fffffff;
const MAX_SENDER_KEY_ID = 0xffffffff;
const MAX_SENDER_ITERATION = 0x7fffffff;
const MAX_SKIPPED_MESSAGE_KEYS = 200;
const PEER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
// HB-975 addendum 12: the destination store's key alphabet — a key
// part carrying whitespace, control, bidi/zero-width or lone-surrogate
// characters is refused by the store, so pre-validation must refuse
// it too, before the first write.
const STORE_KEY_FORBIDDEN_CHARS = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const MAX_ENTITY_FILE_BYTES = 1024 * 1024;
// HB-982 addendum 45: the directory enumeration itself is capped —
// readdir + sort + the per-file loop walked a 20.000-entry source
// whole even though every collection budget below is far smaller.
// The ceiling sits above the sum of the legitimate collection
// budgets (pre-keys 10.000 + LID mappings 10.000 + sessions/sender
// keys 1.000 each + app-state 512 + creds), so a genuine
// predecessor directory never reaches it.
const MAX_DIRECTORY_ENTRIES = 25_000;
// HB-982 addendum 52: migrated records are re-serialised verbatim,
// but a record nested thousands of levels deep (still far under the
// 1 MiB file cap) made JSON.stringify throw a raw RangeError that
// aborted the whole conversion. Genuine records nest a handful of
// levels; anything past this depth is rejected per file instead.
const MAX_RECORD_DEPTH = 64;
const MAX_APP_STATE_KEY_DATA_BYTES = 32;
const MAX_REPORT_ENTRIES = 2_000;
// HB-975 addendum 10: the adapter-backed signal store caps its
// collections (sessions 2,000; the other budgets above already match
// it), every full store key at 1,024 characters, and every stored
// value at 8 MiB. applyMigration mirrors those caps in its
// pre-validation so an over-cap hand-built result is refused before
// the first write instead of after partial writes landed (or, for
// collection caps, with a summary counting records eviction dropped).
const MAX_APPLY_SESSIONS = 2_000;
const MAX_STORE_KEY_LENGTH = 1024;
const MAX_STORE_VALUE_LENGTH = 8 * 1024 * 1024;
// Longest adapter namespace (64) plus its ':' separator: a key part
// that fits beside that fits under every namespace the adapter allows.
const MAX_STORE_NAMESPACE_PREFIX = 65;
// HB-1004 addenda 237/238: shape probes on host-supplied values
// must survive a revoked Proxy — `Array.isArray` and `instanceof`
// run the proxy's getPrototypeOf trap, which throws a raw
// TypeError once revoked, replacing the structured migration
// verdict the probe exists to produce. An unprobeable value is
// simply not the probed shape, so each site's own refusal speaks.
const probeIsArray = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return undefined;
    }
};
// A primitive or array ack is the same definitive refusal
// false/null already were; only a void or plain-object ack
// is lawful at the judged sites below.
// fix2128 (HB-1015 addendum 112): a definitive record —
// { acknowledged: false } or a non-empty error field — is
// that same not-written verdict; it used to count as landed
// over an empty target. A throwing definitive-field getter
// is guarded and reads as the refusal (fail-closed).
const isRefusedAck = (ack) => {
    if (ack === undefined) {
        return false;
    }
    if (ack === null || typeof ack !== 'object') {
        return true;
    }
    try {
        if (Array.isArray(ack)) {
            return true;
        }
        const record = ack;
        if (record['acknowledged'] === false) {
            return true;
        }
        const error = record['error'];
        return (error !== undefined &&
            error !== null &&
            error !== '' &&
            error !== false &&
            error !== 0 &&
            !(Array.isArray(error) && error.length === 0));
    }
    catch {
        return true;
    }
};
// fix2245 (HB-975 addendum 96): the same definitive fields
// riding on lawful apply material — the result record, the
// targets record, a component array — are the owner's
// refusal beside the material, never material to apply.
// Unlike an ack, an array here is lawful material, so only
// the fields judge; empty error spellings stay lawful and a
// throwing definitive-field getter reads as the refusal
// (fail-closed), mirroring isRefusedAck above.
const isDefinitiveRefusalMaterial = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function') || probeIsArray(value) === undefined) {
        return false;
    }
    try {
        const record = value;
        if (record['acknowledged'] === false) {
            return true;
        }
        const error = record['error'];
        return (error !== undefined &&
            error !== null &&
            error !== '' &&
            error !== false &&
            error !== 0 &&
            !(probeIsArray(error) === true && error.length === 0));
    }
    catch {
        return true;
    }
};
// fix2483 (HB-975 addendum 125): the same definitive
// fields riding on a lawful target answer Promise —
// the carrier object itself, beside its lawful
// settlement — are the target declaring that load/save
// failed; the errors spelling joins the judgement for
// answer carriers, the empty spellings stay lawful,
// and a throwing definitive-field getter reads as the
// refusal (fail-closed, mirroring the material
// predicate above). Only a thenable carrier judges: a
// plain answer is the resolved value itself and keeps
// its downstream verdict (a refused ack record, a
// non-empty slot).
const hasDefinitiveTargetAnswerFields = (value) => {
    if (isDefinitiveRefusalMaterial(value)) {
        return true;
    }
    if (value === null || (typeof value !== 'object' && typeof value !== 'function') || probeIsArray(value) === undefined) {
        return false;
    }
    try {
        const errors = value['errors'];
        return (errors !== undefined &&
            errors !== null &&
            errors !== '' &&
            errors !== false &&
            errors !== 0 &&
            !(probeIsArray(errors) === true && errors.length === 0));
    }
    catch {
        return true;
    }
};
// fix2551 (HB-975 addendum 131): judging only the answer
// carrier the target returns is not enough — a lawful
// outer thenable fulfilling with a definitive thenable
// had that inner carrier adopted sight unseen, and the
// save it carried counted as landed beside the refusal
// it declared. Adoption therefore judges every thenable
// level before calling its then(): a definitive level
// settles (so no rejection orphans) and reports the
// refusal instead of its fulfilment, while a plain
// definitive record is the resolved value itself and
// keeps its downstream verdict. Cycle and depth bounds
// mirror the kernel adoption this replaces at this slot.
const MAX_JUDGED_ADOPTION_DEPTH = 64;
const adoptJudgedAnswer = (answer) => new Promise((resolve, reject) => {
    const step = (value, seen, depth) => {
        if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
            resolve({ definitive: false, value: value });
            return;
        }
        if (seen.has(value)) {
            reject(new TypeError('thenable adoption cycle detected'));
            return;
        }
        if (depth > MAX_JUDGED_ADOPTION_DEPTH) {
            reject(new TypeError('thenable adoption chain exceeded the depth cap'));
            return;
        }
        let then;
        try {
            then = value.then;
        }
        catch (error) {
            // A definitive carrier whose then getter
            // throws has still declared its refusal;
            // a lawful one rejects as native
            // assimilation would.
            if (hasDefinitiveTargetAnswerFields(value)) {
                resolve({ definitive: true });
                return;
            }
            reject(error);
            return;
        }
        if (typeof then !== 'function') {
            resolve({ definitive: false, value: value });
            return;
        }
        if (hasDefinitiveTargetAnswerFields(value)) {
            let callbackFired = false;
            try {
                const returned = then.call(value, (fulfilled) => {
                    if (!callbackFired) {
                        callbackFired = true;
                        (0, thenable_js_1.settleThenable)(fulfilled);
                    }
                }, () => {
                    callbackFired = true;
                });
                (0, thenable_js_1.settleThenable)(returned);
            }
            catch {
                // The definitive verdict stands however
                // the refused carrier settles.
            }
            resolve({ definitive: true });
            return;
        }
        seen.add(value);
        let callbackFired = false;
        let returned;
        try {
            returned = then.call(value, (fulfilled) => {
                if (callbackFired) {
                    return;
                }
                callbackFired = true;
                step(fulfilled, seen, depth + 1);
            }, (error) => {
                if (callbackFired) {
                    return;
                }
                callbackFired = true;
                reject(error);
            });
        }
        catch (error) {
            if (!callbackFired) {
                reject(error);
                return;
            }
        }
        (0, thenable_js_1.settleThenable)(returned);
    };
    step(answer, new Set(), 0);
});
const isKernelError = (error) => {
    try {
        return error instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 239: a revoked callable Proxy keeps a
// function's typeof while every call on it throws — a save/link
// method accepted on typeof alone is dead on arrival and its
// first call escapes raw mid-apply. The liveness probe beside
// the typeof verdict refuses it at the target boundary, before
// any write; a live Proxy wrapping a function passes.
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
const isRecord = (value) => typeof value === 'object' && value !== null && probeIsArray(value) === false;
const isByteArray = (value) => {
    if (probeIsArray(value) !== true) {
        return false;
    }
    try {
        return value.every((entry) => typeof entry === 'number' && Number.isInteger(entry) && entry >= 0 && entry <= 255);
    }
    catch {
        return false;
    }
};
const BASE64_SHAPE = /^[A-Za-z0-9+/]*={0,2}$/;
/** Decode a base64 (or base64url) string with shape validation; undefined when the spelling is not well-formed base64. */
const bytesFromBase64String = (value) => {
    const compact = value.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    if (!BASE64_SHAPE.test(compact) || compact.length % 4 !== 0) {
        return undefined;
    }
    return Buffer.from(compact, 'base64');
};
/**
 * Decode one JSON-carried byte value: a base64 (or base64url) string,
 * a serialized-Buffer object (`{ type: 'Buffer', data: [...] }` or
 * `{ type: 'Buffer', data: '<base64>' }`), or a plain byte array.
 * Returns undefined for anything else — callers turn that into a
 * structured rejection, never a coercion.
 */
const bytesFromJsonValue = (value) => {
    if (typeof value === 'string') {
        return bytesFromBase64String(value);
    }
    if (isByteArray(value)) {
        return Buffer.from(value);
    }
    if (isRecord(value) && isByteArray(value['data'])) {
        return Buffer.from(value['data']);
    }
    // The canonical on-disk BufferJSON shape (HB-739): the legacy
    // writer serialized EVERY byte field as
    // `{ type: 'Buffer', data: '<base64 string>' }`, so real legacy
    // directories carry creds key pairs, pre-key pairs and sender-key
    // seeds exclusively in this form. Without this branch the decoder
    // returned undefined for all of them and the migration failed on
    // the very first component (creds) of any real directory. The
    // base64 payload goes through the same shape validation as the
    // plain-string branch.
    if (isRecord(value) && value['type'] === 'Buffer' && typeof value['data'] === 'string') {
        return bytesFromBase64String(value['data']);
    }
    return undefined;
};
/**
 * HB-975 addendum 84: a genuine 2.x app-state version file
 * stores the LT hash double-encoded — BufferJSON whose
 * decoded bytes are the 172-byte base64 TEXT of the hash,
 * not the raw 128 bytes (both the data-string and
 * data-array BufferJSON forms carry it). Decode the text
 * layer before the 128-byte domain test; a 172-byte value
 * that is not base64 text decoding to 128 bytes stays
 * refused.
 */
const appStateHashBytes = (value) => {
    const bytes = bytesFromJsonValue(value);
    if (bytes === undefined) {
        return undefined;
    }
    if (bytes.length === 128) {
        return bytes;
    }
    if (bytes.length === 172) {
        const text = bytes.toString('ascii');
        if (/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
            const decoded = Buffer.from(text, 'base64');
            if (decoded.length === 128 && decoded.toString('base64') === text) {
                return decoded;
            }
        }
    }
    return undefined;
};
/**
 * HB-975 addendum 84: a genuine 2.x indexValueMap value is
 * the LTHash record shape `{ valueMac: ... }`, not the
 * bare MAC. Unwrap the single-key wrapper before the
 * canonical MAC test; a wrapper carrying anything beside
 * valueMac is not the recorded shape and stays refused.
 */
const appStateMacBytes = (value) => {
    if (isRecord(value) && 'valueMac' in value) {
        const keys = Object.keys(value);
        if (keys.length !== 1) {
            return undefined;
        }
        return bytesFromJsonValue(value['valueMac']);
    }
    return bytesFromJsonValue(value);
};
/** Convert a JSON-carried key value to a normalization-boundary input, or undefined when the shape is unusable. */
const keyMaterialInput = (value) => {
    if (typeof value === 'string') {
        return value;
    }
    const bytes = bytesFromJsonValue(value);
    return bytes ? new Uint8Array(bytes) : undefined;
};
const migrationError = (code, message, context) => new errors_js_1.KernelError(`migration/${code}`, message, context);
/** Parse a decimal device suffix into the provider range 0-255; undefined when out of range or not exactly representable. */
const deviceFromDigits = (digits) => {
    const device = Number.parseInt(digits, 10);
    return Number.isSafeInteger(device) && device >= 0 && device <= MAX_DEVICE_ID ? device : undefined;
};
const createDestinationKeys = () => ({
    preKeyIds: new Set(),
    sessionAddresses: new Set(),
    senderKeyStates: new Set(),
    lidPns: new Set(),
    lidLids: new Set(),
    appStateKeyIds: new Set()
});
/**
 * Normalise one legacy peer-identity identifier to the provider
 * `name.device` form — the same normalisation HB-560 applied to
 * sessions and sender keys, which this creds path had missed. Accepts
 * a bare name, a `name:device` / `name.device` string, or a name still
 * carrying its server suffix; an explicit deviceId field wins over a
 * device embedded in the name. Returns undefined when the name is not
 * a provider peer name or the device is outside 0-255, so the caller
 * rejects the entry instead of storing a pin under a key no provider
 * lookup will ever use.
 */
const normalizePeerIdentityIdentifier = (rawName, explicitDevice) => {
    const userPart = rawName.split('@')[0] ?? '';
    const rawPeerName = userPart.split(/[:.]/)[0] ?? '';
    if (!PEER_NAME_PATTERN.test(rawPeerName)) {
        return undefined;
    }
    // HB-975 addendum 81: a purely numeric name is a decimal
    // user part, and the provider's canonical spelling
    // carries no leading zero (HB-1027 addendum 4) — a pin
    // stored under '00628222.5' is never hit by the
    // provider's '628222.5' lookup, silently dropping the
    // peer's identity-change protection.
    const name = /^[0-9]+$/.test(rawPeerName) ? rawPeerName.replace(/^0+(?=[0-9])/, '') : rawPeerName;
    let device;
    if (explicitDevice !== undefined) {
        if (typeof explicitDevice !== 'number' ||
            !Number.isInteger(explicitDevice) ||
            explicitDevice < 0 ||
            explicitDevice > MAX_DEVICE_ID) {
            return undefined;
        }
        device = explicitDevice;
    }
    else {
        const embedded = /[:.](\d+)$/.exec(userPart);
        if (embedded) {
            device = deviceFromDigits(embedded[1]);
            if (device === undefined) {
                return undefined;
            }
        }
    }
    // The pin must land under the exact identifier the provider
    // queries (HB-670): its canonical form is always `name.device` —
    // an explicit device (including device 0) is preserved, and a
    // missing device defaults to device 0, the same default the
    // provider applies to bare identifiers (HB-1027 addendum 10:
    // the bare spelling and an explicit .0 name the primary
    // device). Rendering the bare name here stored the pin under
    // a key no provider lookup ever uses, so a migrated
    // device-0 / bare pin silently did nothing.
    return `${name}.${device ?? 0}`;
};
/** Decode + length-check key bytes through the shared normalization utility; undefined when invalid. */
const checkedKeyBytes = (value, expectedLength, label) => {
    const bytes = bytesFromJsonValue(value);
    if (!bytes) {
        return undefined;
    }
    try {
        return (0, creds_js_1.normalizeKeyMaterial)(new Uint8Array(bytes), expectedLength, label);
    }
    catch {
        return undefined;
    }
};
/** Prefix a raw 32-byte public key into the 33-byte stored form the consistency proofs speak. */
const prefixedPublicKey = (rawPublicKey) => Buffer.concat([Buffer.from([0x05]), rawPublicKey]);
/** Whether a signed pre-key signature verifies against an identity public key (both raw 32-byte forms). */
const signedPreKeySignatureVerifies = (pairPublicKey, signature, identityPublicKey) => {
    try {
        (0, signal_store_js_1.assertSignedPreKeySignatureConsistent)(prefixedPublicKey(pairPublicKey), signature, prefixedPublicKey(identityPublicKey), (reason) => {
            throw new Error(reason);
        });
        return true;
    }
    catch {
        return false;
    }
};
/** Find a key pair under the spellings the predecessor format uses (`public`/`private`, `pubKey`/`privKey`). */
const pairBytes = (candidate, label) => {
    const publicBytes = checkedKeyBytes(candidate['public'] ?? candidate['pubKey'], 32, `${label}.public`);
    const privateBytes = checkedKeyBytes(candidate['private'] ?? candidate['privKey'], 32, `${label}.private`);
    if (!publicBytes || !privateBytes) {
        return undefined;
    }
    return { publicKey: publicBytes, privateKey: privateBytes };
};
const createReportSink = () => {
    const entries = [];
    const sink = {
        entries,
        truncatedCount: 0,
        add(component, status, detail, sourceFile) {
            if (entries.length >= MAX_REPORT_ENTRIES) {
                sink.truncatedCount += 1;
                return;
            }
            entries.push({ component, status, detail, ...(sourceFile !== undefined ? { sourceFile } : {}) });
        },
        finalize() {
            if (sink.truncatedCount === 0) {
                return;
            }
            entries.push({
                component: 'report/truncated',
                status: 'lost-accepted',
                detail: `${sink.truncatedCount} report entries were not recorded individually because the report reached its ` +
                    `${MAX_REPORT_ENTRIES}-entry cap; the conversion itself is complete — only this audit trail is truncated`
            });
        }
    };
    return sink;
};
/**
 * Textual nesting probe for the refusal reason above: counts
 * bracket depth outside strings (escapes honoured) and stops
 * as soon as the cap is passed, so the probe itself stays
 * bounded on exactly the input it exists to name.
 */
const jsonTextExceedsDepth = (text, cap) => {
    let depth = 0;
    let inString = false;
    for (let index = 0; index < text.length; index += 1) {
        const char = text[index];
        if (inString) {
            if (char === '\\') {
                index += 1;
            }
            else if (char === '"') {
                inString = false;
            }
            continue;
        }
        if (char === '"') {
            inString = true;
        }
        else if (char === '{' || char === '[') {
            depth += 1;
            if (depth > cap) {
                return true;
            }
        }
        else if (char === '}' || char === ']') {
            depth -= 1;
        }
    }
    return false;
};
const readJsonFile = async (dir, name) => {
    let text;
    try {
        // HB-982 addendum 37: only a regular file may be read. The
        // size cap alone trusted stat.size — a FIFO reports size 0
        // and then hung the conversion forever on read, and a
        // symlink to a device or growing file defeats the cap the
        // same way. Open non-blocking, prove the opened file is
        // regular, and read through a capped loop so growth
        // between the stat and the read cannot pass the cap either.
        const handle = await node_fs_1.promises.open(node_path_1.default.join(dir, name), node_fs_1.constants.O_RDONLY | node_fs_1.constants.O_NONBLOCK);
        try {
            const stat = await handle.stat();
            if (!stat.isFile()) {
                return { ok: false, reason: 'file is not a regular file' };
            }
            if (stat.size > MAX_ENTITY_FILE_BYTES) {
                return { ok: false, reason: `file is ${stat.size} bytes, above the ${MAX_ENTITY_FILE_BYTES}-byte conversion cap` };
            }
            const chunks = [];
            let total = 0;
            for (;;) {
                const chunk = Buffer.alloc(64 * 1024);
                const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
                if (bytesRead === 0) {
                    break;
                }
                total += bytesRead;
                if (total > MAX_ENTITY_FILE_BYTES) {
                    return { ok: false, reason: `file exceeds the ${MAX_ENTITY_FILE_BYTES}-byte conversion cap` };
                }
                chunks.push(chunk.subarray(0, bytesRead));
            }
            text = Buffer.concat(chunks).toString('utf8');
        }
        finally {
            await handle.close();
        }
    }
    catch (err) {
        return { ok: false, reason: `file could not be read: ${(0, errors_js_1.safeErrorMessage)(err)}` };
    }
    // HB-1015 addendum 31: a duplicate JSON key resolves
    // last-wins through the plain parse — a predecessor
    // file carrying two signedIdentityKey members migrated
    // whichever identity the second spelling named, in
    // silence. The stores refuse duplicate keys in every
    // record they read back (HB-1015 addendum 25); the
    // migration source takes the same scan. The scan also
    // refuses nesting past its own depth bound, so a file
    // rejected on depth alone is named by the depth
    // verdict (HB-982 addendum 52), not mislabelled as a
    // duplicate key.
    if ((0, stored_json_js_1.storedJsonHasDuplicateKeys)(text)) {
        return {
            ok: false,
            reason: jsonTextExceedsDepth(text, MAX_RECORD_DEPTH)
                ? 'file nests deeper than the conversion depth cap'
                : 'file carries a duplicate JSON key'
        };
    }
    try {
        return { ok: true, value: JSON.parse(text) };
    }
    catch {
        return { ok: false, reason: 'file is not valid JSON' };
    }
};
/**
 * Serialise one migrated record verbatim (HB-982 addendum 52), or
 * undefined when the record nests past MAX_RECORD_DEPTH. The depth
 * walk is iterative — a recursive guard would overflow on exactly
 * the input it exists to refuse — and the stringify itself is still
 * guarded, so no raw RangeError can escape into the conversion.
 */
const serializeRecord = (value) => {
    const stack = [{ node: value, depth: 0 }];
    while (stack.length > 0) {
        const current = stack.pop();
        if (current.depth > MAX_RECORD_DEPTH) {
            return undefined;
        }
        if (Array.isArray(current.node)) {
            for (const entry of current.node) {
                stack.push({ node: entry, depth: current.depth + 1 });
            }
        }
        else if (isRecord(current.node)) {
            for (const entry of Object.values(current.node)) {
                stack.push({ node: entry, depth: current.depth + 1 });
            }
        }
    }
    try {
        return JSON.stringify(value);
    }
    catch {
        return undefined;
    }
};
/** Build a RawKeyPair for the normalization boundary, or fail the whole conversion naming the field. */
const requireRawPair = (value, field) => {
    if (!isRecord(value)) {
        throw migrationError('bad-creds', `legacy creds field "${field}" is missing or not an object`, { field });
    }
    const publicInput = keyMaterialInput(value['public']);
    const privateInput = keyMaterialInput(value['private']);
    if (publicInput === undefined || privateInput === undefined) {
        throw migrationError('bad-creds', `legacy creds field "${field}" does not carry usable public/private key material`, { field });
    }
    return { public: publicInput, private: privateInput };
};
const convertCreds = async (dir, report) => {
    const read = await readJsonFile(dir, 'creds.json');
    if (!read.ok) {
        throw migrationError('corrupt-creds', `legacy creds.json cannot be converted: ${read.reason}`);
    }
    const raw = read.value;
    if (!isRecord(raw)) {
        throw migrationError('bad-creds', 'legacy creds.json is not a JSON object');
    }
    // HB-676 addendum 107: the legacy registered flag is a
    // boolean in the predecessor format. A present non-boolean
    // (the string "false" above all) is a malformed creds file,
    // not a registered session — judging it by `=== false`
    // alone migrated a string-flagged unregistered account as
    // registered with its identity intact.
    const registeredRaw = raw['registered'];
    if (registeredRaw === false) {
        throw migrationError('not-registered', 'legacy creds are marked unregistered: there is no completed session to migrate; pair again on v3 instead');
    }
    if (registeredRaw !== undefined && typeof registeredRaw !== 'boolean') {
        throw migrationError('bad-creds', 'legacy creds field "registered" must be a boolean when present', { field: 'registered' });
    }
    const identityPair = requireRawPair(raw['signedIdentityKey'], 'signedIdentityKey');
    const noisePair = requireRawPair(raw['noiseKey'], 'noiseKey');
    const registrationId = raw['registrationId'];
    if (typeof registrationId !== 'number') {
        throw migrationError('bad-creds', `legacy creds field "registrationId" must be a number, got ${typeof registrationId}`, {
            field: 'registrationId'
        });
    }
    const rawCreds = { identityKey: identityPair, noiseKey: noisePair, registrationId };
    let meUser;
    let meLidUser;
    const meRaw = raw['me'];
    if (meRaw !== undefined) {
        if (!isRecord(meRaw) || typeof meRaw['id'] !== 'string' || meRaw['id'].trim().length === 0 || /\s/.test(meRaw['id'])) {
            throw migrationError('bad-creds', 'legacy creds field "me" must be an object with a non-empty string id', { field: 'me' });
        }
        rawCreds.me = { id: meRaw['id'], ...(typeof meRaw['name'] === 'string' ? { name: meRaw['name'] } : {}) };
        meUser = meRaw['id'].split('@')[0]?.split(':')[0];
        // HB-975 addendum 76: the LID-era own alias. The v3
        // creds schema carries no me.lid field, but the alias
        // still decides the own: sender-key slot below.
        const meLidRaw = meRaw['lid'];
        if (typeof meLidRaw === 'string' && meLidRaw.trim().length > 0 && !/\s/.test(meLidRaw)) {
            meLidUser = meLidRaw.split('@')[0]?.split(':')[0];
        }
    }
    const advRaw = raw['advSecretKey'];
    if (advRaw !== undefined) {
        const advInput = keyMaterialInput(advRaw);
        if (advInput === undefined) {
            throw migrationError('bad-creds', 'legacy creds field "advSecretKey" does not carry usable key material', {
                field: 'advSecretKey'
            });
        }
        rawCreds.advSecretKey = advInput;
    }
    // The predecessor `account` object is opaque server-issued account
    // detail: it crosses as the exact JSON bytes, which is the form the
    // v3 opaque account-details field preserves byte-for-byte.
    let accountMoved = false;
    const accountRaw = raw['account'];
    if (isRecord(accountRaw)) {
        // HB-982 addendum 52: a deeply nested account object used
        // to abort the whole conversion with a raw RangeError
        // from JSON.stringify; it is rejected per component now.
        const accountSerialized = serializeRecord(accountRaw);
        if (accountSerialized === undefined) {
            report.add('creds/account-details', 'rejected', 'legacy "account" field nests deeper than the conversion depth cap');
        }
        else {
            rawCreds.accountDetails = Buffer.from(accountSerialized, 'utf8');
            accountMoved = true;
        }
    }
    else if (accountRaw !== undefined) {
        report.add('creds/account-details', 'rejected', 'legacy "account" field is not an object; its bytes cannot be preserved exactly');
    }
    // HB-1035 addendum 6: the session-sync marks cross too, so a
    // migrated registered session can answer its first dirty
    // mark with the recorded clean instead of only storing it.
    // Malformed marks are dropped with a report line, never a
    // conversion failure — the next dirty mark re-seeds them.
    // HB-974 addendum 32: the converter's mark checks mirror
    // the normalization boundary's domains exactly — the
    // epoch-seconds ceiling and the full prop-hash character
    // classes (zero-width, bidi, lone surrogates). A mark past
    // the ceiling or carrying a zero-width character used to
    // pass here and then fail normalizeCredentials as a fatal
    // migration/bad-creds, vetoing the whole account over a
    // mark that re-seeds itself.
    const syncTimestampRaw = raw['lastAccountSyncTimestamp'];
    if (syncTimestampRaw !== undefined) {
        if (typeof syncTimestampRaw === 'number' && Number.isSafeInteger(syncTimestampRaw) && syncTimestampRaw >= 0 && syncTimestampRaw <= creds_js_1.MAX_EPOCH_SECONDS) {
            rawCreds.lastAccountSyncTimestamp = syncTimestampRaw;
        }
        else {
            report.add('creds/account-sync-timestamp', 'rejected', 'legacy "lastAccountSyncTimestamp" is not an epoch-second safe integer within the year-2100 ceiling; the mark re-seeds on the next dirty stanza');
        }
    }
    const propHashRaw = raw['lastPropHash'];
    if (propHashRaw !== undefined) {
        if (typeof propHashRaw === 'string' && propHashRaw.trim().length > 0 && propHashRaw.length <= 256 && !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(propHashRaw)) {
            rawCreds.lastPropHash = propHashRaw;
        }
        else {
            report.add('creds/prop-hash', 'rejected', 'legacy "lastPropHash" is not a clean bounded string; the next props reply re-seeds it');
        }
    }
    let creds;
    try {
        creds = (0, creds_js_1.normalizeCredentials)(rawCreds);
    }
    catch (err) {
        throw migrationError('bad-creds', `legacy credentials failed v3 normalization: ${(0, errors_js_1.safeErrorMessage)(err)}`);
    }
    report.add('creds/identity-key', 'moved', 'signing identity key pair crossed through the v3 normalization boundary');
    report.add('creds/noise-key', 'moved', 'static noise key pair crossed through the v3 normalization boundary');
    report.add('creds/registration-id', 'moved', 'registration id carried over');
    if (rawCreds.me) {
        report.add('creds/me', 'moved', 'own identity info carried over; the migrated session resumes as registered without pairing again');
    }
    else {
        report.add('creds/me', 'lost-accepted', 'no "me" info in legacy creds: the session will need pairing on v3 before it can register');
    }
    if (advRaw !== undefined) {
        report.add('creds/adv-secret-key', 'moved', 'ADV secret crossed through the v3 normalization boundary');
    }
    if (rawCreds.lastAccountSyncTimestamp !== undefined) {
        report.add('creds/account-sync-timestamp', 'moved', 'account-sync mark carried over; the first dirty stanza can be answered with the recorded clean');
    }
    if (rawCreds.lastPropHash !== undefined) {
        report.add('creds/prop-hash', 'moved', 'props hash carried over for the next props query');
    }
    if (accountMoved) {
        report.add('creds/account-details', 'moved', 'account detail object preserved byte-exact as the opaque v3 account-details blob');
    }
    // Signed pre-key lives inside creds.json in the predecessor format.
    let signedPreKey;
    const signedRaw = raw['signedPreKey'];
    if (signedRaw === undefined) {
        report.add('creds/signed-pre-key', 'rejected', 'no signed pre-key in legacy creds; the v3 provider will generate a fresh one');
    }
    else if (!isRecord(signedRaw)) {
        report.add('creds/signed-pre-key', 'rejected', 'legacy signedPreKey is not an object');
    }
    else {
        const pairCandidate = isRecord(signedRaw['keyPair']) ? signedRaw['keyPair'] : signedRaw;
        const pair = pairBytes(pairCandidate, 'signedPreKey');
        const signature = checkedKeyBytes(signedRaw['signature'], 64, 'signedPreKey.signature');
        const keyIdRaw = signedRaw['keyId'];
        const keyId = typeof keyIdRaw === 'number' && Number.isInteger(keyIdRaw) && keyIdRaw >= 1 ? keyIdRaw : 1;
        if (typeof keyIdRaw !== 'number' || !Number.isInteger(keyIdRaw) || keyIdRaw < 1 || keyIdRaw > MAX_PRE_KEY_ID) {
            // HB-923 / HB-923 add. 1: an out-of-provider-range id stored
            // verbatim wedged every provider load, and a missing or
            // malformed keyId (string,
            // negative, fraction, null) used to be silently
            // fabricated as 1 and reported moved, publishing the
            // material under an id the legacy life never issued.
            // Reject it like the out-of-range case below; the
            // provider mints a fresh signed pre-key. Id 0 is in the
            // same class (HB-975 addendum 7): the destination store
            // demands keyId >= 1, so reporting it moved only moved
            // the refusal to apply time, after partial writes.
            report.add('creds/signed-pre-key', 'rejected', 'signed pre-key id is missing or is not an integer inside the provider key id range');
        }
        else if (!pair || !signature) {
            report.add('creds/signed-pre-key', 'rejected', 'legacy signedPreKey does not carry a usable key pair and 64-byte signature');
        }
        else if (!(0, signal_store_js_1.isKeyPairConsistent)(prefixedPublicKey(pair.publicKey), pair.privateKey)) {
            // HB-975 addendum 59 (converter facet): shape is not
            // consistency. A mismatched pair — or a signature
            // that does not verify against the creds identity
            // below — was reported moved and then refused by
            // applyMigration, vetoing the whole account over
            // one component the provider can simply re-mint.
            report.add('creds/signed-pre-key', 'rejected', 'legacy signedPreKey key pair is inconsistent; the v3 provider will generate a fresh one');
        }
        else if (!(0, signal_store_js_1.isCanonicalCurvePoint)(pair.publicKey)) {
            // HB-975 addendum 77: an alias spelling (bit 255
            // set) proves as a pair — the engine masks it —
            // but every destination refuses the non-canonical
            // bytes, so it must not report moved.
            report.add('creds/signed-pre-key', 'rejected', 'legacy signedPreKey public key is not a canonical curve point; the v3 provider will generate a fresh one');
        }
        else if (!signedPreKeySignatureVerifies(pair.publicKey, signature, creds.identityKey.publicKey)) {
            report.add('creds/signed-pre-key', 'rejected', 'legacy signedPreKey signature does not verify against the legacy identity key; the v3 provider will generate a fresh one');
        }
        else {
            signedPreKey = { keyId, keyPair: { publicKey: pair.publicKey, privateKey: pair.privateKey }, signature };
            report.add('creds/signed-pre-key', 'moved', `signed pre-key ${keyId} carried over`);
        }
    }
    // Peer identities pinned in creds (trust-on-first-use records).
    const peerIdentities = [];
    const identitiesRaw = raw['signalIdentities'];
    if (identitiesRaw !== undefined) {
        if (!Array.isArray(identitiesRaw)) {
            report.add('creds/signal-identities', 'rejected', 'legacy signalIdentities is not an array');
        }
        else {
            let moved = 0;
            let rejected = 0;
            let duplicates = 0;
            const seenIdentifiers = new Set();
            for (const entry of identitiesRaw) {
                if (peerIdentities.length >= MAX_PEER_IDENTITIES) {
                    rejected += 1;
                    continue;
                }
                if (!isRecord(entry)) {
                    rejected += 1;
                    continue;
                }
                const identifierRaw = entry['identifier'];
                let identifier;
                if (typeof identifierRaw === 'string' && identifierRaw.length > 0) {
                    identifier = normalizePeerIdentityIdentifier(identifierRaw, undefined);
                }
                else if (isRecord(identifierRaw) && typeof identifierRaw['name'] === 'string' && identifierRaw['name'].length > 0) {
                    identifier = normalizePeerIdentityIdentifier(identifierRaw['name'], identifierRaw['deviceId']);
                }
                const keyBytes = checkedKeyBytes(entry['identityKey'] ?? entry['identifierKey'], 33, 'signalIdentity');
                // HB-975 addendum 14: a 33-byte key without the 0x05
                // type prefix is not a stored identity key — the
                // destination refuses it, so reject the entry here
                // instead of reporting it moved and letting
                // applyMigration refuse the whole result.
                // HB-975 addendum 59: the all-zero point is refused
                // by the destination the same way.
                // HB-975 addendum 67: the destination refuses every
                // small-order point, not only the all-zero one — a
                // non-zero small-order pin reported moved here only
                // refused mid-apply, after creds had landed.
                // HB-975 addendum 71: the canonical domain binds
                // here too — an alias pin reported moved only
                // refused mid-apply, after creds had landed.
                if (identifier === undefined ||
                    !keyBytes ||
                    keyBytes[0] !== 0x05 ||
                    (0, signal_store_js_1.isLowOrderCurvePoint)(keyBytes.subarray(1)) ||
                    !(0, signal_store_js_1.isCanonicalCurvePoint)(keyBytes.subarray(1))) {
                    rejected += 1;
                    continue;
                }
                // A second pin for the same peer must not silently
                // replace the first: the migrated trust record is the
                // first one, and the duplicate is reported as such.
                if (seenIdentifiers.has(identifier)) {
                    duplicates += 1;
                    continue;
                }
                seenIdentifiers.add(identifier);
                peerIdentities.push({ identifier, identityKey: keyBytes });
                moved += 1;
            }
            if (moved > 0) {
                report.add('creds/signal-identities', 'moved', `${moved} pinned peer identit${moved === 1 ? 'y' : 'ies'} carried over`);
            }
            if (rejected > 0) {
                report.add('creds/signal-identities', 'rejected', `${rejected} pinned peer identit${rejected === 1 ? 'y' : 'ies'} had an unusable shape or key`);
            }
            if (duplicates > 0) {
                report.add('creds/signal-identities-duplicates', 'rejected', `${duplicates} pinned peer identit${duplicates === 1 ? 'y' : 'ies'} duplicated an earlier entry for the same peer; the first pin is kept and the duplicate did not overwrite it`);
            }
        }
    }
    // Components with no v3 counterpart: reported, never silently dropped.
    if (raw['pairingEphemeralKeyPair'] !== undefined) {
        report.add('creds/pairing-ephemeral-key-pair', 'lost-accepted', 'an in-flight pairing challenge cannot migrate mid-state-machine; finish pairing on the old line or pair again on v3');
    }
    if (raw['processedHistoryMessages'] !== undefined || raw['accountSyncCounter'] !== undefined) {
        report.add('creds/history-progress', 'lost-accepted', 'history sync progress markers reset on migration; history sync may trigger once more, no account data is lost');
    }
    if (raw['myAppStateKeyId'] !== undefined) {
        report.add('creds/app-state-key-pointer', 'lost-accepted', 'the current-key pointer has no v3 field; the app-state sync keys themselves move as conversion data');
    }
    // HB-966: the next-id counter is NOT lost — it is the only
    // record of ids the legacy life issued whose pre-key files were
    // already consumed, and applyMigration seeds the provider's
    // high-water mark from it. Sanitise at this boundary (finite
    // integer inside the pre-key id space); an unusable shape falls
    // back to the lost-accepted report below.
    const nextPreKeyIdRaw = raw['nextPreKeyId'];
    const nextPreKeyId = typeof nextPreKeyIdRaw === 'number' && Number.isInteger(nextPreKeyIdRaw) && nextPreKeyIdRaw >= 1 && nextPreKeyIdRaw <= 0x7fffffff
        ? nextPreKeyIdRaw
        : undefined;
    if (raw['firstUnuploadedPreKeyId'] !== undefined || nextPreKeyIdRaw !== undefined) {
        report.add('creds/pre-key-counters', 'lost-accepted', 'the counters have no v3 creds field; the pre-keys themselves move, and a usable next-id counter is carried in the result so applyMigration can seed the high-water mark past every id the predecessor already issued');
    }
    const metadataFields = ['platform', 'deviceId', 'phoneId', 'identityId', 'accountSettings', 'backupToken', 'registration'];
    if (metadataFields.some((field) => raw[field] !== undefined)) {
        report.add('creds/device-metadata', 'lost-accepted', 'device/platform metadata fields have no counterpart in the v3 credentials schema and are not needed to resume the session');
    }
    return { creds, ...(signedPreKey ? { signedPreKey } : {}), peerIdentities, meUser, meLidUser, nextPreKeyId };
};
/**
 * Reverse the predecessor session-file identifier encoding, then render
 * the v3 peer address. The device is always explicit (`name.device`,
 * defaulting to device 0 — the primary device a bare legacy
 * identifier names, HB-1027 addendum 10): the signal provider
 * normalizes every peer id to that form before querying the
 * store, so a bare `name` key would never be found.
 */
// The device separator may be ':', '.', or the '-' the legacy
// file-name encoding writes for ':' (session-628222-5@... is
// peer 628222 device 5); the lazy name keeps a hyphenated name
// without a trailing digit run whole.
const PEER_ADDRESS_PART_PATTERN = /^([A-Za-z0-9_-]{1,64}?)(?:[:.-](\d+))?$/;
/**
 * Parse one legacy peer identifier user part into the provider
 * `name.device` form (HB-975 addendum 16). The provider pattern is
 * exact: a peer name, optionally one numeric device segment. A
 * non-numeric trailing segment, an empty middle segment, or extra
 * segments the old split-and-ignore parse silently dropped render
 * an address no provider lookup uses (or a different peer's), so
 * they do not map. A server suffix, when present, must name a user
 * address domain.
 */
const peerAddressFromUserPart = (userPart) => {
    const match = PEER_ADDRESS_PART_PATTERN.exec(userPart);
    if (!match) {
        return undefined;
    }
    // HB-975 addendum 81: the provider canonicalises a
    // purely numeric peer name by stripping leading zeros
    // (HB-1027 addendum 4) — rendering the legacy spelling
    // verbatim stored the session (and every sender-key
    // state through this same parse) at a ghost address no
    // provider lookup ever queries.
    const rawName = match[1];
    const name = /^[0-9]+$/.test(rawName) ? rawName.replace(/^0+(?=[0-9])/, '') : rawName;
    let device = 0;
    if (match[2] !== undefined) {
        // The device is range-sanitised at this boundary: an
        // out-of-range device would render an address the provider
        // rejects, leaving the session under an unreachable key.
        const parsed = deviceFromDigits(match[2]);
        if (parsed === undefined) {
            return undefined;
        }
        device = parsed;
    }
    return `${name}.${device}`;
};
const sessionAddressFromIdentifier = (identifier) => {
    const decoded = identifier.replace(/_/g, '.');
    const atIndex = decoded.indexOf('@');
    if (atIndex >= 0) {
        const suffix = decoded.slice(atIndex + 1);
        // HB-975 addendum 83: hosted accounts name the same
        // user classes under 'hosted'/'hosted.lid' servers
        // (the fold canonicalLidMappingKey already applies)
        // — refusing those suffixes lost every hosted
        // user's session in migration. The rendered
        // address derives from the user part alone, so
        // the hosted forms fold onto the same provider
        // address as their plain twins.
        if (suffix !== 's.whatsapp.net' && suffix !== 'lid' && suffix !== 'hosted' && suffix !== 'hosted.lid') {
            return undefined;
        }
    }
    const userPart = atIndex >= 0 ? decoded.slice(0, atIndex) : decoded;
    return peerAddressFromUserPart(userPart);
};
const convertPreKeyFile = async (dir, name, idText, result, report, seen) => {
    // The id must be a plain decimal in the filename: a loose parse
    // would collapse spellings like `1e20` or a 20-digit id into a
    // fabricated key id the provider never hands out.
    if (!/^\d+$/.test(idText)) {
        report.add(`pre-key/${idText}`, 'rejected', 'pre-key file name does not carry a plain decimal numeric id', name);
        return;
    }
    const keyId = Number.parseInt(idText, 10);
    if (!Number.isSafeInteger(keyId) || keyId < 1 || keyId > MAX_PRE_KEY_ID) {
        report.add(`pre-key/${idText}`, 'rejected', `pre-key id is outside the provider key id range (1-${MAX_PRE_KEY_ID})`, name);
        return;
    }
    if (seen.preKeyIds.has(keyId)) {
        report.add(`pre-key/${keyId}`, 'rejected', 'another pre-key file already produced this key id; the first record is kept and this file does not overwrite it', name);
        return;
    }
    if (result.preKeys.length >= MAX_PRE_KEY_FILES) {
        report.add(`pre-key/${keyId}`, 'rejected', 'pre-key budget of the v3 store is exhausted', name);
        return;
    }
    const read = await readJsonFile(dir, name);
    if (!read.ok || !isRecord(read.value)) {
        report.add(`pre-key/${keyId}`, 'rejected', read.ok ? 'pre-key file is not a JSON object' : read.reason, name);
        return;
    }
    const candidate = isRecord(read.value['keyPair']) ? read.value['keyPair'] : read.value;
    const pair = pairBytes(candidate, `preKey${keyId}`);
    if (!pair) {
        report.add(`pre-key/${keyId}`, 'rejected', 'pre-key file does not carry a usable 32-byte key pair', name);
        return;
    }
    // HB-975 addendum 58: lengths are not consistency. A pair
    // whose halves do not prove each other was reported moved
    // and then refused by applyMigration, vetoing the whole
    // account over one file.
    if (!(0, signal_store_js_1.isKeyPairConsistent)(prefixedPublicKey(pair.publicKey), pair.privateKey)) {
        report.add(`pre-key/${keyId}`, 'rejected', 'pre-key file key pair is inconsistent', name);
        return;
    }
    // HB-975 addendum 77: pair proof masks bit 255, so an
    // alias public key proved consistent here and then
    // refused mid-apply at the store's canonical gate.
    if (!(0, signal_store_js_1.isCanonicalCurvePoint)(pair.publicKey)) {
        report.add(`pre-key/${keyId}`, 'rejected', 'pre-key file public key is not a canonical curve point', name);
        return;
    }
    seen.preKeyIds.add(keyId);
    result.preKeys.push({ keyId, keyPair: { publicKey: pair.publicKey, privateKey: pair.privateKey } });
    report.add(`pre-key/${keyId}`, 'moved', 'one-time pre-key carried over', name);
};
const convertSessionFile = async (dir, name, identifier, result, report, seen) => {
    const address = sessionAddressFromIdentifier(identifier);
    if (address === undefined) {
        report.add(`session/${identifier}`, 'rejected', 'session file identifier does not decode to a peer address with a device in the provider range (0-255)', name);
        return;
    }
    if (seen.sessionAddresses.has(address)) {
        report.add(`session/${address}`, 'rejected', 'another session file already produced this peer address; the first record is kept and this file does not overwrite it', name);
        return;
    }
    if (result.sessions.length >= MAX_SESSION_FILES) {
        report.add(`session/${address}`, 'rejected', 'session budget of the v3 store is exhausted', name);
        return;
    }
    const read = await readJsonFile(dir, name);
    if (!read.ok) {
        report.add(`session/${address}`, 'rejected', read.reason, name);
        return;
    }
    if (!isRecord(read.value)) {
        report.add(`session/${address}`, 'rejected', 'session record is not a JSON object', name);
        return;
    }
    // The engine's session container carries its per-peer entries in
    // `_sessions` as a plain dictionary object, which it iterates
    // unguarded at load time; a present value of any other shape (a
    // string, an array, a number) is one the engine dereferences
    // into a raw failure, so it is rejected at this migration
    // boundary instead of being carried verbatim into the v3 store
    // (HB-636, migration facet). Malformations deeper inside the
    // dictionary remain the provider's load-time concern and surface
    // there as `signal/corrupt-session`.
    if (read.value['_sessions'] !== undefined && !isRecord(read.value['_sessions'])) {
        report.add(`session/${address}`, 'rejected', 'session record carries a "_sessions" field that is not an object', name);
        return;
    }
    // Session records are opaque serialized data to the v3 store: the
    // parsed record is re-serialized verbatim as the stored string.
    // HB-982 addendum 52: a record nested past the depth cap is
    // rejected per file instead of aborting the conversion.
    const serializedSession = serializeRecord(read.value);
    if (serializedSession === undefined) {
        report.add(`session/${address}`, 'rejected', 'session record nests deeper than the conversion depth cap', name);
        return;
    }
    // HB-975 addendum 58: the envelope above is not the record.
    // A session whose entries fail the store's deep-shape guard
    // (no indexInfo, a mismatched base key, an inconsistent
    // ephemeral pair) was reported moved and then refused by
    // applyMigration, vetoing the whole account. Run the same
    // guard applyMigration runs, per file, here.
    try {
        (0, signal_store_js_1.assertSerializedSessionConsistent)(read.value, (reason) => {
            throw new Error(reason);
        });
    }
    catch {
        report.add(`session/${address}`, 'rejected', 'session record does not carry a consistent serialized session', name);
        return;
    }
    seen.sessionAddresses.add(address);
    result.sessions.push({ address, serialized: serializedSession });
    report.add(`session/${address}`, 'moved', 'peer session record carried over verbatim as serialized store data', name);
};
/**
 * The provider's load-time sender-key ranges (its state assertion):
 * a migrated state outside them is rejected by the provider on EVERY
 * load and can never self-heal, so the converter must never emit one
 * (SCAN-X1, the HB-636 pattern). keyId / chain iteration define the
 * chain position and cannot be clamped honestly — out-of-range means
 * the record does not map. Skipped keys are different: the
 * predecessor legitimately accumulated up to its own larger cap, so
 * the newest entries within the provider cap are kept.
 */
const MAX_PROVIDER_KEY_ID = 0xffffffff;
const MAX_PROVIDER_CHAIN_ITERATION = 0x7fffffff;
const MAX_PROVIDER_SKIPPED_MESSAGE_KEYS = 200;
/**
 * Unwrap the envelope the predecessor actually writes for sender-key
 * files (HB-680): the record is serialized to a JSON text, that text
 * is carried as bytes, and the bytes are written through the
 * BufferJSON replacer, so the file content is
 * `{ type: 'Buffer', data: <base64 string | byte array> }` whose
 * payload decodes to the serialized record JSON (an array of states,
 * or a single record object). Anything that is not that envelope
 * crosses unchanged; an envelope whose payload is not JSON text
 * yields undefined, which the caller turns into a rejection.
 */
const unwrapSenderKeyEnvelope = (value) => {
    if (!isRecord(value) || value['type'] !== 'Buffer') {
        return value;
    }
    const data = value['data'];
    let bytes;
    if (typeof data === 'string') {
        const compact = data.replace(/\s+/g, '');
        if (BASE64_SHAPE.test(compact) && compact.length % 4 === 0) {
            bytes = Buffer.from(compact, 'base64');
        }
    }
    else if (isByteArray(data)) {
        bytes = Buffer.from(data);
    }
    if (!bytes) {
        return undefined;
    }
    // HB-1015 addendum 31: the envelope payload takes the
    // same duplicate-key scan as the file parse — a
    // duplicated member inside the serialized record
    // substituted its last spelling in silence.
    const payloadText = bytes.toString('utf8');
    if ((0, stored_json_js_1.storedJsonHasDuplicateKeys)(payloadText)) {
        return undefined;
    }
    try {
        return JSON.parse(payloadText);
    }
    catch {
        return undefined;
    }
};
/** Extract a v3 SenderKeyState from the predecessor serialized sender-key record shape; undefined when the shape does not map. */
const senderKeyStateFromRecord = (value) => {
    const unwrapped = unwrapSenderKeyEnvelope(value);
    if (!isRecord(unwrapped) && !Array.isArray(unwrapped)) {
        return undefined;
    }
    // The predecessor appends each new sender-key generation to the
    // end of its state list (and reads the tail itself), so the LAST
    // state is the current generation (HB-674). Taking the first one
    // migrated a chain the sender had already rotated away from.
    const statesRaw = Array.isArray(unwrapped) ? unwrapped : unwrapped['_senderKeyStates'];
    const chosenState = Array.isArray(statesRaw) ? statesRaw[statesRaw.length - 1] : unwrapped;
    if (!isRecord(chosenState)) {
        return undefined;
    }
    const keyIdRaw = chosenState['senderKeyId'] ?? chosenState['keyId'];
    if (typeof keyIdRaw !== 'number' || !Number.isInteger(keyIdRaw) || keyIdRaw < 0 || keyIdRaw > MAX_PROVIDER_KEY_ID) {
        return undefined;
    }
    const chainRaw = chosenState['senderChainKey'];
    if (!isRecord(chainRaw)) {
        return undefined;
    }
    const iterationRaw = chainRaw['iteration'];
    const chainKey = checkedKeyBytes(chainRaw['seed'], 32, 'senderChainKey.seed');
    if (typeof iterationRaw !== 'number' || !Number.isInteger(iterationRaw) || iterationRaw < 0 || iterationRaw > MAX_PROVIDER_CHAIN_ITERATION || !chainKey) {
        return undefined;
    }
    const signingRaw = chosenState['senderSigningKey'];
    if (!isRecord(signingRaw)) {
        return undefined;
    }
    const signingPairCandidate = isRecord(signingRaw['keyPair']) ? signingRaw['keyPair'] : signingRaw;
    const signingPublicRaw = signingPairCandidate['public'] ?? signingPairCandidate['pubKey'];
    let signingPublicKey = checkedKeyBytes(signingPublicRaw, 33, 'senderSigningKey.public');
    if (signingPublicKey && signingPublicKey[0] !== 0x05) {
        // HB-975 addendum 14: a 33-byte signing key without the
        // 0x05 type prefix is refused by every destination load;
        // the entry does not map.
        return undefined;
    }
    if (!signingPublicKey) {
        // HB-680 addendum 1: the predecessor also stores the signing
        // public key in its raw 32-byte form and normalises it to
        // the 33-byte prefixed form when loading (its
        // getSigningKeyPublic prefixes 0x05) — the same translation
        // HB-608 applies to signed pre-keys in applyMigration. A
        // 32-byte key is therefore translatable, not rejectable;
        // only lengths other than 32/33 fail the state.
        const rawPublicKey = checkedKeyBytes(signingPublicRaw, 32, 'senderSigningKey.public');
        if (rawPublicKey) {
            signingPublicKey = Buffer.concat([Buffer.from([0x05]), rawPublicKey]);
        }
    }
    if (!signingPublicKey) {
        return undefined;
    }
    // HB-975 addendum 59: the all-zero point is not a signing
    // public key — every destination load refuses it, so the
    // entry does not map.
    // HB-975 addendum 67: every small-order point is refused the
    // same way — a receive-only state carrying one reported
    // moved here only refused mid-apply, after creds had landed.
    // HB-975 addendum 71: an alias signing point is refused
    // by the destination the same way (see the pin facet).
    if ((0, signal_store_js_1.isLowOrderCurvePoint)(signingPublicKey.subarray(1)) || !(0, signal_store_js_1.isCanonicalCurvePoint)(signingPublicKey.subarray(1))) {
        return undefined;
    }
    const state = {
        keyId: keyIdRaw,
        iteration: iterationRaw,
        chainKey,
        signingPublicKey,
        skippedMessageKeys: []
    };
    // HB-975 addendum 16: a signing private key that is present
    // but unusable must reject the entry — silently dropping it
    // reported a moved state whose own-chain sends could never
    // sign. Only an absent private key maps to a receive-only state.
    const signingPrivateRaw = signingPairCandidate['private'] !== undefined ? signingPairCandidate['private'] : signingPairCandidate['privKey'];
    if (signingPrivateRaw !== undefined) {
        const signingPrivate = checkedKeyBytes(signingPrivateRaw, 32, 'senderSigningKey.private');
        if (!signingPrivate) {
            return undefined;
        }
        state.signingPrivateKey = signingPrivate;
    }
    const messageKeysRaw = chosenState['senderMessageKeys'];
    // HB-975 addendum 63: a present-but-not-array
    // senderMessageKeys used to fall through to an empty
    // skipped list and report moved — the skipped keys
    // vanished with no report line, and late messages at
    // those iterations could never decrypt after migration.
    // A present unusable field rejects the entry, like the
    // signing-private facet above; only an absent field maps
    // to an empty list.
    if (messageKeysRaw !== undefined && !Array.isArray(messageKeysRaw)) {
        return undefined;
    }
    if (Array.isArray(messageKeysRaw)) {
        // HB-975 addendum 13: two skipped entries for one iteration
        // are a replay hole the destination refuses — keep the
        // first and drop the duplicate here, per entry, instead
        // of reporting the state moved and letting applyMigration
        // refuse the whole migration over one repeated iteration.
        const seenSkippedIterations = new Set();
        // HB-627 addendum 29: a skipped entry with a valid
        // iteration behind the chain whose seed is unusable
        // (truncated, wrong shape) was dropped in silence —
        // the redelivery at that iteration then classified
        // as a replay instead of drawing redistribution.
        // Record those iterations as evicted, exactly like
        // the cap truncation below records its drops.
        const corruptDroppedIterations = [];
        for (const entry of messageKeysRaw) {
            if (!isRecord(entry)) {
                continue;
            }
            const entryIteration = entry['iteration'];
            const messageKey = checkedKeyBytes(entry['seed'], 32, 'senderMessageKey.seed');
            // A skipped key at or ahead of the chain iteration is
            // not a state the provider can load (its guard refuses
            // it as a replay hole): production only buffers skipped
            // keys BEHIND the chain position. Drop such entries
            // here, like the out-of-range ones, instead of reporting
            // a moved state that wedges on every load.
            if (typeof entryIteration === 'number' &&
                Number.isInteger(entryIteration) &&
                entryIteration >= 0 &&
                entryIteration < iterationRaw &&
                !seenSkippedIterations.has(entryIteration)) {
                seenSkippedIterations.add(entryIteration);
                if (messageKey) {
                    state.skippedMessageKeys.push({ iteration: entryIteration, messageKey });
                }
                else {
                    corruptDroppedIterations.push(entryIteration);
                }
            }
        }
        // HB-975 addendum 86: the provider's consistency
        // guard demands ascending iterations, but only the
        // over-cap branch below sorted — an unsorted list
        // within the cap rejected the whole state although
        // the same entries sorted salvage cleanly. Sort
        // before the guard, like the truncation branch.
        state.skippedMessageKeys.sort((a, b) => a.iteration - b.iteration);
        if (state.skippedMessageKeys.length > MAX_PROVIDER_SKIPPED_MESSAGE_KEYS) {
            // Keep the newest skipped keys (highest iterations): they
            // cover the most recent out-of-order deliveries, and the
            // provider cap makes the oldest ones unreachable anyway.
            // HB-627 addendum 23: the dropped iterations are
            // recorded as evicted — without the watermark a
            // redelivery at a dropped iteration classified as
            // a replay and vanished with no recovery signal.
            const dropped = state.skippedMessageKeys.slice(0, state.skippedMessageKeys.length - MAX_PROVIDER_SKIPPED_MESSAGE_KEYS);
            state.skippedMessageKeys = state.skippedMessageKeys.slice(-MAX_PROVIDER_SKIPPED_MESSAGE_KEYS);
            for (const entry of dropped) {
                corruptDroppedIterations.push(entry.iteration);
            }
        }
        if (corruptDroppedIterations.length > 0) {
            // HB-627 addendum 25: sparse dropped iterations
            // built one range each — past the 256-range cap
            // the consistency guard rejected the whole state
            // although mergeEvictedRanges coarsens ranges to
            // the cap by bridging the smallest gaps.
            // HB-627 addendum 29: the corrupt-seed drops join
            // the same record. A coarsened bridge may span a
            // retained slot, which the guard refuses, so the
            // merged ranges split back around retained
            // iterations; the watermark is the largest range
            // end behind the oldest retained entry (the
            // addendum 26 coherence rule), and ranges alone
            // carry the record when no end sits behind it.
            const merged = (0, signal_store_js_1.mergeEvictedRanges)(corruptDroppedIterations.map((iteration) => ({ from: iteration, through: iteration })));
            const ranges = [];
            for (const range of merged) {
                let from = range.from;
                for (const entry of state.skippedMessageKeys) {
                    if (entry.iteration > range.through) {
                        break;
                    }
                    if (entry.iteration >= from) {
                        if (from <= entry.iteration - 1) {
                            ranges.push({ from, through: entry.iteration - 1 });
                        }
                        from = entry.iteration + 1;
                    }
                }
                if (from <= range.through) {
                    ranges.push({ from, through: range.through });
                }
            }
            // Splitting around retained slots can push the
            // count back past the guard's range cap; coarsen
            // again over gaps that hold no retained slot
            // (at most 200 retained slots leave such a gap
            // whenever the count exceeds the cap).
            while (ranges.length > 256) {
                let bestAt = -1;
                let bestGap = Number.POSITIVE_INFINITY;
                for (let at = 0; at + 1 < ranges.length; at += 1) {
                    const left = ranges[at];
                    const right = ranges[at + 1];
                    const gap = right.from - left.through - 1;
                    const bridgeCoversRetained = state.skippedMessageKeys.some((entry) => entry.iteration > left.through && entry.iteration < right.from);
                    if (!bridgeCoversRetained && gap < bestGap) {
                        bestGap = gap;
                        bestAt = at;
                    }
                }
                if (bestAt < 0) {
                    break;
                }
                const left = ranges[bestAt];
                const right = ranges[bestAt + 1];
                ranges.splice(bestAt, 2, { from: left.from, through: right.through });
            }
            if (ranges.length > 0) {
                state.skippedEvictedRanges = ranges;
                const oldestRetained = state.skippedMessageKeys[0]?.iteration;
                let watermark;
                for (const range of ranges) {
                    if (oldestRetained === undefined || range.through < oldestRetained) {
                        watermark = watermark === undefined ? range.through : Math.max(watermark, range.through);
                    }
                }
                if (watermark !== undefined) {
                    state.skippedEvictedThrough = watermark;
                }
            }
        }
    }
    // HB-975 addendum 61: shape is not consistency. A signing
    // private key that is not the pair of the signing public
    // key was reported moved and then refused by
    // applyMigration, vetoing the whole account. Run the same
    // consistency guard applyMigration runs, per file, here.
    try {
        (0, signal_store_js_1.assertSenderKeyStateConsistent)(state, (reason) => {
            throw new Error(reason);
        });
    }
    catch {
        return undefined;
    }
    return state;
};
const convertSenderKeyFile = async (dir, name, rest, ownUsers, result, report, seen) => {
    const separator = rest.indexOf('__');
    if (separator <= 0) {
        report.add(`sender-key/${rest}`, 'rejected', 'sender-key file name does not carry a group and sender', name);
        return;
    }
    if (result.senderKeys.length >= MAX_SENDER_KEY_FILES) {
        report.add(`sender-key/${rest}`, 'rejected', 'sender-key budget of the v3 store is exhausted', name);
        return;
    }
    const groupId = rest.slice(0, separator);
    const sender = rest.slice(separator + 2);
    // HB-975 addendum 78: a JID-shaped group id must carry
    // the provider's canonical digit form — a leading-zero
    // spelling landed under a state key no provider lookup
    // can construct.
    // HB-975 addendum 16: the group id and sender name become the
    // provider's sender-key state key verbatim. Mirror the
    // provider's group-id shape (non-empty, bounded, no forbidden
    // characters, a JID-shaped id must be a group address) and the
    // peer-address pattern for the sender, so a state never lands
    // under a key the provider cannot construct — or that the
    // store refuses after earlier migration writes landed.
    if (groupId.length === 0 ||
        groupId.length > 256 ||
        STORE_KEY_FORBIDDEN_CHARS.test(groupId) ||
        (groupId.includes('@') && !/^(?:0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*))?@g\.us$/.test(groupId))) {
        report.add(`sender-key/${rest}`, 'rejected', 'sender-key file name does not carry a usable group id', name);
        return;
    }
    const senderAtIndex = sender.indexOf('@');
    if (senderAtIndex >= 0) {
        // HB-975 addendum 83: the legacy file encoding
        // writes '.' as '_' (hosted_lid), decoded here
        // like sessionAddressFromIdentifier decodes it —
        // hosted sender spellings fold onto the same
        // provider address as their plain twins.
        const senderSuffix = sender.slice(senderAtIndex + 1).replace(/_/g, '.');
        if (senderSuffix !== 's.whatsapp.net' && senderSuffix !== 'lid' && senderSuffix !== 'hosted' && senderSuffix !== 'hosted.lid') {
            report.add(`sender-key/${groupId}`, 'rejected', 'sender-key sender does not name a user address', name);
            return;
        }
    }
    const senderUserPart = senderAtIndex >= 0 ? sender.slice(0, senderAtIndex) : sender;
    const senderAddress = peerAddressFromUserPart(senderUserPart.replace(/_/g, '.'));
    if (senderAddress === undefined) {
        report.add(`sender-key/${groupId}`, 'rejected', 'sender-key sender does not decode to a peer address with a device in the provider range (0-255)', name);
        return;
    }
    const read = await readJsonFile(dir, name);
    if (!read.ok) {
        report.add(`sender-key/${groupId}`, 'rejected', read.reason, name);
        return;
    }
    const state = senderKeyStateFromRecord(read.value);
    if (!state) {
        report.add(`sender-key/${groupId}`, 'rejected', 'sender-key record shape does not map onto the v3 sender-key state; the group key will be redistributed naturally on the next group message', name);
        return;
    }
    const senderName = senderAddress.slice(0, senderAddress.lastIndexOf('.'));
    // The peer form always carries the device explicitly (`name.device`,
    // defaulting to device 1), matching the key the provider queries.
    // HB-975 addendum 76: every own alias (me.id, me.lid, and
    // the converted mapping counterparts) names our chain —
    // comparing me.id alone filed an own LID-era chain under
    // a peer slot the provider never reads for own sends.
    const stateKey = ownUsers.has(senderName) ? `own:${groupId}` : `peer:${groupId}:${senderAddress}`;
    if (seen.senderKeyStates.has(stateKey)) {
        report.add(`sender-key/${groupId}`, 'rejected', `another sender-key file already produced the store key "${stateKey}"; the first state is kept and this file does not overwrite it`, name);
        return;
    }
    seen.senderKeyStates.add(stateKey);
    result.senderKeys.push({ stateKey, state });
    // HB-627 addendum 23: a truncation past the provider
    // skipped-key cap names its dropped count in the report.
    const droppedSkipped = (state.skippedEvictedRanges ?? []).reduce((total, range) => total + (range.through - range.from + 1), 0);
    report.add(`sender-key/${groupId}`, 'moved', `group sender-key state carried over under store key "${stateKey}"${droppedSkipped > 0 ? `; ${droppedSkipped} oldest skipped keys past the provider cap were evicted and recorded in the eviction watermark` : ''}`, name);
};
/**
 * Decode the key id carried by an app-state-sync-key filename stem
 * (HB-663). The predecessor writes the id as standard base64 into the
 * file NAME, escaping `/` as `__` (and `:` as `-`) so the name is
 * filesystem-safe. That escape must be reversed BEFORE decoding:
 * feeding the stem to a generic base64url decoder turns every `__`
 * back into two `/` characters and shifts the whole stream, which
 * either rejects the key or silently corrupts its id. A base64url or
 * unpadded spelling of the id is also accepted, for stems produced by
 * writers that did not apply the filename escape.
 */
const appStateKeyIdBytes = (stem) => {
    // A stem carrying `-` cannot be the predecessor's escaped form
    // (its only `-` source is a `:` escape, which a base64 key id
    // never contains), so it is read as base64url: each `-`/`_` maps
    // to `+`/`/` individually. Without `-`, the predecessor form
    // wins: `__` collapses back to the single `/` it escaped, and any
    // remaining lone `_` is read as a base64url `/`.
    const compact = stem.includes('-')
        ? stem.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
        : stem.replace(/__/g, '/').replace(/\s+/g, '').replace(/_/g, '/');
    if (!BASE64_SHAPE.test(compact) || compact.length % 4 === 1) {
        return undefined;
    }
    const padded = compact + '='.repeat((4 - (compact.length % 4)) % 4);
    const bytes = Buffer.from(padded, 'base64');
    return bytes.length > 0 ? bytes : undefined;
};
const convertAppStateKeyFile = async (dir, name, keyId, result, report, seen) => {
    if (result.appStateSyncKeys.length >= MAX_APP_STATE_KEYS) {
        report.add(`app-state-sync-key/${keyId}`, 'rejected', 'app-state sync key budget is exhausted', name);
        return;
    }
    const read = await readJsonFile(dir, name);
    if (!read.ok) {
        report.add(`app-state-sync-key/${keyId}`, 'rejected', read.reason, name);
        return;
    }
    const keyData = isRecord(read.value) ? bytesFromJsonValue(read.value['keyData']) : bytesFromJsonValue(read.value);
    const keyIdBytes = appStateKeyIdBytes(keyId);
    // HB-975 addendum 75: the creds boundary holds keyData
    // at exactly 32 non-zero bytes and the key id within
    // its byte cap — a 64-byte keyData reported moved here
    // only vetoed the whole migration at apply time.
    if (!keyData ||
        keyData.length !== MAX_APP_STATE_KEY_DATA_BYTES ||
        keyData.every((byte) => byte === 0) ||
        !keyIdBytes ||
        keyIdBytes.length > 1024) {
        report.add(`app-state-sync-key/${keyId}`, 'rejected', 'app-state sync key file does not carry usable key data', name);
        return;
    }
    // The stored keyId is the true base64 re-encoded from the decoded
    // bytes (HB-663), never the filename stem: the stem carries the
    // predecessor's filename escaping, which is not valid base64 for
    // any key id whose encoding contains a `/`.
    const canonicalKeyId = Buffer.from(keyIdBytes).toString('base64');
    // HB-991: two filename spellings can decode to the same key id
    // (padded vs unpadded stem); dedup on the canonical id like
    // every other collection, first entry wins, instead of
    // carrying two entries whose later application would silently
    // overwrite the first key.
    if (seen.appStateKeyIds.has(canonicalKeyId)) {
        report.add(`app-state-sync-key/${keyId}`, 'rejected', 'another app-state sync key file already produced this key id; the first key is kept and this file does not overwrite it', name);
        return;
    }
    seen.appStateKeyIds.add(canonicalKeyId);
    result.appStateSyncKeys.push({ keyId: canonicalKeyId, keyIdBytes, keyData });
    report.add(`app-state-sync-key/${keyId}`, 'moved', 'app-state sync key carried over; applyMigration writes it into the persisted creds app-state keys', name);
};
const convertAppStateVersionFile = async (dir, name, collection, result, report) => {
    if (result.appStateSyncVersions.length >= MAX_APP_STATE_VERSIONS) {
        report.add(`app-state-sync-version/${collection}`, 'rejected', 'app-state version budget is exhausted', name);
        return;
    }
    const read = await readJsonFile(dir, name);
    if (!read.ok || !isRecord(read.value)) {
        report.add(`app-state-sync-version/${collection}`, 'rejected', read.ok ? 'app-state version file is not a JSON object' : read.reason, name);
        return;
    }
    const versionRaw = read.value['version'];
    // HB-974 addendum 13: the collection version is a
    // counter in a written domain — a value past the
    // safe-integer bound (9007199254740993) used to move
    // float-rounded to 9007199254740992 in both the version
    // field and the serialized record, a version the source
    // never stated. A present-but-out-of-domain version
    // rejects the record; an absent one keeps the old
    // version-less carry-over.
    const version = typeof versionRaw === 'number' && Number.isSafeInteger(versionRaw) && versionRaw >= 0 && versionRaw <= MAX_APP_STATE_VERSION
        ? versionRaw
        : undefined;
    if (versionRaw !== undefined && version === undefined) {
        report.add(`app-state-sync-version/${collection}`, 'rejected', 'app-state version is outside the safe-integer version domain', name);
        return;
    }
    // HB-975 addendum 75: the record crosses only inside the
    // creds domain applyMigration enforces — a collection
    // name outside the creds pattern, a hash that is not
    // 128 bytes, or an indexValueMap entry that is not a
    // canonical 32-byte MAC pair reported moved here and
    // then vetoed the whole migration at apply time. An
    // absent version keeps the version-less carry-over only
    // when the rest of the record is in domain; apply
    // refuses a version-less record, so it rejects here.
    // HB-975 addendum 84: judge the donor shapes decoded
    // (double-encoded hash, valueMac-wrapped map values)
    // and carry the record across NORMALISED — the
    // verbatim serialized record would hand applyMigration
    // the same shapes its canonical gate refuses.
    const hashBytes = appStateHashBytes(read.value['hash']);
    const indexValueMapRaw = read.value['indexValueMap'];
    let indexValueMapValid = isRecord(indexValueMapRaw) && Object.keys(indexValueMapRaw).length <= 16_384;
    const normalizedMap = {};
    if (indexValueMapValid) {
        for (const mapKey of Object.keys(indexValueMapRaw)) {
            const mapKeyBytes = bytesFromJsonValue(mapKey);
            const mapValueBytes = appStateMacBytes(indexValueMapRaw[mapKey]);
            if (!mapKeyBytes || mapKeyBytes.length !== 32 || mapKeyBytes.toString('base64') !== mapKey || !mapValueBytes || mapValueBytes.length !== 32) {
                indexValueMapValid = false;
                break;
            }
            normalizedMap[mapKey] = mapValueBytes.toString('base64');
        }
    }
    // HB-975 addendum 84: the normalised record carries
    // only version/hash/indexValueMap — a foreign key is
    // refused here by name rather than dropped in silence
    // (applyMigration's closed key set, judged at convert
    // time like the rest of the domain).
    const hasForeignKey = Object.keys(read.value).some((recordKey) => recordKey !== 'version' && recordKey !== 'hash' && recordKey !== 'indexValueMap');
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(collection) ||
        version === undefined ||
        !hashBytes ||
        hashBytes.length !== 128 ||
        !indexValueMapValid ||
        hasForeignKey) {
        report.add(`app-state-sync-version/${collection}`, 'rejected', 'app-state version record is outside the creds app-state domain (collection name, version, 128-byte hash, canonical MAC map)', name);
        return;
    }
    // HB-982 addendum 52: same depth guard as the session record.
    // HB-975 addendum 84: the serialized record is the
    // normalised one (canonical base64 hash + bare MAC
    // values) so applyMigration's gate judges the same
    // bytes this gate accepted.
    const serializedVersion = serializeRecord({
        version,
        hash: hashBytes.toString('base64'),
        indexValueMap: normalizedMap
    });
    if (serializedVersion === undefined) {
        report.add(`app-state-sync-version/${collection}`, 'rejected', 'app-state version record nests deeper than the conversion depth cap', name);
        return;
    }
    result.appStateSyncVersions.push({ collection, ...(version !== undefined ? { version } : {}), serialized: serializedVersion });
    report.add(`app-state-sync-version/${collection}`, 'moved', 'app-state collection version carried over; applyMigration writes it into the persisted creds app-state collections', name);
};
/** True when a rendered PN/LID pair has the address shapes the identity map requires (numeric users, PN server first, LID server second). */
const isValidLidMappingPair = (pnJid, lidJid) => {
    // HB-975 addendum 10: the identity map bounds user parts to
    // 1-32 digits; an unbounded digit check let a 33-digit user
    // through conversion and apply pre-validation, to be refused
    // by link() only after every other write had landed.
    // HB-975 addendum 79: the mirror must carry the identity
    // map's canonical domain whole — a leading-zero user (and
    // user "0", HB-1027 addendum 8) passed the digit check
    // here, landed every write, and only then met link()'s
    // refusal, stranding the migration half-applied.
    const numericUser = (jid) => /^[1-9][0-9]{0,31}$/.test(jid.split('@')[0]?.split(':')[0] ?? '');
    return (0, identity_js_1.classifyAddress)(pnJid) === 'user-pn' && (0, identity_js_1.classifyAddress)(lidJid) === 'user-lid' && numericUser(pnJid) && numericUser(lidJid);
};
/**
 * HB-975 addendum 80: the identity map keys pairs by their
 * canonical form (device stripped, hosted servers folded to
 * the plain class), so collision dedup must judge that form
 * too — raw-string dedup let '628111@hosted' beside
 * '628111@s.whatsapp.net' through as a second mapping, and
 * the later link silently displaced the first pair while the
 * summary counted both.
 */
const canonicalLidMappingKey = (jid) => {
    const user = jid.split('@')[0]?.split(':')[0] ?? '';
    const server = jid.split('@')[1] ?? '';
    const folded = server === 'hosted' ? 's.whatsapp.net' : server === 'hosted.lid' ? 'lid' : server;
    return `${user}@${folded}`;
};
const convertLidMappingFile = async (dir, name, pn, result, report, seen) => {
    // The predecessor writes a `<lid>_reverse` bookkeeping file beside
    // every forward mapping (its content is the forward pair read
    // backwards). It is not a mapping of its own: skip it explicitly in
    // the report instead of linking a ghost pair.
    if (pn.endsWith('_reverse')) {
        report.add(`lid-mapping/${pn}`, 'lost-accepted', 'reverse bookkeeping file for a forward LID mapping; it carries no mapping of its own and is skipped', name);
        return;
    }
    if (result.lidMappings.length >= MAX_LID_MAPPINGS) {
        report.add(`lid-mapping/${pn}`, 'rejected', 'LID mapping budget is exhausted', name);
        return;
    }
    const read = await readJsonFile(dir, name);
    if (!read.ok) {
        report.add(`lid-mapping/${pn}`, 'rejected', read.reason, name);
        return;
    }
    let lid;
    if (typeof read.value === 'string' && read.value.length > 0) {
        lid = read.value;
    }
    else if (isRecord(read.value) && typeof read.value['lid'] === 'string' && read.value['lid'].length > 0) {
        lid = read.value['lid'];
    }
    if (lid === undefined) {
        report.add(`lid-mapping/${pn}`, 'rejected', 'LID mapping file does not carry a LID value', name);
        return;
    }
    const pnJid = pn.includes('@') ? pn : `${pn}@s.whatsapp.net`;
    const lidJid = lid.includes('@') ? lid : `${lid}@lid`;
    if (!isValidLidMappingPair(pnJid, lidJid)) {
        report.add(`lid-mapping/${pn}`, 'rejected', 'LID mapping does not carry a valid phone-number/LID address pair; it is rejected here instead of failing the whole migration when applied', name);
        return;
    }
    // A pair sharing either side with an earlier mapping would displace
    // that mapping when linked (the identity map cleans up the stale
    // reverse entry), so the collision is rejected here instead of
    // silently dropping the first pair at apply time.
    if (seen.lidPns.has(canonicalLidMappingKey(pnJid)) || seen.lidLids.has(canonicalLidMappingKey(lidJid))) {
        report.add(`lid-mapping/${pn}`, 'rejected', 'LID mapping shares a phone-number or LID side with an earlier mapping; the first pair is kept and this one does not displace it', name);
        return;
    }
    seen.lidPns.add(canonicalLidMappingKey(pnJid));
    seen.lidLids.add(canonicalLidMappingKey(lidJid));
    result.lidMappings.push({ pnJid, lidJid });
    report.add(`lid-mapping/${pn}`, 'moved', 'LID<->PN mapping carried over as conversion data; applied when the caller supplies an identity map', name);
};
/** HB-975 addendum 76: every user part naming this account — me.id, me.lid, and the converted LID<->PN counterparts of either. */
const ownUserAliases = (credsOutcome, lidMappings) => {
    const aliases = new Set();
    if (credsOutcome.meUser !== undefined) {
        aliases.add(credsOutcome.meUser);
    }
    if (credsOutcome.meLidUser !== undefined) {
        aliases.add(credsOutcome.meLidUser);
    }
    for (const mapping of lidMappings) {
        const pnUser = mapping.pnJid.split('@')[0]?.split(':')[0];
        const lidUser = mapping.lidJid.split('@')[0]?.split(':')[0];
        if (pnUser !== undefined && lidUser !== undefined && (aliases.has(pnUser) || aliases.has(lidUser))) {
            aliases.add(pnUser);
            aliases.add(lidUser);
        }
    }
    return aliases;
};
/**
 * Convert a predecessor multi-file auth-state directory into a
 * store-ready v3 migration result. Pure with respect to the v3
 * stores: nothing is written anywhere; use `applyMigration` to apply
 * the result. Fatal credential problems throw a KernelError with a
 * stable `migration/*` code; per-entity problems land in the report.
 */
const convertLegacyAuthState = async (sourceDir) => {
    if (typeof sourceDir !== 'string' || sourceDir.length === 0) {
        throw migrationError('bad-source', 'a source directory path is required');
    }
    let dirStat;
    try {
        dirStat = await node_fs_1.promises.stat(sourceDir);
    }
    catch {
        throw migrationError('source-not-found', `legacy auth-state source directory does not exist: ${sourceDir}`, { sourceDir });
    }
    if (!dirStat.isDirectory()) {
        throw migrationError('source-not-found', `legacy auth-state source is not a directory: ${sourceDir}`, { sourceDir });
    }
    const report = createReportSink();
    const credsOutcome = await convertCreds(sourceDir, report);
    const result = {
        creds: credsOutcome.creds,
        ...(credsOutcome.nextPreKeyId !== undefined ? { nextPreKeyId: credsOutcome.nextPreKeyId } : {}),
        preKeys: [],
        ...(credsOutcome.signedPreKey ? { signedPreKey: credsOutcome.signedPreKey } : {}),
        sessions: [],
        peerIdentities: credsOutcome.peerIdentities,
        senderKeys: [],
        appStateSyncKeys: [],
        appStateSyncVersions: [],
        lidMappings: [],
        report: report.entries
    };
    let names;
    try {
        // HB-982 addendum 45: enumerate through a capped walk —
        // readdir materialised and sorted every entry of an
        // arbitrarily large source directory before any budget
        // could refuse it. Past the enumeration cap the source
        // is refused whole (structured), never silently
        // truncated to an arbitrary subset of its entities.
        names = [];
        const directory = await node_fs_1.promises.opendir(sourceDir);
        try {
            for await (const entry of directory) {
                names.push(entry.name);
                if (names.length > MAX_DIRECTORY_ENTRIES) {
                    throw migrationError('source-too-large', `legacy auth-state source directory holds more than ${MAX_DIRECTORY_ENTRIES} entries`, { sourceDir });
                }
            }
        }
        finally {
            await directory.close().catch(() => { });
        }
        names.sort();
    }
    catch (err) {
        if (isKernelError(err)) {
            throw err;
        }
        throw migrationError('source-not-found', `legacy auth-state source directory cannot be listed: ${(0, errors_js_1.safeErrorMessage)(err)}`);
    }
    const seen = createDestinationKeys();
    for (const name of names) {
        if (name === 'creds.json' || !name.endsWith('.json')) {
            if (name !== 'creds.json') {
                report.add(`file/${name}`, 'lost-accepted', 'not part of the predecessor auth-state format; process caches are rebuilt at runtime');
            }
            continue;
        }
        const stem = name.slice(0, -'.json'.length);
        if (stem.startsWith('pre-key-')) {
            await convertPreKeyFile(sourceDir, name, stem.slice('pre-key-'.length), result, report, seen);
        }
        else if (stem.startsWith('session-')) {
            await convertSessionFile(sourceDir, name, stem.slice('session-'.length), result, report, seen);
        }
        else if (stem.startsWith('sender-key-')) {
            // HB-975 addendum 76: the sorted enumeration converts
            // lid-mapping files before sender-key files, so the
            // mapping counterparts of the own aliases are known
            // here; the post-loop re-key below covers any order.
            await convertSenderKeyFile(sourceDir, name, stem.slice('sender-key-'.length), ownUserAliases(credsOutcome, result.lidMappings), result, report, seen);
        }
        else if (stem.startsWith('app-state-sync-key-')) {
            await convertAppStateKeyFile(sourceDir, name, stem.slice('app-state-sync-key-'.length), result, report, seen);
        }
        else if (stem.startsWith('app-state-sync-version-')) {
            await convertAppStateVersionFile(sourceDir, name, stem.slice('app-state-sync-version-'.length), result, report);
        }
        else if (stem.startsWith('lid-mapping-')) {
            await convertLidMappingFile(sourceDir, name, stem.slice('lid-mapping-'.length), result, report, seen);
        }
        else {
            report.add(`file/${name}`, 'lost-accepted', 'unrecognized auth-state file; process caches are rebuilt at runtime and nothing account-bearing is lost');
        }
    }
    // HB-975 addendum 76: order-proof own-slot re-key — a
    // sender-key state converted before its own-alias
    // mapping was known still lands in the own: slot. A
    // re-key colliding with an existing own state keeps
    // the first own state and reports the collision.
    const finalOwnUsers = ownUserAliases(credsOutcome, result.lidMappings);
    const keptSenderKeys = [];
    for (const senderKey of result.senderKeys) {
        const peerMatch = /^peer:([^:]+):(.+)\.(\d+)$/.exec(senderKey.stateKey);
        if (peerMatch && finalOwnUsers.has(peerMatch[2])) {
            const ownKey = `own:${peerMatch[1]}`;
            if (keptSenderKeys.some((kept) => kept.stateKey === ownKey)) {
                report.add(`sender-key/${peerMatch[1]}`, 'rejected', `own sender-key state under the LID alias collides with the own state already kept under store key "${ownKey}"`);
                continue;
            }
            senderKey.stateKey = ownKey;
        }
        keptSenderKeys.push(senderKey);
    }
    result.senderKeys = keptSenderKeys;
    result.preKeys.sort((a, b) => a.keyId - b.keyId);
    report.finalize();
    return result;
};
exports.convertLegacyAuthState = convertLegacyAuthState;
/**
 * Apply a conversion result to caller-supplied v3 stores: credentials
 * to the CredsStore, identity/registration/pre-keys/signed pre-key/
 * sessions/peer identities/sender keys to the SignalStore, and LID
 * mappings to the IdentityMap when one is supplied. App-state sync
 * keys and versions have no v3 store slot yet and stay in the result
 * for the host (see the note on MigrationResult).
 *
 * The target stores must be EMPTY (HB-975 addendum 60): applying
 * into a store that already holds an account would overwrite its
 * creds and identity while its pre-keys, sessions, pins and
 * sender-key states survived under the new identity. A non-empty
 * target is refused with `migration/bad-targets` before the first
 * write; clear the target store first.
 */
// HB-975 addendum 90: the in-flight latch lives ON the target
// store instances (a Symbol.for key, shared across the dual
// ESM/CJS copies) — module-level state would not serialize
// applies issued through the other copy.
const APPLY_IN_FLIGHT = Symbol.for('aunucore.migration.applyInFlight');
// HB-975 addendum 93 (fix1700): sub-stores over one
// backend and namespace expose their shared backend
// identity under this key (the auth-state registry's
// chains object). The latch claims that identity when
// present, so sibling wrappers serialize against each
// other; a store without one is claimed by its own
// identity, the addendum-90 shape.
const BACKEND_IDENTITY = Symbol.for('aunucore.migration.backendIdentity');
const latchIdentityOf = (ref) => {
    const identity = ref[BACKEND_IDENTITY];
    return identity !== null && typeof identity === 'object' ? identity : ref;
};
const applyMigration = async (result, targets) => {
    // HB-975 addendum 90: two overlapping applies to the same
    // targets both passed the emptiness proof and merged two
    // accounts record by record. Claim both targets for the
    // whole proof-to-last-save span; a second apply refuses
    // bad-targets while the first is in flight. Unreadable
    // targets fall through to the inner snapshot's own
    // bad-targets verdict.
    let claimed = [];
    let preRead;
    try {
        const credsRef = targets && typeof targets === 'object' && probeIsArray(targets) === false ? targets.credsStore : undefined;
        const signalRef = targets && typeof targets === 'object' && probeIsArray(targets) === false ? targets.signalStore : undefined;
        preRead = { credsRef, signalRef };
        const refs = [credsRef, signalRef].filter((ref) => ref !== null && typeof ref === 'object');
        if (refs.length === 2) {
            // HB-975 addendum 93 (fix1700): claim the
            // shared backend identity, deduplicated —
            // the creds and signal sub-stores of one
            // auth state expose the same identity, and
            // a sibling wrapper over the same backend
            // and namespace exposes it too, so its
            // apply meets this latch instead of merging
            // a second account record by record.
            const identities = [...new Set(refs.map((ref) => latchIdentityOf(ref)))];
            for (const identity of identities) {
                if (identity[APPLY_IN_FLIGHT] === true) {
                    throw migrationError('bad-targets', 'applyMigration: another migration is already applying to these targets');
                }
            }
            for (const identity of identities) {
                const latch = identity;
                latch[APPLY_IN_FLIGHT] = true;
                claimed.push(identity);
            }
        }
    }
    catch (error) {
        for (const ref of claimed) {
            try {
                delete ref[APPLY_IN_FLIGHT];
            }
            catch {
                // Best-effort release; the refusal below stands.
            }
        }
        if (isKernelError(error)) {
            throw error;
        }
        // A target that cannot carry the latch (frozen, a
        // throwing accessor) cannot be proven exclusive —
        // refuse rather than apply unserialized.
        throw migrationError('bad-targets', 'applyMigration: the target stores could not be claimed for an exclusive apply');
    }
    try {
        return await applyMigrationInner(result, targets, preRead);
    }
    finally {
        for (const ref of claimed) {
            try {
                delete ref[APPLY_IN_FLIGHT];
            }
            catch {
                // Best-effort release.
            }
        }
    }
};
exports.applyMigration = applyMigration;
const applyMigrationInner = async (result, targets, preRead) => {
    // HB-975 add. 2 + HB-1004 add. 27: snapshot the targets and
    // their methods exactly once, validate the locals, and call
    // only the bound snapshots. Guarding truthiness and re-reading
    // targets.credsStore/signalStore/identityMap (or their methods)
    // at each use let a malformed or changing-getter target throw
    // a raw TypeError after partial writes had landed.
    const badTargets = () => {
        throw migrationError('bad-targets', 'applyMigration needs a conversion result plus credsStore and signalStore targets with their save methods');
    };
    // fix2245 (HB-975 addendum 96): a definitive field on
    // the targets or result record refuses before any
    // snapshot read or save — the host must not drop the
    // legacy source over material declared failed.
    if (isDefinitiveRefusalMaterial(targets)) {
        badTargets();
    }
    if (isDefinitiveRefusalMaterial(result)) {
        throw migrationError('bad-result', 'applyMigration result carried a definitive refusal record');
    }
    // HB-1004 addendum 162: the snapshot reads are guarded — a
    // throwing targets getter escaped as a raw host Error instead
    // of migration/bad-targets, breaking the structured-failure
    // promise the snapshot exists to keep.
    const readTarget = (read) => {
        try {
            return read();
        }
        catch (error) {
            // HB-1004 addendum 237: the classification itself must
            // survive a revoked throw — a getter throwing a
            // revoked Proxy made the catch's own `instanceof`
            // throw a raw TypeError instead of bad-targets.
            if (isKernelError(error)) {
                throw error;
            }
            return badTargets();
        }
    };
    // HB-975 addendum 90: the latch claim above already read
    // the two store fields once — reuse those reads so the
    // read-once snapshot contract (HB-1004 add. 27) still
    // holds across the wrapper.
    const credsStoreRaw = preRead !== undefined ? preRead.credsRef : readTarget(() => (targets && typeof targets === 'object' && probeIsArray(targets) === false ? targets.credsStore : undefined));
    const signalStoreRaw = preRead !== undefined ? preRead.signalRef : readTarget(() => (targets && typeof targets === 'object' && probeIsArray(targets) === false ? targets.signalStore : undefined));
    const identityMapRaw = readTarget(() => (targets && typeof targets === 'object' && probeIsArray(targets) === false ? targets.identityMap : undefined));
    if (!result || typeof result !== 'object' || probeIsArray(result) !== false || !credsStoreRaw || typeof credsStoreRaw !== 'object' || probeIsArray(credsStoreRaw) !== false || !signalStoreRaw || typeof signalStoreRaw !== 'object' || probeIsArray(signalStoreRaw) !== false) {
        badTargets();
    }
    const credsStore = credsStoreRaw;
    const signalStore = signalStoreRaw;
    const saveCreds = readTarget(() => credsStore.save);
    const saveIdentity = readTarget(() => signalStore.saveIdentity);
    const saveRegistrationId = readTarget(() => signalStore.saveRegistrationId);
    const savePreKey = readTarget(() => signalStore.savePreKey);
    const saveSignedPreKey = readTarget(() => signalStore.saveSignedPreKey);
    const saveSession = readTarget(() => signalStore.saveSession);
    const savePeerIdentity = readTarget(() => signalStore.savePeerIdentity);
    const saveSenderKeyState = readTarget(() => signalStore.saveSenderKeyState);
    const savePreKeyHighWater = readTarget(() => signalStore.savePreKeyHighWater);
    // HB-975 addendum 60: the load surface the emptiness proof
    // below reads, snapshotted and guarded like the save
    // surface — a throwing getter is bad-targets, never a raw
    // escape after partial writes.
    const loadCreds = readTarget(() => credsStore.load);
    const loadIdentity = readTarget(() => signalStore.loadIdentity);
    const loadRegistrationId = readTarget(() => signalStore.loadRegistrationId);
    const loadPreKeyIds = readTarget(() => signalStore.preKeyIds);
    const loadCurrentSignedPreKey = readTarget(() => signalStore.loadSignedPreKey);
    const loadSignedPreKeyIds = readTarget(() => signalStore.signedPreKeyIds);
    const loadSessionAddresses = readTarget(() => signalStore.sessionAddresses);
    const loadPeerIdentityIds = readTarget(() => signalStore.peerIdentityIds);
    const loadSenderKeyStateKeys = readTarget(() => signalStore.senderKeyStateKeys);
    // fix1278 (HB-975 addendum 88): the per-key load
    // surface the emptiness proof falls back to when a
    // target store carries no enumeration for a
    // collection, snapshotted like the rest.
    const loadSessionByAddress = readTarget(() => signalStore.loadSession);
    const loadPeerIdentityById = readTarget(() => signalStore.loadPeerIdentity);
    const loadSenderKeyStateByKey = readTarget(() => signalStore.loadSenderKeyState);
    const loadPreKeyHighWater = readTarget(() => signalStore.loadPreKeyHighWater);
    // HB-975 addendum 64: the derived slots both bundled
    // stores own — the creds store's pairing window and the
    // signal store's retired sender-key ids / group holders —
    // join the emptiness proof below, snapshotted and guarded
    // like the rest of the load surface.
    const loadPairingWindow = readTarget(() => credsStore.loadPairingWindow);
    const loadRetiredSenderKeyIds = readTarget(() => signalStore.loadRetiredSenderKeyIds);
    const loadGroupSenderKeyHolders = readTarget(() => signalStore.loadGroupSenderKeyHolders);
    // HB-975 addendum 65: the session prune tombstone slot
    // joins the derived slots above — both bundled stores
    // persist it per session address (HB-627 addendum 9), and
    // a leftover tombstone classifies the migrated identity's
    // messages against the previous account's eviction
    // watermark.
    const loadSessionPruneTombstones = readTarget(() => signalStore.loadSessionPruneTombstones);
    // HB-975 addendum 92 (fix1676): the message-secret slot
    // joins the proof through its ids-only enumeration —
    // the contract names migration emptiness proofs as what
    // listIds builds on, yet the slot was never probed, so a
    // previous account's secret survived under the migrated
    // identity. The slot's own load/save presence is
    // snapshotted too: a store carrying the slot without
    // the enumeration cannot prove it empty.
    const loadListIds = readTarget(() => signalStore.listIds);
    const loadMessageSecretSlot = readTarget(() => signalStore.loadMessageSecret);
    const saveMessageSecretSlot = readTarget(() => signalStore.saveMessageSecret);
    const linkIdentity = readTarget(() => identityMapRaw && typeof identityMapRaw === 'object' && probeIsArray(identityMapRaw) === false ? identityMapRaw.link : undefined);
    // HB-1004 addendum 239: the verdicts probe liveness beside
    // typeof — a revoked save/link method answered 'function',
    // was accepted here, and threw raw mid-apply after earlier
    // writes had landed. A dead method refuses as bad-targets,
    // before the first write, like a non-function one.
    if (!isLiveFunction(saveCreds) ||
        !isLiveFunction(saveIdentity) ||
        !isLiveFunction(saveRegistrationId) ||
        !isLiveFunction(savePreKey) ||
        !isLiveFunction(saveSignedPreKey) ||
        !isLiveFunction(saveSession) ||
        !isLiveFunction(savePeerIdentity) ||
        !isLiveFunction(saveSenderKeyState) ||
        (savePreKeyHighWater !== undefined && !isLiveFunction(savePreKeyHighWater)) ||
        // The required load slots are judged in the emptiness
        // proof below, not here: a poisoned result must keep its
        // bad-result verdict even against a save-only target,
        // while a target whose emptiness cannot be proven still
        // refuses before the first write.
        (loadSignedPreKeyIds !== undefined && !isLiveFunction(loadSignedPreKeyIds)) ||
        (loadSessionAddresses !== undefined && !isLiveFunction(loadSessionAddresses)) ||
        (loadPeerIdentityIds !== undefined && !isLiveFunction(loadPeerIdentityIds)) ||
        (loadSenderKeyStateKeys !== undefined && !isLiveFunction(loadSenderKeyStateKeys)) ||
        (loadSessionByAddress !== undefined && !isLiveFunction(loadSessionByAddress)) ||
        (loadPeerIdentityById !== undefined && !isLiveFunction(loadPeerIdentityById)) ||
        (loadSenderKeyStateByKey !== undefined && !isLiveFunction(loadSenderKeyStateByKey)) ||
        (loadPreKeyHighWater !== undefined && !isLiveFunction(loadPreKeyHighWater)) ||
        (loadPairingWindow !== undefined && !isLiveFunction(loadPairingWindow)) ||
        (loadRetiredSenderKeyIds !== undefined && !isLiveFunction(loadRetiredSenderKeyIds)) ||
        (loadGroupSenderKeyHolders !== undefined && !isLiveFunction(loadGroupSenderKeyHolders)) ||
        (loadSessionPruneTombstones !== undefined && !isLiveFunction(loadSessionPruneTombstones)) ||
        (loadListIds !== undefined && !isLiveFunction(loadListIds)) ||
        (identityMapRaw !== undefined && !isLiveFunction(linkIdentity))) {
        badTargets();
    }
    // HB-975 + add. 1, HB-1004 add. 2/9/18, HB-1004 add. 32,
    // HB-1004 add. 39: the result is a
    // public input — a hand-built or getter-bearing result is not
    // guaranteed to carry the shape the converter produces. Read
    // every field exactly once, validate and deep-snapshot the
    // locals (collections, entries, key bytes) up front, and apply
    // only the snapshots, so a malformed result fails with a
    // structured migration error before anything is written and a
    // caller mutating the result mid-apply cannot change what
    // lands or what the summary reports.
    const badResult = (message, field) => {
        throw migrationError('bad-result', message, field === undefined ? undefined : { field });
    };
    // HB-1004 addendum 162: every host-object read below (result
    // fields, collection lengths/elements, entry fields, key-pair
    // members) goes through readResult — a throwing getter or
    // Proxy trap escaped raw instead of migration/bad-result.
    const readResult = (read, field) => {
        try {
            return read();
        }
        catch (error) {
            // HB-1004 addendum 237: see readTarget — the catch's
            // own classification must survive a revoked throw.
            if (isKernelError(error)) {
                throw error;
            }
            return badResult('applyMigration result could not be read (an accessor threw)', field);
        }
    };
    const credsRaw = readResult(() => result.creds);
    const preKeysRaw = readResult(() => result.preKeys);
    const signedPreKeyRaw = readResult(() => result.signedPreKey);
    const sessionsRaw = readResult(() => result.sessions);
    const peerIdentitiesRaw = readResult(() => result.peerIdentities);
    const senderKeysRaw = readResult(() => result.senderKeys);
    const lidMappingsRaw = readResult(() => result.lidMappings);
    const appStateSyncKeysRaw = readResult(() => result.appStateSyncKeys);
    const appStateSyncVersionsRaw = readResult(() => result.appStateSyncVersions);
    const nextPreKeyIdRaw = readResult(() => result.nextPreKeyId);
    // fix2245 (HB-975 addendum 96): a definitive field on a
    // component array judges like the result record — the
    // pinned array the snapshot below reads is the one
    // judged, before any validation or save.
    for (const [component, field] of [
        [preKeysRaw, 'preKeys'],
        [sessionsRaw, 'sessions'],
        [peerIdentitiesRaw, 'peerIdentities'],
        [senderKeysRaw, 'senderKeys'],
        [lidMappingsRaw, 'lidMappings'],
        [appStateSyncKeysRaw, 'appStateSyncKeys'],
        [appStateSyncVersionsRaw, 'appStateSyncVersions']
    ]) {
        if (isDefinitiveRefusalMaterial(component)) {
            badResult(`applyMigration result.${field} carried a definitive refusal record`, field);
        }
    }
    // HB-1004 addendum 162: byte fields are measured and copied
    // intrinsically — `value.length` and `new Uint8Array(value)`
    // throw a raw TypeError on a Proxy-wrapped view (incompatible
    // receiver), and a shadowed length lies about the view size.
    const migrationByteLengthGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')?.get;
    const intrinsicLength = (value) => {
        // HB-1004 addendum 238: the instanceof gate itself sat
        // outside the try — a revoked publicKey threw a raw
        // TypeError there instead of taking the bad-result
        // verdict the length check exists to produce.
        try {
            if (!(value instanceof Uint8Array)) {
                return undefined;
            }
            return migrationByteLengthGetter === undefined ? value.byteLength : migrationByteLengthGetter.call(value);
        }
        catch {
            return undefined;
        }
    };
    const isKeyPairShape = (value) => {
        if (!isRecord(value)) {
            return false;
        }
        const publicKey = readResult(() => value['publicKey']);
        const privateKey = readResult(() => value['privateKey']);
        return intrinsicLength(publicKey) === 32 && intrinsicLength(privateKey) === 32;
    };
    const identityKeyRaw = isRecord(credsRaw) ? readResult(() => credsRaw['identityKey']) : undefined;
    const noiseKeyRaw = isRecord(credsRaw) ? readResult(() => credsRaw['noiseKey']) : undefined;
    const registrationIdRaw = isRecord(credsRaw) ? readResult(() => credsRaw['registrationId']) : undefined;
    if (!isRecord(credsRaw) ||
        !isKeyPairShape(identityKeyRaw) ||
        !isKeyPairShape(noiseKeyRaw) ||
        typeof registrationIdRaw !== 'number' ||
        !Number.isInteger(registrationIdRaw) ||
        registrationIdRaw < 1) {
        badResult('applyMigration needs result.creds with identityKey and noiseKey key pairs and a positive integer registrationId');
    }
    let creds = (() => {
        try {
            return (0, creds_js_1.snapshotCredentials)(credsRaw);
        }
        catch {
            return badResult('applyMigration needs result.creds with identityKey and noiseKey key pairs and a positive integer registrationId');
        }
    })();
    // HB-975 addendum 74: registrationId 0 sits inside the
    // creds domain but outside the signal store's [1, 16383]
    // save domain — refusing it here keeps the refusal
    // before the first write instead of mid-apply, after
    // creds had landed.
    // The snapshot is the value that will be saved and seeded from;
    // re-check its shape so a getter that changed between the
    // validation read and the snapshot read cannot slip a short
    // key or a bad registrationId into the stores.
    if (creds.identityKey.publicKey.length !== 32 ||
        creds.identityKey.privateKey.length !== 32 ||
        creds.noiseKey.publicKey.length !== 32 ||
        creds.noiseKey.privateKey.length !== 32 ||
        !Number.isInteger(creds.registrationId) ||
        creds.registrationId < 1 ||
        !(0, signal_store_js_1.isKeyPairConsistent)(creds.identityKey.publicKey, creds.identityKey.privateKey) ||
        !(0, signal_store_js_1.isKeyPairConsistent)(creds.noiseKey.publicKey, creds.noiseKey.privateKey)) {
        badResult('applyMigration needs result.creds with identityKey and noiseKey key pairs and a positive integer registrationId');
    }
    // HB-982 addendum 19: each collection's raw length is checked
    // against a coarse cap (4x its distinct cap, so duplicate
    // records that collapse under the distinct check below still
    // apply) BEFORE the snapshot or any validation loop reads an
    // element — spreading and validating a host-sized collection
    // whole, only to refuse it at the distinct cap afterwards,
    // materialised and copied every entry first. The snapshot is
    // taken by index under the coarse cap, never by spread.
    const collectionOf = (value, field, distinctCap) => {
        if (probeIsArray(value) !== true) {
            badResult(`applyMigration needs result.${field} to be an array`, field);
        }
        const entries = value;
        const count = readResult(() => entries.length, field);
        // HB-1004 addendum 260: the length claim is judged as a
        // count before it bounds anything — a non-number length
        // ('x' from a Proxy array) made both comparisons below
        // false and the whole collection migrated as silently
        // empty under a success summary.
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
            badResult(`applyMigration needs result.${field} to be an array`, field);
        }
        if (count > distinctCap * 4) {
            badResult(`applyMigration needs result.${field} to hold at most ${distinctCap} distinct entries`, field);
        }
        const snapshot = [];
        for (let index = 0; index < count; index += 1) {
            snapshot.push(readResult(() => entries[index], field));
        }
        return snapshot;
    };
    const preKeyEntries = collectionOf(preKeysRaw, 'preKeys', MAX_PRE_KEY_FILES);
    const sessionEntries = collectionOf(sessionsRaw, 'sessions', MAX_APPLY_SESSIONS);
    const peerIdentityEntries = collectionOf(peerIdentitiesRaw, 'peerIdentities', MAX_PEER_IDENTITIES);
    const senderKeyEntries = collectionOf(senderKeysRaw, 'senderKeys', MAX_SENDER_KEY_FILES);
    const lidMappingEntries = collectionOf(lidMappingsRaw, 'lidMappings', MAX_LID_MAPPINGS);
    if (appStateSyncKeysRaw !== undefined && probeIsArray(appStateSyncKeysRaw) !== true) {
        badResult('applyMigration needs result.appStateSyncKeys to be an array when present', 'appStateSyncKeys');
    }
    if (appStateSyncVersionsRaw !== undefined && probeIsArray(appStateSyncVersionsRaw) !== true) {
        badResult('applyMigration needs result.appStateSyncVersions to be an array when present', 'appStateSyncVersions');
    }
    // HB-975 addendum 7: pre-validation must match the destination
    // store exactly (keyId >= 1, a 33-byte public key carrying the
    // 0x05 prefix, sender ranges/cap/dedup below) — anything looser
    // only moved the store's refusal to after the first writes,
    // breaking the fail-before-any-write promise of this block.
    const isIdInRange = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_PRE_KEY_ID;
    const copyBytes = (value) => {
        const byteLength = intrinsicLength(value);
        if (byteLength === undefined || byteLength === 0) {
            return undefined;
        }
        // HB-1004 addendum 274 (migration facet): subarray builds
        // its result through Symbol.species — a subclass whose
        // species fabricates another buffer silently substituted
        // foreign bytes for the measured view. Allocate and copy
        // per index instead; no species is ever consulted.
        try {
            const source = value;
            const out = new Uint8Array(byteLength);
            for (let index = 0; index < byteLength; index += 1) {
                out[index] = source[index];
            }
            return out;
        }
        catch {
            return undefined;
        }
    };
    const snapshotPair = (value) => {
        if (!isRecord(value)) {
            return undefined;
        }
        const publicKey = copyBytes(readResult(() => value['publicKey']));
        const privateKey = copyBytes(readResult(() => value['privateKey']));
        return publicKey && privateKey ? { publicKey, privateKey } : undefined;
    };
    // HB-1035 addendum 39: the migrated app-state keys and
    // collection versions land in the persisted creds — the
    // slots the client reads its app-state keys from. A
    // migrated session whose creds carry no app-state keys
    // never finishes syncing and the server drops it after
    // ~55 s (the diag. 11 field root). Entries are validated
    // and snapshotted here, before any write, and the merged
    // creds re-cross the one normalization boundary
    // (snapshotCredentials), so canonical-base64, exact-length,
    // zero-material and cap refusals all speak before the
    // first save.
    const appStateKeyEntries = appStateSyncKeysRaw === undefined ? [] : collectionOf(appStateSyncKeysRaw, 'appStateSyncKeys', MAX_APP_STATE_KEYS);
    const migratedAppStateKeys = [];
    const seenMigratedKeyIds = new Set();
    for (const entry of appStateKeyEntries) {
        const keyId = isRecord(entry) ? readResult(() => entry['keyId'], 'appStateSyncKeys') : undefined;
        const keyIdBytes = isRecord(entry) ? copyBytes(readResult(() => entry['keyIdBytes'], 'appStateSyncKeys')) : undefined;
        const keyData = isRecord(entry) ? copyBytes(readResult(() => entry['keyData'], 'appStateSyncKeys')) : undefined;
        // The creds boundary holds keyData at exactly 32 bytes
        // and the keyId as canonical base64 of the id bytes;
        // anything else refuses here, not at the creds save.
        if (typeof keyId !== 'string' ||
            keyId.length === 0 ||
            !keyIdBytes ||
            Buffer.from(keyIdBytes).toString('base64') !== keyId ||
            !keyData ||
            keyData.length !== 32) {
            badResult('applyMigration needs every result.appStateSyncKeys entry to carry a canonical base64 keyId matching its keyIdBytes and 32 bytes of keyData', 'appStateSyncKeys');
        }
        const canonicalKeyId = keyId;
        if (seenMigratedKeyIds.has(canonicalKeyId)) {
            badResult('applyMigration needs result.appStateSyncKeys to carry each keyId at most once', 'appStateSyncKeys');
        }
        seenMigratedKeyIds.add(canonicalKeyId);
        migratedAppStateKeys.push({ keyId: canonicalKeyId, keyData: Buffer.from(keyData).toString('base64') });
    }
    const appStateVersionEntries = appStateSyncVersionsRaw === undefined ? [] : collectionOf(appStateSyncVersionsRaw, 'appStateSyncVersions', MAX_APP_STATE_VERSIONS);
    const migratedAppStateCollections = {};
    for (const entry of appStateVersionEntries) {
        const collection = isRecord(entry) ? readResult(() => entry['collection'], 'appStateSyncVersions') : undefined;
        const serialized = isRecord(entry) ? readResult(() => entry['serialized'], 'appStateSyncVersions') : undefined;
        if (typeof collection !== 'string' || collection.length === 0 || typeof serialized !== 'string' || serialized.length === 0) {
            badResult('applyMigration needs every result.appStateSyncVersions entry to carry a collection name and its serialized record', 'appStateSyncVersions');
        }
        const collectionName = collection;
        if (Object.hasOwn(migratedAppStateCollections, collectionName)) {
            badResult('applyMigration needs result.appStateSyncVersions to carry each collection at most once', 'appStateSyncVersions');
        }
        // HB-1015 addendum 38: a duplicated JSON key resolves
        // last-wins under a plain parse — a doubled version
        // landed as a basis the server never agreed, and a
        // doubled indexValueMap dropped a MAC in silence.
        // Every other stored-JSON boundary refuses dup keys
        // as corruption; this parse takes the same scan.
        if ((0, stored_json_js_1.storedJsonHasDuplicateKeys)(serialized)) {
            badResult('applyMigration needs every result.appStateSyncVersions serialized record to carry no duplicate JSON keys', 'appStateSyncVersions');
        }
        let parsed;
        try {
            parsed = JSON.parse(serialized);
        }
        catch {
            badResult('applyMigration needs every result.appStateSyncVersions serialized record to be valid JSON', 'appStateSyncVersions');
        }
        if (!isRecord(parsed)) {
            badResult('applyMigration needs every result.appStateSyncVersions serialized record to be a JSON object', 'appStateSyncVersions');
        }
        const record = parsed;
        // HB-1015 addendum 38: the record's key set is closed
        // like the creds collection record's — an unknown key
        // was rebuilt away in silence while the record read
        // as a different state.
        for (const recordKey of Object.keys(record)) {
            if (recordKey !== 'version' && recordKey !== 'hash' && recordKey !== 'indexValueMap') {
                badResult('applyMigration needs every result.appStateSyncVersions record to carry only version, hash and indexValueMap', 'appStateSyncVersions');
            }
        }
        const version = record['version'];
        // The predecessor serializes byte fields as base64
        // strings or BufferJSON objects; both decode through
        // the same bytesFromJsonValue the converter uses, and
        // the creds record carries canonical base64.
        // HB-975 addendum 84: the donor's double-encoded
        // hash and valueMac-wrapped map values decode
        // through the same helpers the converter uses, so a
        // hand-built result carrying genuine 2.x shapes
        // applies instead of vetoing.
        const hashBytes = appStateHashBytes(record['hash']);
        const indexValueMap = record['indexValueMap'];
        if (typeof version !== 'number' ||
            !Number.isSafeInteger(version) ||
            version < 0 ||
            version > MAX_APP_STATE_VERSION ||
            !hashBytes ||
            hashBytes.length !== 128 ||
            !isRecord(indexValueMap)) {
            badResult('applyMigration needs every result.appStateSyncVersions record to carry an in-domain version, a 128-byte hash and an indexValueMap record', 'appStateSyncVersions');
        }
        const mapEntries = [];
        for (const mapKey of Object.keys(indexValueMap)) {
            const mapValueBytes = appStateMacBytes(indexValueMap[mapKey]);
            const keyBytes = bytesFromJsonValue(mapKey);
            if (!mapValueBytes || mapValueBytes.length !== 32 || !keyBytes || keyBytes.length !== 32 || keyBytes.toString('base64') !== mapKey) {
                badResult('applyMigration needs every result.appStateSyncVersions indexValueMap entry to pair canonical base64 32-byte MACs', 'appStateSyncVersions');
            }
            mapEntries.push([mapKey, mapValueBytes.toString('base64')]);
        }
        migratedAppStateCollections[collectionName] = {
            version: version,
            hash: hashBytes.toString('base64'),
            indexValueMap: Object.fromEntries(mapEntries)
        };
    }
    if (migratedAppStateKeys.length > 0 || Object.keys(migratedAppStateCollections).length > 0) {
        const mergedKeys = [...(creds.appStateSyncKeys ?? [])];
        for (const migrated of migratedAppStateKeys) {
            const existing = mergedKeys.find((candidate) => candidate.keyId === migrated.keyId);
            if (existing) {
                if (existing.keyData !== migrated.keyData) {
                    badResult('applyMigration result.appStateSyncKeys conflicts with a key already in result.creds under the same keyId', 'appStateSyncKeys');
                }
                continue;
            }
            mergedKeys.push(migrated);
        }
        const mergedCollections = { ...(creds.appStateCollections ?? {}) };
        for (const [name, record] of Object.entries(migratedAppStateCollections)) {
            const existing = mergedCollections[name];
            // HB-975 addendum 82: the collection hash is a
            // fold over indexValueMap, so equal version+hash
            // over different maps is incoherent — one side is
            // corrupt. Comparing only version+hash let the
            // migrated map silently overwrite the creds map,
            // installing a basis its own hash does not fold
            // to; the map itself joins the conflict verdict.
            const mapsDiverge = existing !== undefined &&
                (Object.keys(existing.indexValueMap).length !== Object.keys(record.indexValueMap).length ||
                    Object.entries(record.indexValueMap).some(([mapKey, mapValue]) => existing.indexValueMap[mapKey] !== mapValue));
            if (existing && (existing.version !== record.version || existing.hash !== record.hash || mapsDiverge)) {
                badResult('applyMigration result.appStateSyncVersions conflicts with a collection already in result.creds', 'appStateSyncVersions');
            }
            mergedCollections[name] = record;
        }
        if (mergedKeys.length > creds_js_1.MAX_APP_STATE_SYNC_KEYS) {
            badResult(`applyMigration needs result.appStateSyncKeys to hold at most ${creds_js_1.MAX_APP_STATE_SYNC_KEYS} keys after merging into creds`, 'appStateSyncKeys');
        }
        if (Object.keys(mergedCollections).length > creds_js_1.MAX_APP_STATE_COLLECTIONS) {
            badResult(`applyMigration needs result.appStateSyncVersions to hold at most ${creds_js_1.MAX_APP_STATE_COLLECTIONS} collections after merging into creds`, 'appStateSyncVersions');
        }
        try {
            creds = (0, creds_js_1.snapshotCredentials)({
                ...creds,
                ...(mergedKeys.length > 0 ? { appStateSyncKeys: mergedKeys } : {}),
                ...(Object.keys(mergedCollections).length > 0 ? { appStateCollections: mergedCollections } : {})
            });
        }
        catch {
            badResult('applyMigration needs result.appStateSyncKeys and result.appStateSyncVersions to satisfy the creds app-state boundary (canonical base64, exact lengths, non-zero key material)', 'appStateSyncKeys');
        }
    }
    // HB-975 add. 1: validate and snapshot every collection entry,
    // not just the containers — a null or malformed entry used to
    // deref into a raw TypeError after creds/identity had landed.
    const preKeys = [];
    for (const entry of preKeyEntries) {
        const keyId = isRecord(entry) ? readResult(() => entry['keyId'], 'preKeys') : undefined;
        const keyPair = isRecord(entry) ? snapshotPair(readResult(() => entry['keyPair'], 'preKeys')) : undefined;
        if (!isIdInRange(keyId) ||
            !keyPair ||
            (keyPair.publicKey.length !== 32 && keyPair.publicKey.length !== 33) ||
            (keyPair.publicKey.length === 33 && keyPair.publicKey[0] !== 0x05) ||
            keyPair.privateKey.length !== 32) {
            badResult('applyMigration needs every result.preKeys entry to carry an in-range keyId and a key pair', 'preKeys');
        }
        // HB-975 addendum 12: the stores prove pair
        // consistency at save (HB-625 addendum 19), so an
        // inconsistent pair must refuse here — before any
        // write — not mid-apply.
        const pair = keyPair;
        // HB-975 addendum 77: pair proof masks bit 255 — an
        // alias public key proved consistent and then
        // refused at the store mid-apply. The canonical
        // domain binds here, before any write.
        const pairPublicU = pair.publicKey.length === 33 ? pair.publicKey.subarray(1) : pair.publicKey;
        if (!(0, signal_store_js_1.isKeyPairConsistent)(pair.publicKey, pair.privateKey) || !(0, signal_store_js_1.isCanonicalCurvePoint)(pairPublicU)) {
            badResult('applyMigration needs every result.preKeys entry to carry a consistent key pair', 'preKeys');
        }
        preKeys.push({ keyId: keyId, keyPair: keyPair });
    }
    let signedPreKey;
    if (signedPreKeyRaw !== undefined) {
        const keyId = isRecord(signedPreKeyRaw) ? readResult(() => signedPreKeyRaw['keyId'], 'signedPreKey') : undefined;
        const keyPair = isRecord(signedPreKeyRaw) ? snapshotPair(readResult(() => signedPreKeyRaw['keyPair'], 'signedPreKey')) : undefined;
        const signature = isRecord(signedPreKeyRaw) ? copyBytes(readResult(() => signedPreKeyRaw['signature'], 'signedPreKey')) : undefined;
        // HB-975 add. 1: match the provider's stored-record rules
        // (private 32, signature 64, keyId inside the provider
        // range) so a poisoned record is refused here instead of
        // wedging every later provider load.
        if (!isIdInRange(keyId) ||
            !keyPair ||
            (keyPair.publicKey.length !== 32 && keyPair.publicKey.length !== 33) ||
            (keyPair.publicKey.length === 33 && keyPair.publicKey[0] !== 0x05) ||
            keyPair.privateKey.length !== 32 ||
            !signature ||
            signature.length !== 64) {
            badResult('applyMigration needs result.signedPreKey to carry a keyPair, an in-range integer keyId and a 64-byte signature when present', 'signedPreKey');
        }
        const pair = keyPair;
        // HB-975 addendum 77: the canonical domain binds the
        // signed pre-key the same way (see preKeys above).
        const signedPairPublicU = pair.publicKey.length === 33 ? pair.publicKey.subarray(1) : pair.publicKey;
        if (!(0, signal_store_js_1.isKeyPairConsistent)(pair.publicKey, pair.privateKey) || !(0, signal_store_js_1.isCanonicalCurvePoint)(signedPairPublicU)) {
            badResult('applyMigration needs result.signedPreKey to carry a consistent key pair', 'signedPreKey');
        }
        // HB-975 addendum 59: pair consistency is not signature
        // consistency. The store verifies the signature against
        // the identity saved moments earlier in this same apply,
        // so a garbage signature (or one made by another
        // identity) used to refuse mid-apply, after creds and
        // identity had landed. Verify against the creds
        // identity — in its prefixed stored form — here.
        const pairPublicPrefixed = pair.publicKey.length === 32 ? prefixedPublicKey(pair.publicKey) : pair.publicKey;
        (0, signal_store_js_1.assertSignedPreKeySignatureConsistent)(pairPublicPrefixed, signature, prefixedPublicKey(creds.identityKey.publicKey), (reason) => badResult(`applyMigration needs result.signedPreKey signature to verify against the creds identity: ${reason}`, 'signedPreKey'));
        signedPreKey = {
            keyId: keyId,
            keyPair: keyPair,
            signature: signature
        };
    }
    // HB-975 addendum 10: a destination key part must fit the
    // adapter's full-key cap (namespace + collection prefix + part,
    // no NUL) under every allowed namespace, or the adapter refuses
    // it with auth-state/invalid-key after earlier writes landed.
    const fitsStoreKey = (collectionPrefix, part) => part.length + collectionPrefix.length + MAX_STORE_NAMESPACE_PREFIX <= MAX_STORE_KEY_LENGTH && !STORE_KEY_FORBIDDEN_CHARS.test(part);
    // HB-975 addendum 85: fitting the store key is not
    // landing where the provider looks. The provider
    // queries sessions and pins only under the canonical
    // `name.device` spelling (numeric names without
    // leading zeros, device 0-255 in canonical digits),
    // and sender-key state only under `own:<group>` /
    // `peer:<group>:<address>` — a hand-built result
    // naming '00628222.5', a bare name, or a bogus state
    // key applied cleanly, counted in the summary, and
    // was never found again (the pin facet silently
    // dropped identity-change protection). Mirror the
    // canonical domain here, before any write.
    const isCanonicalPeerAddress = (value) => {
        const match = /^([A-Za-z0-9_-]{1,64})\.(\d{1,3})$/.exec(value);
        if (!match) {
            return false;
        }
        const name = match[1];
        const deviceDigits = match[2];
        const device = deviceFromDigits(deviceDigits);
        if (device === undefined || String(device) !== deviceDigits) {
            return false;
        }
        if (/^[0-9]+$/.test(name) && (name !== name.replace(/^0+(?=[0-9])/, '') || name === '0' || name.length > 32)) {
            return false;
        }
        return true;
    };
    const isCanonicalGroupId = (value) => value.length > 0 &&
        value.length <= 256 &&
        !STORE_KEY_FORBIDDEN_CHARS.test(value) &&
        (!value.includes('@') || /^(?:0|[1-9][0-9]{0,31})(?:-(?:0|[1-9][0-9]{0,31}))?@g\.us$/.test(value));
    const isCanonicalSenderKeyStateKey = (value) => {
        if (value.startsWith('own:')) {
            return isCanonicalGroupId(value.slice('own:'.length));
        }
        if (value.startsWith('peer:')) {
            const rest = value.slice('peer:'.length);
            const separator = rest.lastIndexOf(':');
            return separator > 0 && isCanonicalGroupId(rest.slice(0, separator)) && isCanonicalPeerAddress(rest.slice(separator + 1));
        }
        return false;
    };
    const sessions = [];
    for (const entry of sessionEntries) {
        const address = isRecord(entry) ? readResult(() => entry['address'], 'sessions') : undefined;
        const serialized = isRecord(entry) ? readResult(() => entry['serialized'], 'sessions') : undefined;
        // HB-975 addendum 5: pre-validation matches the store —
        // whitespace-only entries are refused before any write.
        // Addendum 10: the same for the adapter key/value length caps.
        if (typeof address !== 'string' ||
            address.trim().length === 0 ||
            !fitsStoreKey('session:', address) ||
            !isCanonicalPeerAddress(address) ||
            typeof serialized !== 'string' ||
            serialized.trim().length === 0 ||
            serialized.length > MAX_STORE_VALUE_LENGTH) {
            badResult('applyMigration needs every result.sessions entry to carry a non-empty address and serialized string', 'sessions');
        }
        // HB-1015 addendum 37: duplicate keys in the stored
        // text are refused here too — JSON.parse keeps the
        // last value, so a dup-key text whose last-wins form
        // is consistent would pass pre-validation and only
        // fail at the store mid-apply.
        if ((0, stored_json_js_1.storedJsonHasDuplicateKeys)(serialized)) {
            badResult('applyMigration needs every result.sessions entry to carry a consistent serialized session', 'sessions');
        }
        // HB-975 addendum 12: the save-side deep-shape guard
        // (HB-625 addendum 19) binds here too, before writes.
        try {
            (0, signal_store_js_1.assertSerializedSessionConsistent)(JSON.parse(serialized), (reason) => {
                throw new Error(reason);
            });
        }
        catch {
            badResult('applyMigration needs every result.sessions entry to carry a consistent serialized session', 'sessions');
        }
        sessions.push({ address: address, serialized: serialized });
    }
    const peerIdentities = [];
    for (const entry of peerIdentityEntries) {
        const identifier = isRecord(entry) ? readResult(() => entry['identifier'], 'peerIdentities') : undefined;
        const identityKey = isRecord(entry) ? copyBytes(readResult(() => entry['identityKey'], 'peerIdentities')) : undefined;
        if (typeof identifier !== 'string' ||
            identifier.trim().length === 0 ||
            !fitsStoreKey('peer-identity:', identifier) ||
            !isCanonicalPeerAddress(identifier) ||
            !identityKey ||
            identityKey.length !== 33 ||
            identityKey[0] !== 0x05 ||
            // HB-975 addendum 59: the all-zero point is refused
            // by the store at save; refuse it here, before any
            // write, instead of mid-apply.
            // HB-975 addendum 67: the store refuses every
            // small-order point — the zero-only check let a
            // non-zero small-order pin through to a mid-apply
            // refusal after creds had landed.
            // HB-975 addendum 71: the canonical domain (born
            // after addendum 67) binds here too — an alias
            // pin took the same mid-apply path.
            (0, signal_store_js_1.isLowOrderCurvePoint)(identityKey.subarray(1)) ||
            !(0, signal_store_js_1.isCanonicalCurvePoint)(identityKey.subarray(1))) {
            badResult('applyMigration needs every result.peerIdentities entry to carry a non-empty identifier and identity key bytes', 'peerIdentities');
        }
        peerIdentities.push({ identifier: identifier, identityKey: identityKey });
    }
    const senderKeys = [];
    for (const entry of senderKeyEntries) {
        const stateKey = isRecord(entry) ? readResult(() => entry['stateKey'], 'senderKeys') : undefined;
        const stateRaw = isRecord(entry) ? readResult(() => entry['state'], 'senderKeys') : undefined;
        if (typeof stateKey !== 'string' || stateKey.trim().length === 0 || !fitsStoreKey('sender-key:', stateKey) || !isCanonicalSenderKeyStateKey(stateKey) || !isRecord(stateRaw)) {
            badResult('applyMigration needs every result.senderKeys entry to carry a non-empty stateKey and a state object', 'senderKeys');
        }
        const state = stateRaw;
        // HB-729 addendum 30: the rebuild below copies named
        // fields only, so an unknown state key (a typo'd
        // field name above all) used to vanish while the
        // apply resolved — the closed key set refuses it
        // here, before any write.
        for (const stateField of readResult(() => Object.keys(state), 'senderKeys')) {
            if (stateField !== 'keyId' &&
                stateField !== 'iteration' &&
                stateField !== 'chainKey' &&
                stateField !== 'signingPublicKey' &&
                stateField !== 'skippedMessageKeys' &&
                stateField !== 'skippedEvictedThrough' &&
                stateField !== 'skippedEvictedRanges' &&
                stateField !== 'signingPrivateKey' &&
                stateField !== 'distributionMessage') {
                badResult('applyMigration needs every sender-key state to carry only recorded sender-key fields', 'senderKeys');
            }
        }
        const stateKeyId = readResult(() => state['keyId'], 'senderKeys');
        const iteration = readResult(() => state['iteration'], 'senderKeys');
        const chainKey = copyBytes(readResult(() => state['chainKey'], 'senderKeys'));
        const signingPublicKey = copyBytes(readResult(() => state['signingPublicKey'], 'senderKeys'));
        const signingPrivateKeyRaw = readResult(() => state['signingPrivateKey'], 'senderKeys');
        const distributionMessageRaw = readResult(() => state['distributionMessage'], 'senderKeys');
        const skippedEvictedThroughRaw = readResult(() => state['skippedEvictedThrough'], 'senderKeys');
        const skippedEvictedRangesRaw = readResult(() => state['skippedEvictedRanges'], 'senderKeys');
        const skippedRaw = readResult(() => state['skippedMessageKeys'], 'senderKeys');
        if (typeof stateKeyId !== 'number' ||
            !Number.isSafeInteger(stateKeyId) ||
            stateKeyId < 0 ||
            stateKeyId > MAX_SENDER_KEY_ID ||
            typeof iteration !== 'number' ||
            !Number.isSafeInteger(iteration) ||
            iteration < 0 ||
            iteration > MAX_SENDER_ITERATION ||
            !chainKey ||
            chainKey.length !== 32 ||
            !signingPublicKey ||
            signingPublicKey.length !== 33 ||
            signingPublicKey[0] !== 0x05 ||
            // HB-975 addendum 59: the all-zero signing point is
            // refused by the store at save; refuse it here.
            // HB-975 addendum 67: every small-order signing point
            // is refused the same way (see peer identities).
            // HB-975 addendum 71: alias signing points too.
            (0, signal_store_js_1.isLowOrderCurvePoint)(signingPublicKey.subarray(1)) ||
            !(0, signal_store_js_1.isCanonicalCurvePoint)(signingPublicKey.subarray(1)) ||
            probeIsArray(skippedRaw) !== true) {
            badResult('applyMigration needs every sender-key state to carry ids, chain/signing keys and a skippedMessageKeys array', 'senderKeys');
        }
        const skippedCount = readResult(() => skippedRaw.length, 'senderKeys');
        if (typeof skippedCount !== 'number' || !Number.isSafeInteger(skippedCount) || skippedCount < 0) {
            badResult('applyMigration needs every sender-key state to carry a skippedMessageKeys array', 'senderKeys');
        }
        if (skippedCount > MAX_SKIPPED_MESSAGE_KEYS) {
            badResult('applyMigration needs every sender-key state to hold at most 200 skipped message keys', 'senderKeys');
        }
        // HB-1004 addendum 94: the length claim is not the bound
        // — a Proxy answering length 1 with a 500-entry iterator
        // passed the check above, materialised whole, and only
        // failed at the store after creds had landed. Pull at
        // most cap+1 entries during pre-validation.
        const skippedEntries = [];
        const skippedIterator = readResult(() => skippedRaw[Symbol.iterator](), 'senderKeys');
        // HB-1004 addendum 298: IteratorClose — an early exit
        // (cap refusal, malformed step) must call the
        // iterator's return() so a host generator's finally
        // cleanup runs; the close is guarded best-effort and
        // never replaces this walk's structured verdict.
        let walkFinished = false;
        try {
            for (;;) {
                const step = readResult(() => skippedIterator.next(), 'senderKeys');
                // HB-676 addendum 112: IteratorResult.done is a
                // boolean in the contract. A truthy non-boolean
                // (done: 1) ended this walk as if the list were
                // exhausted, silently dropping the skipped entry
                // it carried from the migrated state.
                const stepDone = readResult(() => step.done, 'senderKeys');
                if (stepDone !== undefined && typeof stepDone !== 'boolean') {
                    badResult('applyMigration needs every sender-key state to carry a skippedMessageKeys array', 'senderKeys');
                }
                if (stepDone === true) {
                    walkFinished = true;
                    break;
                }
                skippedEntries.push(readResult(() => step.value, 'senderKeys'));
                if (skippedEntries.length > MAX_SKIPPED_MESSAGE_KEYS) {
                    badResult('applyMigration needs every sender-key state to hold at most 200 skipped message keys', 'senderKeys');
                }
            }
        }
        finally {
            if (!walkFinished) {
                try {
                    const close = skippedIterator.return;
                    if (typeof close === 'function') {
                        ;
                        close.call(skippedIterator);
                    }
                }
                catch {
                    // Cleanup is best-effort; the walk verdict stands.
                }
            }
        }
        const skippedMessageKeys = [];
        const seenSkippedIterations = new Set();
        for (const skipped of skippedEntries) {
            const skippedIteration = isRecord(skipped) ? readResult(() => skipped['iteration'], 'senderKeys') : undefined;
            const messageKey = isRecord(skipped) ? copyBytes(readResult(() => skipped['messageKey'], 'senderKeys')) : undefined;
            if (typeof skippedIteration !== 'number' ||
                !Number.isSafeInteger(skippedIteration) ||
                skippedIteration < 0 ||
                skippedIteration > MAX_SENDER_ITERATION ||
                seenSkippedIterations.has(skippedIteration) ||
                !messageKey ||
                messageKey.length !== 32) {
                badResult('applyMigration needs every skipped message key to carry an iteration and message key bytes', 'senderKeys');
            }
            seenSkippedIterations.add(skippedIteration);
            skippedMessageKeys.push({ iteration: skippedIteration, messageKey: messageKey });
        }
        const signingPrivateKey = signingPrivateKeyRaw === undefined ? undefined : copyBytes(signingPrivateKeyRaw);
        const distributionMessage = distributionMessageRaw === undefined ? undefined : copyBytes(distributionMessageRaw);
        // HB-729 addendum 30: the eviction watermark and
        // ranges are lawful state fields both stores persist
        // whole — the rebuild used to drop them, so a
        // host-built result's replay classification silently
        // reset at migration. Validate and carry them; the
        // consistency assert below then judges their
        // coherence against the retained skipped keys.
        let skippedEvictedThrough;
        if (skippedEvictedThroughRaw !== undefined) {
            if (typeof skippedEvictedThroughRaw !== 'number' ||
                !Number.isSafeInteger(skippedEvictedThroughRaw) ||
                skippedEvictedThroughRaw < 0 ||
                skippedEvictedThroughRaw > MAX_SENDER_ITERATION) {
                badResult('applyMigration needs every sender-key skipped eviction watermark to be an iteration in domain', 'senderKeys');
            }
            skippedEvictedThrough = skippedEvictedThroughRaw;
        }
        let skippedEvictedRanges;
        if (skippedEvictedRangesRaw !== undefined) {
            if (probeIsArray(skippedEvictedRangesRaw) !== true) {
                badResult('applyMigration needs every sender-key skipped eviction ranges field to be an array of ranges', 'senderKeys');
            }
            const rangesCount = readResult(() => skippedEvictedRangesRaw.length, 'senderKeys');
            if (typeof rangesCount !== 'number' || !Number.isSafeInteger(rangesCount) || rangesCount < 0 || rangesCount > signal_store_js_1.MAX_EVICTED_RANGES) {
                badResult('applyMigration needs every sender-key skipped eviction ranges field to hold at most the written range cap', 'senderKeys');
            }
            skippedEvictedRanges = [];
            let previousRangeThrough = -1;
            for (let rangeIndex = 0; rangeIndex < rangesCount; rangeIndex += 1) {
                const rangeEntry = readResult(() => skippedEvictedRangesRaw[rangeIndex], 'senderKeys');
                const rangeFrom = isRecord(rangeEntry) ? readResult(() => rangeEntry['from'], 'senderKeys') : undefined;
                const rangeThrough = isRecord(rangeEntry) ? readResult(() => rangeEntry['through'], 'senderKeys') : undefined;
                const rangeKeys = isRecord(rangeEntry) ? readResult(() => Object.keys(rangeEntry), 'senderKeys') : [];
                if (!isRecord(rangeEntry) ||
                    rangeKeys.some((rangeKey) => rangeKey !== 'from' && rangeKey !== 'through') ||
                    typeof rangeFrom !== 'number' ||
                    !Number.isSafeInteger(rangeFrom) ||
                    rangeFrom < 0 ||
                    rangeFrom > MAX_SENDER_ITERATION ||
                    typeof rangeThrough !== 'number' ||
                    !Number.isSafeInteger(rangeThrough) ||
                    rangeThrough < 0 ||
                    rangeThrough > MAX_SENDER_ITERATION ||
                    rangeFrom > rangeThrough ||
                    rangeFrom <= previousRangeThrough) {
                    badResult('applyMigration needs every sender-key skipped eviction range to be a sorted in-domain range', 'senderKeys');
                }
                previousRangeThrough = rangeThrough;
                skippedEvictedRanges.push({ from: rangeFrom, through: rangeThrough });
            }
        }
        // HB-975 addendum 12: the store caps a distribution snapshot
        // at 4096 bytes and refuses inconsistent states (a skipped
        // key at or ahead of the chain iteration, a garbage or
        // foreign distribution snapshot, a signing pair mismatch).
        // Mirror both here so the refusal lands before the first
        // write, not after creds and identity already landed.
        if ((signingPrivateKeyRaw !== undefined && (!signingPrivateKey || signingPrivateKey.length !== 32)) ||
            (distributionMessageRaw !== undefined &&
                (!distributionMessage || distributionMessage.length === 0 || distributionMessage.length > 4096))) {
            badResult('applyMigration needs sender-key signingPrivateKey/distributionMessage to be byte arrays when present', 'senderKeys');
        }
        const validatedState = {
            keyId: stateKeyId,
            iteration: iteration,
            chainKey: chainKey,
            signingPublicKey: signingPublicKey,
            skippedMessageKeys,
            ...(skippedEvictedThrough !== undefined ? { skippedEvictedThrough } : {}),
            ...(skippedEvictedRanges !== undefined ? { skippedEvictedRanges } : {}),
            ...(signingPrivateKey ? { signingPrivateKey } : {}),
            ...(distributionMessage ? { distributionMessage } : {})
        };
        (0, signal_store_js_1.assertSenderKeyStateConsistent)(validatedState, (reason) => badResult(`applyMigration needs every sender-key state to be consistent: ${reason}`, 'senderKeys'));
        senderKeys.push({
            stateKey: stateKey,
            state: validatedState
        });
    }
    const lidMappings = [];
    for (const entry of lidMappingEntries) {
        const pnJid = isRecord(entry) ? readResult(() => entry['pnJid'], 'lidMappings') : undefined;
        const lidJid = isRecord(entry) ? readResult(() => entry['lidJid'], 'lidMappings') : undefined;
        // HB-975 addendum 10: mirror the identity map's link()
        // shape (PN form first, LID form second, 1-32 digit users)
        // here — link runs last, so its refusal used to land after
        // every other write. Validated whether or not a map is
        // supplied, like the non-empty check it replaces.
        if (typeof pnJid !== 'string' || typeof lidJid !== 'string' || !isValidLidMappingPair(pnJid, lidJid)) {
            badResult('applyMigration needs every result.lidMappings entry to carry a valid phone-number/LID address pair', 'lidMappings');
        }
        lidMappings.push({ pnJid: pnJid, lidJid: lidJid });
    }
    // HB-975 addendum 10: distinct destination keys past a
    // collection cap would be evicted by the adapter as later
    // records land, so the summary would count records the store
    // no longer holds. Refuse the over-cap result up front;
    // duplicates collapse first, exactly as the apply loops do.
    const distinctCount = (values) => new Set(values).size;
    if (distinctCount(preKeys.map((record) => record.keyId)) > MAX_PRE_KEY_FILES) {
        badResult('applyMigration needs result.preKeys to hold at most 10000 distinct key ids', 'preKeys');
    }
    if (distinctCount(sessions.map((session) => session.address)) > MAX_APPLY_SESSIONS) {
        badResult('applyMigration needs result.sessions to hold at most 2000 distinct addresses', 'sessions');
    }
    if (distinctCount(peerIdentities.map((identity) => identity.identifier)) > MAX_PEER_IDENTITIES) {
        badResult('applyMigration needs result.peerIdentities to hold at most 10000 distinct identifiers', 'peerIdentities');
    }
    if (distinctCount(senderKeys.map((senderKey) => senderKey.stateKey)) > MAX_SENDER_KEY_FILES) {
        badResult('applyMigration needs result.senderKeys to hold at most 1000 distinct state keys', 'senderKeys');
    }
    if (distinctCount(lidMappings.map((mapping) => mapping.pnJid)) > MAX_LID_MAPPINGS ||
        distinctCount(lidMappings.map((mapping) => mapping.lidJid)) > MAX_LID_MAPPINGS) {
        badResult('applyMigration needs result.lidMappings to hold at most 10000 distinct addresses per side', 'lidMappings');
    }
    if (nextPreKeyIdRaw !== undefined &&
        (typeof nextPreKeyIdRaw !== 'number' || !Number.isInteger(nextPreKeyIdRaw) || nextPreKeyIdRaw < 1 || nextPreKeyIdRaw > MAX_PRE_KEY_ID)) {
        badResult('applyMigration needs result.nextPreKeyId to be an integer inside the pre-key id space when present', 'nextPreKeyId');
    }
    const nextPreKeyId = nextPreKeyIdRaw;
    // HB-975 addendum 60: the target must be proven empty
    // before the first write. Applying into a store that
    // already holds an account merged silently: creds and
    // identity were overwritten while the previous account's
    // pre-keys, sessions, pins and sender-key states survived
    // under the new identity. Every slot the targets can
    // enumerate is probed; a slot that cannot be read cannot
    // be proven empty and refuses the same way. Clear the
    // target store (or apply into a fresh one) to migrate.
    const nonEmptyTarget = (slot) => {
        throw migrationError('bad-targets', `applyMigration target store is not empty (${slot} already holds a record); clear the target store before migrating into it`, { slot });
    };
    // fix2483: judge a target load answer carrier before
    // adoption — a definitive answer Promise cannot prove
    // its slot empty, the same bad-targets refusal an
    // unreadable slot takes. The adopted settlement keeps
    // handlers, so a late rejection never orphans. The
    // inner wrappers below (enumeration, pairing window,
    // retired ids, tombstones) await host calls inside
    // their own async bodies, so they judge through this
    // same gate instead of a bare await.
    // fix2551 (HB-975 addendum 131): the judgement runs at
    // every thenable level of the answer, not only the
    // carrier the target returns.
    const awaitTargetAnswer = async (slot, answer) => {
        const outcome = await adoptJudgedAnswer(answer);
        if (outcome.definitive) {
            return nonEmptyTarget(`${slot} could not be read to prove it empty`);
        }
        return outcome.value;
    };
    const probeTarget = async (slot, read) => {
        try {
            const result = await awaitTargetAnswer(slot, read());
            // Returning the raw answer from this async
            // function re-assimilates it outside the try: a
            // target answer revoked after its read crossed
            // the promise boundary threw a raw TypeError out
            // of that second `then` read instead of the
            // could-not-be-read refusal. Probe readability
            // inside the wrap (the callBackend discipline).
            let resultThen;
            if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
                try {
                    resultThen = result.then;
                    Object.getPrototypeOf(result);
                }
                catch {
                    return nonEmptyTarget(`${slot} could not be read to prove it empty`);
                }
            }
            // HB-1004 addendum 264 (migration facet): the probe
            // above is not the last read — the return
            // assimilation reads `then` again outside this try,
            // and an answer flipping between the two escaped
            // raw. The assimilation is judged here, in the
            // same synchronous stretch as the return (the
            // callBackend discipline): a non-thenable answer
            // is probed once more; a thenable one is
            // assimilated inside the wrap first.
            if (typeof resultThen === 'function') {
                const assimilated = await (0, thenable_js_1.adoptThenable)(result);
                if (assimilated !== null && (typeof assimilated === 'object' || typeof assimilated === 'function')) {
                    try {
                        void assimilated.then;
                        Object.getPrototypeOf(assimilated);
                    }
                    catch {
                        return nonEmptyTarget(`${slot} could not be read to prove it empty`);
                    }
                }
                return assimilated;
            }
            if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
                try {
                    void result.then;
                }
                catch {
                    return nonEmptyTarget(`${slot} could not be read to prove it empty`);
                }
            }
            return result;
        }
        catch (error) {
            // The classification itself must survive a revoked
            // throw: instanceof runs the proxy's getPrototypeOf
            // trap, which throws raw once revoked.
            const isBadTargets = isKernelError(error) && error.code === 'migration/bad-targets';
            if (isBadTargets) {
                throw error;
            }
            return nonEmptyTarget(`${slot} could not be read to prove it empty`);
        }
    };
    const probeRequired = async (slot, method, read) => {
        if (typeof method !== 'function') {
            return nonEmptyTarget(`${slot} cannot be proven empty (the target store has no load method for it)`);
        }
        return probeTarget(slot, read);
    };
    if ((await probeRequired('creds', loadCreds, () => loadCreds.call(credsStore))) !== undefined) {
        nonEmptyTarget('creds');
    }
    if ((await probeRequired('signal identity', loadIdentity, () => loadIdentity.call(signalStore))) !== undefined) {
        nonEmptyTarget('signal identity');
    }
    if ((await probeRequired('registration id', loadRegistrationId, () => loadRegistrationId.call(signalStore))) !== undefined) {
        nonEmptyTarget('registration id');
    }
    const probeEnumeration = async (slot, read) => {
        // HB-1004 addendum 196: the enumeration's length is a
        // host-answer dereference like the answer itself — a
        // Proxy array whose length getter throws used to escape
        // applyMigration as a raw host Error with no migration
        // code. The length is read inside probeTarget, so an
        // unreadable enumeration refuses as "could not be read
        // to prove it empty", never as a raw throw.
        const length = await probeTarget(slot, async () => {
            const entries = await awaitTargetAnswer(slot, read());
            if (!Array.isArray(entries)) {
                nonEmptyTarget(`${slot} enumeration did not answer a list`);
            }
            const count = entries.length;
            if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
                nonEmptyTarget(`${slot} enumeration did not answer a list`);
            }
            return count;
        });
        if (length > 0) {
            nonEmptyTarget(slot);
        }
    };
    await probeEnumeration('pre-keys', () => probeRequired('pre-keys', loadPreKeyIds, () => loadPreKeyIds.call(signalStore)));
    if (loadSignedPreKeyIds !== undefined) {
        await probeEnumeration('signed pre-keys', () => loadSignedPreKeyIds.call(signalStore));
    }
    else if ((await probeRequired('signed pre-key', loadCurrentSignedPreKey, () => loadCurrentSignedPreKey.call(signalStore))) !== undefined) {
        nonEmptyTarget('signed pre-key');
    }
    // fix1278 (HB-975 addendum 88): enumeration is
    // optional on the store contract, so its absence
    // cannot skip the proof — a target without it used
    // to pass with a previous account's sessions still
    // stored, silently overwritten at migrated
    // addresses and mixed in at the rest. Without
    // enumeration each migrated key is probed
    // directly, the signed-pre-key fallback above; a
    // target with neither enumeration nor the per-key
    // load cannot prove the collection empty and
    // refuses like every unprovable slot.
    if (loadSessionAddresses !== undefined) {
        await probeEnumeration('sessions', () => loadSessionAddresses.call(signalStore));
    }
    else {
        for (const address of [...new Set(sessions.map((session) => session.address))]) {
            if ((await probeRequired('sessions', loadSessionByAddress, () => loadSessionByAddress.call(signalStore, address))) !== undefined) {
                nonEmptyTarget('sessions');
            }
        }
    }
    if (loadPeerIdentityIds !== undefined) {
        await probeEnumeration('peer identities', () => loadPeerIdentityIds.call(signalStore));
    }
    else {
        for (const identifier of [...new Set(peerIdentities.map((identity) => identity.identifier))]) {
            if ((await probeRequired('peer identities', loadPeerIdentityById, () => loadPeerIdentityById.call(signalStore, identifier))) !== undefined) {
                nonEmptyTarget('peer identities');
            }
        }
    }
    if (loadSenderKeyStateKeys !== undefined) {
        await probeEnumeration('sender-key states', () => loadSenderKeyStateKeys.call(signalStore));
    }
    else {
        for (const stateKey of [...new Set(senderKeys.map((senderKey) => senderKey.stateKey))]) {
            if ((await probeRequired('sender-key states', loadSenderKeyStateByKey, () => loadSenderKeyStateByKey.call(signalStore, stateKey))) !== undefined) {
                nonEmptyTarget('sender-key states');
            }
        }
    }
    if (loadPreKeyHighWater !== undefined && (await probeTarget('pre-key high-water mark', () => loadPreKeyHighWater.call(signalStore))) !== undefined) {
        nonEmptyTarget('pre-key high-water mark');
    }
    // HB-975 addendum 64: the derived slots are part of the
    // emptiness proof. A partially cleared target (main
    // records deleted, derived slots left behind) used to
    // pass: the previous account's pairing window charged
    // its spent attempts to the migrated identity, its
    // retired sender-key ids could refuse a legitimate
    // distribution reusing an id, and its group-holder
    // baselines skewed departure detection — all under the
    // new identity. Residue in any of them refuses before
    // the first write, like every slot above.
    if (loadPairingWindow !== undefined) {
        const windowResidue = await probeTarget('pairing window', async () => {
            const window = await awaitTargetAnswer('pairing window', loadPairingWindow.call(credsStore));
            if (window === undefined) {
                return false;
            }
            // The cleared state (no attempts, no window start)
            // carries no budget to inherit; anything else —
            // including a shape this proof cannot read — is
            // residue.
            if (!window || typeof window !== 'object' || Array.isArray(window)) {
                return true;
            }
            const attempts = window['attempts'];
            const windowStartedAt = window['windowStartedAt'];
            return !(attempts === 0 && windowStartedAt === 0);
        });
        if (windowResidue) {
            nonEmptyTarget('pairing window');
        }
    }
    const migratedStateKeys = [...new Set(senderKeys.map((senderKey) => senderKey.stateKey))];
    if (loadRetiredSenderKeyIds !== undefined) {
        for (const stateKey of migratedStateKeys) {
            const retiredResidue = await probeTarget('retired sender-key ids', async () => {
                const ids = await awaitTargetAnswer('retired sender-key ids', loadRetiredSenderKeyIds.call(signalStore, stateKey));
                if (ids === undefined) {
                    return false;
                }
                if (!Array.isArray(ids)) {
                    return true;
                }
                const count = ids.length;
                return typeof count !== 'number' || count > 0;
            });
            if (retiredResidue) {
                nonEmptyTarget('retired sender-key ids');
            }
        }
    }
    if (loadGroupSenderKeyHolders !== undefined) {
        // The holders slot is keyed by group; the migrated
        // state keys name their groups (`own:<group>` /
        // `peer:<group>:<sender>`). A state key in neither
        // form names no group this proof can probe.
        const migratedGroups = new Set();
        for (const stateKey of migratedStateKeys) {
            if (stateKey.startsWith('own:') && stateKey.length > 'own:'.length) {
                migratedGroups.add(stateKey.slice('own:'.length));
            }
            else if (stateKey.startsWith('peer:')) {
                const separator = stateKey.lastIndexOf(':');
                if (separator > 'peer:'.length) {
                    migratedGroups.add(stateKey.slice('peer:'.length, separator));
                }
            }
        }
        for (const groupId of migratedGroups) {
            if ((await probeTarget('group sender-key holders', () => loadGroupSenderKeyHolders.call(signalStore, groupId))) !== undefined) {
                nonEmptyTarget('group sender-key holders');
            }
        }
    }
    // HB-975 addendum 65: the tombstone slot is keyed by
    // session address, and the migrated addresses are known
    // exactly — probe each one, mirroring the retired-ids
    // probe above. A non-empty leftover refuses before the
    // first write; an absent slot (or an empty list, which
    // classifies nothing) is no residue.
    if (loadSessionPruneTombstones !== undefined) {
        const migratedAddresses = [...new Set(sessions.map((session) => session.address))];
        for (const address of migratedAddresses) {
            const tombstoneResidue = await probeTarget('session prune tombstones', async () => {
                const tombstones = await awaitTargetAnswer('session prune tombstones', loadSessionPruneTombstones.call(signalStore, address));
                if (tombstones === undefined) {
                    return false;
                }
                if (!Array.isArray(tombstones)) {
                    return true;
                }
                const count = tombstones.length;
                return typeof count !== 'number' || count > 0;
            });
            if (tombstoneResidue) {
                nonEmptyTarget('session prune tombstones');
            }
        }
    }
    // HB-975 addendum 92 (fix1676): the message-secret slot
    // is enumerated like every other collection — a
    // partially cleared target kept the previous account's
    // secrets loadable under the migrated identity, and
    // the proof never asked. A store carrying the slot
    // without the enumeration cannot prove it empty and
    // refuses like every unprovable slot (the fix1278
    // discipline); a store without the slot retains
    // nothing to inherit.
    if (loadListIds !== undefined) {
        await probeEnumeration('message secrets', () => loadListIds.call(signalStore, 'message-secret'));
    }
    else if (loadMessageSecretSlot !== undefined || saveMessageSecretSlot !== undefined) {
        nonEmptyTarget('message secrets cannot be proven empty (the target store carries the slot without its enumeration)');
    }
    // HB-676 addendum 106: the save phase wraps every host
    // save/link call like the load phase already wraps its
    // probes. A host save throwing a plain Error used to escape
    // raw — no migration/* code, no signal which slot failed,
    // and no warning that earlier writes had already landed
    // (the emptiness proof then refuses a re-apply until the
    // host clears the half-migrated target by hand). A
    // KernelError is the store's own structured verdict and
    // passes through; anything else becomes
    // migration/apply-failed naming the slot, with partial:true
    // once the first write has landed.
    let writesLanded = false;
    const applySave = async (slot, invoke) => {
        let ack;
        let refusedCarrier = false;
        try {
            const answer = invoke();
            // fix2483: a definitive save answer Promise is
            // the target declaring the write failed beside
            // its lawful settlement — the same apply-failed
            // verdict a refused ack record takes below, and
            // the summary never counts it as landed. The
            // adopted settlement keeps handlers, so a late
            // rejection never orphans.
            // fix2551 (HB-975 addendum 131): the judgement
            // runs at every thenable level of the answer,
            // not only the carrier the target returns.
            const outcome = await adoptJudgedAnswer(answer);
            if (outcome.definitive) {
                refusedCarrier = true;
            }
            else {
                ack = outcome.value;
            }
        }
        catch (error) {
            // HB-676 addendum 133: a KernelError is the
            // store's own structured verdict — but passing
            // it through raw dropped the migration context
            // exactly on the common failure mode (the
            // bundled stores throw KernelErrors: disk full,
            // backend down). The host retrying then met the
            // emptiness proof's "target non-empty" with no
            // signal that creds had already landed. Wrap
            // it like every other failure, keeping the
            // store's code as the cause.
            if (isKernelError(error)) {
                throw migrationError('apply-failed', `applyMigration ${slot} save failed: ${(0, errors_js_1.safeErrorMessage)(error)}`, {
                    slot,
                    partial: writesLanded,
                    causeCode: error.code
                });
            }
            throw migrationError('apply-failed', `applyMigration ${slot} save failed: ${(0, errors_js_1.safeErrorMessage)(error)}`, {
                slot,
                partial: writesLanded
            });
        }
        // HB-1015 addendum 57 (fix1871): a false/null ack
        // is the target store's definitive "not written"
        // verdict — the summary counted it as landed and
        // the host could discard the legacy source over
        // an empty target. It is the same apply-failed
        // verdict a throw earns; a void or object ack
        // stays lawful.
        // fix2011 (HB-1015 addendum 94): a primitive/array ack
        // is refused exactly like false/null.
        if (refusedCarrier || isRefusedAck(ack)) {
            throw migrationError('apply-failed', `applyMigration ${slot} save was refused by the target store`, {
                slot,
                partial: writesLanded
            });
        }
        writesLanded = true;
    };
    await applySave('creds', () => saveCreds.call(credsStore, creds));
    // Representation translation at this boundary: credentials hold the
    // identity public key as 32 raw bytes (the creds normalization
    // contract), while the signal store holds the 33-byte prefixed form
    // (0x05 type prefix plus the 32 key bytes) that the provider itself
    // generates and validates on load. Prefix it here so a migrated
    // identity is indistinguishable from a native one.
    const identityPublicKey = new Uint8Array(33);
    identityPublicKey[0] = 0x05;
    identityPublicKey.set(creds.identityKey.publicKey, 1);
    await applySave('identity', () => saveIdentity.call(signalStore, {
        publicKey: identityPublicKey,
        privateKey: new Uint8Array(creds.identityKey.privateKey)
    }));
    await applySave('registration-id', () => saveRegistrationId.call(signalStore, creds.registrationId));
    // The summary counts distinct destination keys actually applied:
    // a result carrying two records for one key (only possible for a
    // hand-built result — the converter rejects collisions) applies
    // the first and does not count the phantom duplicate.
    const appliedPreKeyIds = new Set();
    let preKeyCount = 0;
    for (const record of preKeys) {
        if (appliedPreKeyIds.has(record.keyId)) {
            continue;
        }
        appliedPreKeyIds.add(record.keyId);
        // HB-608 addendum 1: the same representation translation
        // the identity and signed pre-key get below. The converter
        // carries one-time pre-key public keys as 32 raw bytes;
        // stored verbatim, every pkmsg naming a migrated id failed
        // deterministically as corrupt-pre-key. Prefix a 32-byte
        // key; an already-prefixed record crosses unchanged.
        let publicKey = record.keyPair.publicKey;
        if (publicKey.length === 32) {
            const prefixed = new Uint8Array(33);
            prefixed[0] = 0x05;
            prefixed.set(publicKey, 1);
            publicKey = prefixed;
        }
        await applySave('pre-key', () => savePreKey.call(signalStore, {
            keyId: record.keyId,
            keyPair: { publicKey, privateKey: record.keyPair.privateKey }
        }));
        preKeyCount += 1;
    }
    // Seed the one-time pre-key high-water mark (O-1490-A): the
    // provider re-seeds its in-memory mark from the stored ids plus
    // this persisted slot, but a migrated id that gets consumed (and
    // therefore deleted) before the provider ever mints would vanish
    // from the stored id set, and a later provider could re-mint it
    // with different material while the migrated bundle is still
    // circulating. Persisting the highest migrated id at this
    // boundary closes that window; the slot is monotonic, so seeding
    // can never move an existing mark backwards.
    // HB-966: the seed is the higher of the highest STORED id and
    // the legacy counter's last issued id (nextPreKeyId - 1). The
    // old guard seeded only when at least one pre-key file survived
    // and only from stored ids, so a legacy life whose pre-keys
    // were all consumed migrated with no mark at all and the
    // provider's bootstrap re-minted ids 1..30 the legacy life had
    // already published; ids in the gap above the highest stored
    // id were re-minted the same way.
    const counterFloor = nextPreKeyId !== undefined ? nextPreKeyId - 1 : 0;
    let maxMigratedId = 0;
    for (const id of appliedPreKeyIds) {
        if (id > maxMigratedId) {
            maxMigratedId = id;
        }
    }
    const highWaterSeed = Math.max(maxMigratedId, counterFloor);
    if (highWaterSeed > 0 && savePreKeyHighWater !== undefined) {
        const saveHighWater = savePreKeyHighWater;
        await applySave('pre-key-high-water', () => saveHighWater.call(signalStore, highWaterSeed));
    }
    if (signedPreKey) {
        // Same representation translation as the identity key above
        // (HB-608): the converter carries the signed pre-key public
        // key as 32 raw bytes, while the provider requires the
        // 33-byte prefixed form and rejects anything else with
        // `signal/corrupt-signed-pre-key`, which permanently blocked
        // bundle upload and rotation for migrated clients. Prefix a
        // 32-byte key here; a record that already carries the
        // prefixed form crosses unchanged.
        let publicKey = signedPreKey.keyPair.publicKey;
        if (publicKey.length === 32) {
            const prefixed = new Uint8Array(33);
            prefixed[0] = 0x05;
            prefixed.set(publicKey, 1);
            publicKey = prefixed;
        }
        await applySave('signed-pre-key', () => saveSignedPreKey.call(signalStore, {
            keyId: signedPreKey.keyId,
            keyPair: { publicKey, privateKey: signedPreKey.keyPair.privateKey },
            signature: signedPreKey.signature
        }));
    }
    const appliedSessionAddresses = new Set();
    let sessionCount = 0;
    for (const session of sessions) {
        if (appliedSessionAddresses.has(session.address)) {
            continue;
        }
        appliedSessionAddresses.add(session.address);
        await applySave('session', () => saveSession.call(signalStore, session.address, session.serialized));
        sessionCount += 1;
    }
    const appliedPeerIdentifiers = new Set();
    let peerIdentityCount = 0;
    for (const identity of peerIdentities) {
        if (appliedPeerIdentifiers.has(identity.identifier)) {
            continue;
        }
        appliedPeerIdentifiers.add(identity.identifier);
        await applySave('peer-identity', () => savePeerIdentity.call(signalStore, identity.identifier, identity.identityKey));
        peerIdentityCount += 1;
    }
    const appliedSenderKeyStates = new Set();
    let senderKeyCount = 0;
    for (const senderKey of senderKeys) {
        if (appliedSenderKeyStates.has(senderKey.stateKey)) {
            continue;
        }
        appliedSenderKeyStates.add(senderKey.stateKey);
        await applySave('sender-key', () => saveSenderKeyState.call(signalStore, senderKey.stateKey, senderKey.state));
        senderKeyCount += 1;
    }
    let lidMappingCount = 0;
    if (identityMapRaw !== undefined && linkIdentity !== undefined) {
        const appliedLidPns = new Set();
        const appliedLidLids = new Set();
        for (const mapping of lidMappings) {
            // HB-975 addendum 80: collisions judge the
            // canonical key the identity map links by — a
            // hosted spelling of an applied PN is the same
            // pair side, not a second mapping to count.
            if (appliedLidPns.has(canonicalLidMappingKey(mapping.pnJid)) || appliedLidLids.has(canonicalLidMappingKey(mapping.lidJid))) {
                continue;
            }
            appliedLidPns.add(canonicalLidMappingKey(mapping.pnJid));
            appliedLidLids.add(canonicalLidMappingKey(mapping.lidJid));
            await applySave('lid-mapping', () => linkIdentity.call(identityMapRaw, mapping.pnJid, mapping.lidJid));
            lidMappingCount += 1;
        }
    }
    return {
        preKeys: preKeyCount,
        signedPreKey: signedPreKey !== undefined,
        sessions: sessionCount,
        peerIdentities: peerIdentityCount,
        senderKeys: senderKeyCount,
        lidMappings: lidMappingCount
    };
};
//# sourceMappingURL=convert.js.map