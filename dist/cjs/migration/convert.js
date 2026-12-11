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
const creds_js_1 = require("../kernel/session/creds.js");
// Collection budgets mirror the v3 store caps (invariant A): a source
// directory larger than the target store is rejected per component
// past the cap instead of being silently truncated by eviction.
const MAX_PRE_KEY_FILES = 10_000;
const MAX_SESSION_FILES = 1_000;
const MAX_SENDER_KEY_FILES = 1_000;
const MAX_PEER_IDENTITIES = 10_000;
const MAX_APP_STATE_KEYS = 256;
const MAX_APP_STATE_VERSIONS = 256;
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
const MAX_ENTITY_FILE_BYTES = 1024 * 1024;
const MAX_APP_STATE_KEY_DATA_BYTES = 4096;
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
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isByteArray = (value) => Array.isArray(value) &&
    value.every((entry) => typeof entry === 'number' && Number.isInteger(entry) && entry >= 0 && entry <= 255);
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
    const name = userPart.split(/[:.]/)[0] ?? '';
    if (!PEER_NAME_PATTERN.test(name)) {
        return undefined;
    }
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
    // missing device defaults to device 1, the same default the
    // provider applies to bare identifiers. Rendering the bare name
    // here stored the pin under a key no provider lookup ever uses,
    // so a migrated device-0 / bare pin silently did nothing.
    return `${name}.${device ?? 1}`;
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
const readJsonFile = async (dir, name) => {
    let text;
    try {
        const stat = await node_fs_1.promises.stat(node_path_1.default.join(dir, name));
        if (stat.size > MAX_ENTITY_FILE_BYTES) {
            return { ok: false, reason: `file is ${stat.size} bytes, above the ${MAX_ENTITY_FILE_BYTES}-byte conversion cap` };
        }
        text = await node_fs_1.promises.readFile(node_path_1.default.join(dir, name), 'utf8');
    }
    catch (err) {
        return { ok: false, reason: `file could not be read: ${err instanceof Error ? err.message : String(err)}` };
    }
    try {
        return { ok: true, value: JSON.parse(text) };
    }
    catch {
        return { ok: false, reason: 'file is not valid JSON' };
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
    if (raw['registered'] === false) {
        throw migrationError('not-registered', 'legacy creds are marked unregistered: there is no completed session to migrate; pair again on v3 instead');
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
    const meRaw = raw['me'];
    if (meRaw !== undefined) {
        if (!isRecord(meRaw) || typeof meRaw['id'] !== 'string' || meRaw['id'].trim().length === 0 || /\s/.test(meRaw['id'])) {
            throw migrationError('bad-creds', 'legacy creds field "me" must be an object with a non-empty string id', { field: 'me' });
        }
        rawCreds.me = { id: meRaw['id'], ...(typeof meRaw['name'] === 'string' ? { name: meRaw['name'] } : {}) };
        meUser = meRaw['id'].split('@')[0]?.split(':')[0];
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
        rawCreds.accountDetails = Buffer.from(JSON.stringify(accountRaw), 'utf8');
        accountMoved = true;
    }
    else if (accountRaw !== undefined) {
        report.add('creds/account-details', 'rejected', 'legacy "account" field is not an object; its bytes cannot be preserved exactly');
    }
    let creds;
    try {
        creds = (0, creds_js_1.normalizeCredentials)(rawCreds);
    }
    catch (err) {
        throw migrationError('bad-creds', `legacy credentials failed v3 normalization: ${err instanceof Error ? err.message : String(err)}`);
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
                if (identifier === undefined || !keyBytes) {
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
    return { creds, ...(signedPreKey ? { signedPreKey } : {}), peerIdentities, meUser, nextPreKeyId };
};
/**
 * Reverse the predecessor session-file identifier encoding, then render
 * the v3 peer address. The device is always explicit (`name.device`,
 * defaulting to device 1): the signal provider normalizes every peer
 * id to that form before querying the store, so a bare `name` key
 * would never be found.
 */
const sessionAddressFromIdentifier = (identifier) => {
    const decoded = identifier.replace(/_/g, '.');
    const atIndex = decoded.indexOf('@');
    const userPart = atIndex >= 0 ? decoded.slice(0, atIndex) : decoded;
    const name = userPart.split(/[:.-]/)[0];
    if (!name || name.length === 0) {
        return undefined;
    }
    const deviceMatch = /[:.-](\d+)$/.exec(userPart);
    let device = 1;
    if (deviceMatch) {
        // The device is range-sanitised at this boundary: an
        // out-of-range device would render an address the provider
        // rejects, leaving the session under an unreachable key.
        const parsed = deviceFromDigits(deviceMatch[1]);
        if (parsed === undefined) {
            return undefined;
        }
        device = parsed;
    }
    return `${name}.${device}`;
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
    seen.sessionAddresses.add(address);
    result.sessions.push({ address, serialized: JSON.stringify(read.value) });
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
    try {
        return JSON.parse(bytes.toString('utf8'));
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
    const state = {
        keyId: keyIdRaw,
        iteration: iterationRaw,
        chainKey,
        signingPublicKey,
        skippedMessageKeys: []
    };
    const signingPrivate = checkedKeyBytes(signingPairCandidate['private'] ?? signingPairCandidate['privKey'], 32, 'senderSigningKey.private');
    if (signingPrivate) {
        state.signingPrivateKey = signingPrivate;
    }
    const messageKeysRaw = chosenState['senderMessageKeys'];
    if (Array.isArray(messageKeysRaw)) {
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
                messageKey) {
                state.skippedMessageKeys.push({ iteration: entryIteration, messageKey });
            }
        }
        if (state.skippedMessageKeys.length > MAX_PROVIDER_SKIPPED_MESSAGE_KEYS) {
            // Keep the newest skipped keys (highest iterations): they
            // cover the most recent out-of-order deliveries, and the
            // provider cap makes the oldest ones unreachable anyway.
            state.skippedMessageKeys.sort((a, b) => a.iteration - b.iteration);
            state.skippedMessageKeys = state.skippedMessageKeys.slice(-MAX_PROVIDER_SKIPPED_MESSAGE_KEYS);
        }
    }
    return state;
};
const convertSenderKeyFile = async (dir, name, rest, meUser, result, report, seen) => {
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
    const senderUser = sender.split('@')[0] ?? sender;
    const senderName = senderUser.split(':')[0]?.split('.')[0] ?? senderUser;
    const deviceMatch = /[:.](\d+)$/.exec(senderUser);
    let device = 1;
    if (deviceMatch) {
        // Range-sanitised like every other device at this boundary: an
        // out-of-range device would build a state key the provider
        // (device 0-255) never constructs.
        const parsed = deviceFromDigits(deviceMatch[1]);
        if (parsed === undefined) {
            report.add(`sender-key/${groupId}`, 'rejected', 'sender device is outside the provider range (0-255); the state would land under a key the provider never queries', name);
            return;
        }
        device = parsed;
    }
    // The peer form always carries the device explicitly (`name.device`,
    // defaulting to device 1), matching the key the provider queries.
    const stateKey = meUser !== undefined && senderName === meUser ? `own:${groupId}` : `peer:${groupId}:${senderName}.${device}`;
    if (seen.senderKeyStates.has(stateKey)) {
        report.add(`sender-key/${groupId}`, 'rejected', `another sender-key file already produced the store key "${stateKey}"; the first state is kept and this file does not overwrite it`, name);
        return;
    }
    seen.senderKeyStates.add(stateKey);
    result.senderKeys.push({ stateKey, state });
    report.add(`sender-key/${groupId}`, 'moved', `group sender-key state carried over under store key "${stateKey}"`, name);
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
    if (!keyData || keyData.length === 0 || keyData.length > MAX_APP_STATE_KEY_DATA_BYTES || !keyIdBytes) {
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
    report.add(`app-state-sync-key/${keyId}`, 'moved', 'app-state sync key carried over as conversion data (the v3 store contract has no slot for it yet; the host keeps it or feeds an app-state keys provider)', name);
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
    const version = typeof versionRaw === 'number' && Number.isInteger(versionRaw) && versionRaw >= 0 ? versionRaw : undefined;
    result.appStateSyncVersions.push({ collection, ...(version !== undefined ? { version } : {}), serialized: JSON.stringify(read.value) });
    report.add(`app-state-sync-version/${collection}`, 'moved', 'app-state collection version carried over as conversion data (the v3 store contract has no slot for it yet)', name);
};
/** True when a rendered PN/LID pair has the address shapes the identity map requires (numeric users, PN server first, LID server second). */
const isValidLidMappingPair = (pnJid, lidJid) => {
    // HB-975 addendum 10: the identity map bounds user parts to
    // 1-32 digits; an unbounded digit check let a 33-digit user
    // through conversion and apply pre-validation, to be refused
    // by link() only after every other write had landed.
    const numericUser = (jid) => /^[0-9]{1,32}$/.test(jid.split('@')[0]?.split(':')[0] ?? '');
    return (0, identity_js_1.classifyAddress)(pnJid) === 'user-pn' && (0, identity_js_1.classifyAddress)(lidJid) === 'user-lid' && numericUser(pnJid) && numericUser(lidJid);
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
    if (seen.lidPns.has(pnJid) || seen.lidLids.has(lidJid)) {
        report.add(`lid-mapping/${pn}`, 'rejected', 'LID mapping shares a phone-number or LID side with an earlier mapping; the first pair is kept and this one does not displace it', name);
        return;
    }
    seen.lidPns.add(pnJid);
    seen.lidLids.add(lidJid);
    result.lidMappings.push({ pnJid, lidJid });
    report.add(`lid-mapping/${pn}`, 'moved', 'LID<->PN mapping carried over as conversion data; applied when the caller supplies an identity map', name);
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
        names = (await node_fs_1.promises.readdir(sourceDir)).sort();
    }
    catch (err) {
        throw migrationError('source-not-found', `legacy auth-state source directory cannot be listed: ${err instanceof Error ? err.message : String(err)}`);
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
            await convertSenderKeyFile(sourceDir, name, stem.slice('sender-key-'.length), credsOutcome.meUser, result, report, seen);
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
 */
const applyMigration = async (result, targets) => {
    // HB-975 add. 2 + HB-1004 add. 27: snapshot the targets and
    // their methods exactly once, validate the locals, and call
    // only the bound snapshots. Guarding truthiness and re-reading
    // targets.credsStore/signalStore/identityMap (or their methods)
    // at each use let a malformed or changing-getter target throw
    // a raw TypeError after partial writes had landed.
    const credsStoreRaw = targets && typeof targets === 'object' ? targets.credsStore : undefined;
    const signalStoreRaw = targets && typeof targets === 'object' ? targets.signalStore : undefined;
    const identityMapRaw = targets && typeof targets === 'object' ? targets.identityMap : undefined;
    const badTargets = () => {
        throw migrationError('bad-targets', 'applyMigration needs a conversion result plus credsStore and signalStore targets with their save methods');
    };
    if (!result || typeof result !== 'object' || !credsStoreRaw || typeof credsStoreRaw !== 'object' || !signalStoreRaw || typeof signalStoreRaw !== 'object') {
        badTargets();
    }
    const credsStore = credsStoreRaw;
    const signalStore = signalStoreRaw;
    const saveCreds = credsStore.save;
    const saveIdentity = signalStore.saveIdentity;
    const saveRegistrationId = signalStore.saveRegistrationId;
    const savePreKey = signalStore.savePreKey;
    const saveSignedPreKey = signalStore.saveSignedPreKey;
    const saveSession = signalStore.saveSession;
    const savePeerIdentity = signalStore.savePeerIdentity;
    const saveSenderKeyState = signalStore.saveSenderKeyState;
    const savePreKeyHighWater = signalStore.savePreKeyHighWater;
    const linkIdentity = identityMapRaw && typeof identityMapRaw === 'object' ? identityMapRaw.link : undefined;
    if (typeof saveCreds !== 'function' ||
        typeof saveIdentity !== 'function' ||
        typeof saveRegistrationId !== 'function' ||
        typeof savePreKey !== 'function' ||
        typeof saveSignedPreKey !== 'function' ||
        typeof saveSession !== 'function' ||
        typeof savePeerIdentity !== 'function' ||
        typeof saveSenderKeyState !== 'function' ||
        (savePreKeyHighWater !== undefined && typeof savePreKeyHighWater !== 'function') ||
        (identityMapRaw !== undefined && typeof linkIdentity !== 'function')) {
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
    const credsRaw = result.creds;
    const preKeysRaw = result.preKeys;
    const signedPreKeyRaw = result.signedPreKey;
    const sessionsRaw = result.sessions;
    const peerIdentitiesRaw = result.peerIdentities;
    const senderKeysRaw = result.senderKeys;
    const lidMappingsRaw = result.lidMappings;
    const appStateSyncKeysRaw = result.appStateSyncKeys;
    const appStateSyncVersionsRaw = result.appStateSyncVersions;
    const nextPreKeyIdRaw = result.nextPreKeyId;
    const badResult = (message, field) => {
        throw migrationError('bad-result', message, field === undefined ? undefined : { field });
    };
    const isKeyPairShape = (value) => {
        if (!isRecord(value)) {
            return false;
        }
        const publicKey = value['publicKey'];
        const privateKey = value['privateKey'];
        return (publicKey instanceof Uint8Array &&
            publicKey.length === 32 &&
            privateKey instanceof Uint8Array &&
            privateKey.length === 32);
    };
    if (!isRecord(credsRaw) ||
        !isKeyPairShape(credsRaw['identityKey']) ||
        !isKeyPairShape(credsRaw['noiseKey']) ||
        typeof credsRaw['registrationId'] !== 'number' ||
        !Number.isInteger(credsRaw['registrationId']) ||
        credsRaw['registrationId'] < 0) {
        badResult('applyMigration needs result.creds with identityKey and noiseKey key pairs and a non-negative integer registrationId');
    }
    const creds = (() => {
        try {
            return (0, creds_js_1.snapshotCredentials)(credsRaw);
        }
        catch {
            return badResult('applyMigration needs result.creds with identityKey and noiseKey key pairs and a non-negative integer registrationId');
        }
    })();
    // The snapshot is the value that will be saved and seeded from;
    // re-check its shape so a getter that changed between the
    // validation read and the snapshot read cannot slip a short
    // key or a bad registrationId into the stores.
    if (creds.identityKey.publicKey.length !== 32 ||
        creds.identityKey.privateKey.length !== 32 ||
        creds.noiseKey.publicKey.length !== 32 ||
        creds.noiseKey.privateKey.length !== 32 ||
        !Number.isInteger(creds.registrationId) ||
        creds.registrationId < 0) {
        badResult('applyMigration needs result.creds with identityKey and noiseKey key pairs and a non-negative integer registrationId');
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
        if (!Array.isArray(value)) {
            badResult(`applyMigration needs result.${field} to be an array`, field);
        }
        const entries = value;
        const count = entries.length;
        if (count > distinctCap * 4) {
            badResult(`applyMigration needs result.${field} to hold at most ${distinctCap} distinct entries`, field);
        }
        const snapshot = [];
        for (let index = 0; index < count; index += 1) {
            snapshot.push(entries[index]);
        }
        return snapshot;
    };
    const preKeyEntries = collectionOf(preKeysRaw, 'preKeys', MAX_PRE_KEY_FILES);
    const sessionEntries = collectionOf(sessionsRaw, 'sessions', MAX_APPLY_SESSIONS);
    const peerIdentityEntries = collectionOf(peerIdentitiesRaw, 'peerIdentities', MAX_PEER_IDENTITIES);
    const senderKeyEntries = collectionOf(senderKeysRaw, 'senderKeys', MAX_SENDER_KEY_FILES);
    const lidMappingEntries = collectionOf(lidMappingsRaw, 'lidMappings', MAX_LID_MAPPINGS);
    if (appStateSyncKeysRaw !== undefined && !Array.isArray(appStateSyncKeysRaw)) {
        badResult('applyMigration needs result.appStateSyncKeys to be an array when present', 'appStateSyncKeys');
    }
    if (appStateSyncVersionsRaw !== undefined && !Array.isArray(appStateSyncVersionsRaw)) {
        badResult('applyMigration needs result.appStateSyncVersions to be an array when present', 'appStateSyncVersions');
    }
    // HB-975 addendum 7: pre-validation must match the destination
    // store exactly (keyId >= 1, a 33-byte public key carrying the
    // 0x05 prefix, sender ranges/cap/dedup below) — anything looser
    // only moved the store's refusal to after the first writes,
    // breaking the fail-before-any-write promise of this block.
    const isIdInRange = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_PRE_KEY_ID;
    const copyBytes = (value) => value instanceof Uint8Array && value.length > 0 ? new Uint8Array(value) : undefined;
    const snapshotPair = (value) => {
        if (!isRecord(value)) {
            return undefined;
        }
        const publicKey = copyBytes(value['publicKey']);
        const privateKey = copyBytes(value['privateKey']);
        return publicKey && privateKey ? { publicKey, privateKey } : undefined;
    };
    // HB-975 add. 1: validate and snapshot every collection entry,
    // not just the containers — a null or malformed entry used to
    // deref into a raw TypeError after creds/identity had landed.
    const preKeys = [];
    for (const entry of preKeyEntries) {
        const keyId = isRecord(entry) ? entry['keyId'] : undefined;
        const keyPair = isRecord(entry) ? snapshotPair(entry['keyPair']) : undefined;
        if (!isIdInRange(keyId) ||
            !keyPair ||
            (keyPair.publicKey.length !== 32 && keyPair.publicKey.length !== 33) ||
            (keyPair.publicKey.length === 33 && keyPair.publicKey[0] !== 0x05) ||
            keyPair.privateKey.length !== 32) {
            badResult('applyMigration needs every result.preKeys entry to carry an in-range keyId and a key pair', 'preKeys');
        }
        preKeys.push({ keyId: keyId, keyPair: keyPair });
    }
    let signedPreKey;
    if (signedPreKeyRaw !== undefined) {
        const keyId = isRecord(signedPreKeyRaw) ? signedPreKeyRaw['keyId'] : undefined;
        const keyPair = isRecord(signedPreKeyRaw) ? snapshotPair(signedPreKeyRaw['keyPair']) : undefined;
        const signature = isRecord(signedPreKeyRaw) ? copyBytes(signedPreKeyRaw['signature']) : undefined;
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
    const fitsStoreKey = (collectionPrefix, part) => part.length + collectionPrefix.length + MAX_STORE_NAMESPACE_PREFIX <= MAX_STORE_KEY_LENGTH && !part.includes('\0');
    const sessions = [];
    for (const entry of sessionEntries) {
        const address = isRecord(entry) ? entry['address'] : undefined;
        const serialized = isRecord(entry) ? entry['serialized'] : undefined;
        // HB-975 addendum 5: pre-validation matches the store —
        // whitespace-only entries are refused before any write.
        // Addendum 10: the same for the adapter key/value length caps.
        if (typeof address !== 'string' ||
            address.trim().length === 0 ||
            !fitsStoreKey('session:', address) ||
            typeof serialized !== 'string' ||
            serialized.trim().length === 0 ||
            serialized.length > MAX_STORE_VALUE_LENGTH) {
            badResult('applyMigration needs every result.sessions entry to carry a non-empty address and serialized string', 'sessions');
        }
        sessions.push({ address: address, serialized: serialized });
    }
    const peerIdentities = [];
    for (const entry of peerIdentityEntries) {
        const identifier = isRecord(entry) ? entry['identifier'] : undefined;
        const identityKey = isRecord(entry) ? copyBytes(entry['identityKey']) : undefined;
        if (typeof identifier !== 'string' ||
            identifier.trim().length === 0 ||
            !fitsStoreKey('peer-identity:', identifier) ||
            !identityKey ||
            identityKey.length !== 33 ||
            identityKey[0] !== 0x05) {
            badResult('applyMigration needs every result.peerIdentities entry to carry a non-empty identifier and identity key bytes', 'peerIdentities');
        }
        peerIdentities.push({ identifier: identifier, identityKey: identityKey });
    }
    const senderKeys = [];
    for (const entry of senderKeyEntries) {
        const stateKey = isRecord(entry) ? entry['stateKey'] : undefined;
        const stateRaw = isRecord(entry) ? entry['state'] : undefined;
        if (typeof stateKey !== 'string' || stateKey.trim().length === 0 || !fitsStoreKey('sender-key:', stateKey) || !isRecord(stateRaw)) {
            badResult('applyMigration needs every result.senderKeys entry to carry a non-empty stateKey and a state object', 'senderKeys');
        }
        const state = stateRaw;
        const stateKeyId = state['keyId'];
        const iteration = state['iteration'];
        const chainKey = copyBytes(state['chainKey']);
        const signingPublicKey = copyBytes(state['signingPublicKey']);
        const signingPrivateKeyRaw = state['signingPrivateKey'];
        const distributionMessageRaw = state['distributionMessage'];
        const skippedRaw = state['skippedMessageKeys'];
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
            !Array.isArray(skippedRaw)) {
            badResult('applyMigration needs every sender-key state to carry ids, chain/signing keys and a skippedMessageKeys array', 'senderKeys');
        }
        if (skippedRaw.length > MAX_SKIPPED_MESSAGE_KEYS) {
            badResult('applyMigration needs every sender-key state to hold at most 200 skipped message keys', 'senderKeys');
        }
        const skippedMessageKeys = [];
        const seenSkippedIterations = new Set();
        for (const skipped of [...skippedRaw]) {
            const skippedIteration = isRecord(skipped) ? skipped['iteration'] : undefined;
            const messageKey = isRecord(skipped) ? copyBytes(skipped['messageKey']) : undefined;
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
        // HB-975 addendum 10: the state is stored as one encoded
        // value, so an unbounded distribution message crossed the
        // adapter value cap (base64 expands it by a third) only
        // after earlier writes; bound it so the encoding fits.
        if ((signingPrivateKeyRaw !== undefined && (!signingPrivateKey || signingPrivateKey.length !== 32)) ||
            (distributionMessageRaw !== undefined &&
                (!distributionMessage || distributionMessage.length > (MAX_STORE_VALUE_LENGTH / 4) * 3 - 1024))) {
            badResult('applyMigration needs sender-key signingPrivateKey/distributionMessage to be byte arrays when present', 'senderKeys');
        }
        senderKeys.push({
            stateKey: stateKey,
            state: {
                keyId: stateKeyId,
                iteration: iteration,
                chainKey: chainKey,
                signingPublicKey: signingPublicKey,
                skippedMessageKeys,
                ...(signingPrivateKey ? { signingPrivateKey } : {}),
                ...(distributionMessage ? { distributionMessage } : {})
            }
        });
    }
    const lidMappings = [];
    for (const entry of lidMappingEntries) {
        const pnJid = isRecord(entry) ? entry['pnJid'] : undefined;
        const lidJid = isRecord(entry) ? entry['lidJid'] : undefined;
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
    await saveCreds.call(credsStore, creds);
    // Representation translation at this boundary: credentials hold the
    // identity public key as 32 raw bytes (the creds normalization
    // contract), while the signal store holds the 33-byte prefixed form
    // (0x05 type prefix plus the 32 key bytes) that the provider itself
    // generates and validates on load. Prefix it here so a migrated
    // identity is indistinguishable from a native one.
    const identityPublicKey = new Uint8Array(33);
    identityPublicKey[0] = 0x05;
    identityPublicKey.set(creds.identityKey.publicKey, 1);
    await saveIdentity.call(signalStore, {
        publicKey: identityPublicKey,
        privateKey: new Uint8Array(creds.identityKey.privateKey)
    });
    await saveRegistrationId.call(signalStore, creds.registrationId);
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
        await savePreKey.call(signalStore, {
            keyId: record.keyId,
            keyPair: { publicKey, privateKey: record.keyPair.privateKey }
        });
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
        await savePreKeyHighWater.call(signalStore, highWaterSeed);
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
        await saveSignedPreKey.call(signalStore, {
            keyId: signedPreKey.keyId,
            keyPair: { publicKey, privateKey: signedPreKey.keyPair.privateKey },
            signature: signedPreKey.signature
        });
    }
    const appliedSessionAddresses = new Set();
    let sessionCount = 0;
    for (const session of sessions) {
        if (appliedSessionAddresses.has(session.address)) {
            continue;
        }
        appliedSessionAddresses.add(session.address);
        await saveSession.call(signalStore, session.address, session.serialized);
        sessionCount += 1;
    }
    const appliedPeerIdentifiers = new Set();
    let peerIdentityCount = 0;
    for (const identity of peerIdentities) {
        if (appliedPeerIdentifiers.has(identity.identifier)) {
            continue;
        }
        appliedPeerIdentifiers.add(identity.identifier);
        await savePeerIdentity.call(signalStore, identity.identifier, identity.identityKey);
        peerIdentityCount += 1;
    }
    const appliedSenderKeyStates = new Set();
    let senderKeyCount = 0;
    for (const senderKey of senderKeys) {
        if (appliedSenderKeyStates.has(senderKey.stateKey)) {
            continue;
        }
        appliedSenderKeyStates.add(senderKey.stateKey);
        await saveSenderKeyState.call(signalStore, senderKey.stateKey, senderKey.state);
        senderKeyCount += 1;
    }
    let lidMappingCount = 0;
    if (identityMapRaw !== undefined && linkIdentity !== undefined) {
        const appliedLidPns = new Set();
        const appliedLidLids = new Set();
        for (const mapping of lidMappings) {
            if (appliedLidPns.has(mapping.pnJid) || appliedLidLids.has(mapping.lidJid)) {
                continue;
            }
            appliedLidPns.add(mapping.pnJid);
            appliedLidLids.add(mapping.lidJid);
            linkIdentity.call(identityMapRaw, mapping.pnJid, mapping.lidJid);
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
exports.applyMigration = applyMigration;
//# sourceMappingURL=convert.js.map