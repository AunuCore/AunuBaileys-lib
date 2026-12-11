"use strict";
// Wire application version: bundled floor, live fetch, and the
// per-client connect resolver.
//
// The wire version moves independently of this library's releases, so
// a client that only ever sends the version it was built with is
// eventually rejected as too old (the server answers 405). Following
// Aunu's order (1 Dec 2026, handshake-hunt FINDINGS addendum), the
// client catches the latest version at connect time from the same
// public sources the reference implementation reads:
//
//   - The `client_revision` WhatsApp Web itself serves in its
//     service worker (`WA_WEB_SW_URL`) is the server-acceptance
//     proxy: it is what the server currently runs.
//   - The pinned version line in the reference repo's Defaults file
//     (`WA_VERSION_SOURCE_URL`) is a second source — and a proven
//     stale one: on 1 Dec 2026 the pin was still [2,3000,1043857760]
//     while pairing already demanded [2,3000,1056665813] (proved by
//     the Tenka V2 bot coming online only after switching to it),
//     yet the pin fetch cheerfully reported that stale value as
//     "latest". NO source's isLatest label is trusted on its own:
//     the combined fetcher CROSS-VALIDATES — it reads every source
//     and the resolved candidate is the MAXIMUM of all successfully
//     read values, so a stale source can never hold the client back
//     when a fresher one (above all the live sw.js revision) was
//     successfully read. Only when sw.js is unreachable do the
//     pin/cache/bundled floor govern, monotonically.
//   - LAST resort: the bundled floor below, so the connect path NEVER
//     fails with version-unavailable.
//
// Fetch succeeds  -> the fetched version is used (isLatest true);
// fetch fails     -> the remembered version is the floor, and the
// bundled floor is the floor of last resort; a host pin
// (payloadOptions.appVersion) always wins and skips resolution
// entirely (handled by the caller).
//
// Monotonicity is inherited from the VersionStore contract
// (src/services/version-store.ts): the resolved version is the newer
// of fetched and remembered, never a downgrade. Both live sources
// are wire-fact constants recorded in
// spec/protocol-strings-audit.md.
Object.defineProperty(exports, "__esModule", { value: true });
exports.createConnectVersionResolver = exports.fetchLatestWaVersion = exports.fetchLatestBaileysVersion = exports.fetchLatestWaWebVersion = exports.WA_VERSION_SOURCE_URL = exports.WA_WEB_SW_URL = exports.BUNDLED_WA_VERSION = void 0;
const errors_js_1 = require("../kernel/errors.js");
const version_store_js_1 = require("../services/version-store.js");
/**
 * The bundled floor version: the newest wire version verified when
 * this build was cut — [2,3000,1056665813], the version the Tenka V2
 * bot proved good for pairing on 1 Dec 2026. Used when no fetch has
 * ever succeeded and nothing newer is remembered. The previous floor
 * [2,3000,1043857760] is retired: the server had already started
 * rejecting it as too old (405).
 */
// Frozen (HB-988): the floor is read live on the connect path, so a
// host writing through the export must not lower it process-wide.
exports.BUNDLED_WA_VERSION = Object.freeze([2, 3000, 1056665813]);
/** The service worker WhatsApp Web itself serves; its `client_revision` is the primary version authority. */
exports.WA_WEB_SW_URL = 'https://web.whatsapp.com/sw.js';
/** The public source of the pinned reference version (secondary source; see spec/protocol-strings-audit.md). */
exports.WA_VERSION_SOURCE_URL = 'https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts';
/** Default bound for one version fetch, matching the reference client's 10 s. */
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
/** Minimal headers the reference client sends when reading the service worker (anti-bot bypass). */
const WA_WEB_SW_HEADERS = {
    'sec-fetch-site': 'none',
    'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
};
/** HB-1012: largest version-source body read into memory; anything bigger is a compromised or wrong endpoint, not a version line. */
const MAX_VERSION_BODY_BYTES = 4 * 1024 * 1024;
/**
 * HB-1012 addendum 1: race one body-phase promise against the fetch
 * timeout. The AbortSignal only reaches fetchImpl; a body that stalls
 * after the headers (or a fetchImpl ignoring the signal) used to park
 * the version fetch forever, one stuck reader per reconnect. The
 * losing promise keeps the race's handlers, so a late settlement can
 * never surface as an orphan rejection; the timer is always cleared.
 * Resolves undefined when the bound elapses first.
 */
const raceBodyBound = async (pending, timeoutMs) => {
    let timer;
    try {
        return await Promise.race([
            pending,
            new Promise((resolve) => {
                timer = setTimeout(() => resolve(undefined), timeoutMs);
            })
        ]);
    }
    finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
};
const discardBody = async (response, timeoutMs) => {
    try {
        await raceBodyBound(Promise.resolve(response.body?.cancel?.()), timeoutMs);
    }
    catch {
        // Best-effort: the fallback answer stands either way.
    }
};
const readBodyCapped = async (response, timeoutMs) => {
    const body = response.body;
    if (body && typeof body.getReader === 'function') {
        const reader = body.getReader();
        // HB-1012 addendum 1: the whole read phase rides the same
        // bound; on timeout the reader is cancelled best-effort
        // (never awaited — a cancel that itself stalls must not
        // re-park the caller) and the body counts as unreadable.
        const readAll = async () => {
            const decoder = new TextDecoder();
            let total = 0;
            let text = '';
            try {
                for (;;) {
                    const chunk = await reader.read();
                    if (chunk.done) {
                        break;
                    }
                    const value = chunk.value;
                    if (!(value instanceof Uint8Array)) {
                        return undefined;
                    }
                    total += value.length;
                    if (total > MAX_VERSION_BODY_BYTES) {
                        try {
                            await reader.cancel?.();
                        }
                        catch {
                            // Best-effort cancel; the cap verdict stands.
                        }
                        return undefined;
                    }
                    text += decoder.decode(value, { stream: true });
                }
            }
            finally {
                try {
                    reader.releaseLock?.();
                }
                catch {
                    // Already released/cancelled.
                }
            }
            return text + decoder.decode();
        };
        const bodyText = await raceBodyBound(readAll(), timeoutMs);
        if (bodyText === undefined) {
            try {
                void Promise.resolve(reader.cancel?.()).catch(() => {
                    // Best-effort cancel of a stalled reader.
                });
            }
            catch {
                // A throwing cancel must not break the fallback.
            }
        }
        return bodyText;
    }
    const text = await raceBodyBound(response.text(), timeoutMs);
    return typeof text === 'string' && text.length <= MAX_VERSION_BODY_BYTES ? text : undefined;
};
const WA_WEB_REVISION_PATTERN = /\\?"client_revision\\?":\s*(\d+)/;
const PIN_VERSION_LINE_PATTERN = /const version = \[(\d+),\s*(\d+),\s*(\d+)\]/;
const fallbackLatest = () => ({ version: [...exports.BUNDLED_WA_VERSION], isLatest: false });
/**
 * Sanity gate for one wire version component, matching the sw.js
 * path below: a component is only usable when it is a non-negative
 * safe integer. A digit run too long for a safe integer (a poisoned
 * pin) parses to an imprecise float and must be rejected, never
 * trusted as a version.
 */
const isSaneVersionComponent = (value) => Number.isSafeInteger(value) && value >= 0;
/** True when a candidate version is an array whose every component passes the sanity gate. */
const isSaneVersion = (value) => Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 8 &&
    value.every((part) => typeof part === 'number' && isSaneVersionComponent(part));
const resolveFetchOptions = (options) => {
    const opts = options ?? {};
    const fetchImplOption = opts.fetchImpl;
    const timeoutMsOption = opts.timeoutMs;
    if (fetchImplOption !== undefined && typeof fetchImplOption !== 'function') {
        throw new errors_js_1.SessionError('bad-version-options', `fetchImpl must be a function, got ${typeof fetchImplOption}`);
    }
    if (timeoutMsOption !== undefined && (!Number.isInteger(timeoutMsOption) || timeoutMsOption < 1 || timeoutMsOption > 60_000)) {
        throw new errors_js_1.SessionError('bad-version-options', `timeoutMs must be an integer in [1, 60000], got ${String(timeoutMsOption)}`);
    }
    return {
        fetchImpl: fetchImplOption ?? ((url, init) => fetch(url, init)),
        timeoutMs: timeoutMsOption ?? DEFAULT_FETCH_TIMEOUT_MS
    };
};
/**
 * Read the latest wire version from the WhatsApp Web service worker
 * (primary authority): GET sw.js, parse `client_revision`, return
 * [2, 3000, revision]. Any failure yields the bundled floor with
 * isLatest false — the caller (the combined fetcher) then falls back
 * to the secondary source instead of failing the connect.
 */
const fetchLatestWaWebVersion = async (options = {}) => {
    const { fetchImpl, timeoutMs } = resolveFetchOptions(options);
    try {
        // HB-1004 add. 53: a fresh headers object per fetch — the
        // module-level record handed live to fetchImpl let one
        // fetch mutate/delete entries for every later fetch in the
        // process.
        const response = await raceBodyBound(fetchImpl(exports.WA_WEB_SW_URL, { signal: AbortSignal.timeout(timeoutMs), headers: { ...WA_WEB_SW_HEADERS } }), timeoutMs);
        if (!response || !response.ok) {
            if (response) {
                await discardBody(response, timeoutMs);
            }
            return fallbackLatest();
        }
        const body = await readBodyCapped(response, timeoutMs);
        if (body === undefined) {
            return fallbackLatest();
        }
        const match = WA_WEB_REVISION_PATTERN.exec(body);
        if (!match?.[1]) {
            return fallbackLatest();
        }
        const revision = Number(match[1]);
        if (!Number.isSafeInteger(revision) || revision < 0) {
            return fallbackLatest();
        }
        return { version: [2, 3000, revision], isLatest: true };
    }
    catch {
        return fallbackLatest();
    }
};
exports.fetchLatestWaWebVersion = fetchLatestWaWebVersion;
/**
 * Read the pinned version from the reference repo's Defaults file
 * (secondary source): GET the file, parse the
 * `const version = [x, y, z]` line. Any failure yields the bundled
 * floor with isLatest false.
 */
const fetchLatestBaileysVersion = async (options = {}) => {
    const { fetchImpl, timeoutMs } = resolveFetchOptions(options);
    try {
        const response = await raceBodyBound(fetchImpl(exports.WA_VERSION_SOURCE_URL, { signal: AbortSignal.timeout(timeoutMs) }), timeoutMs);
        if (!response || !response.ok) {
            if (response) {
                await discardBody(response, timeoutMs);
            }
            return fallbackLatest();
        }
        const body = await readBodyCapped(response, timeoutMs);
        if (body === undefined) {
            return fallbackLatest();
        }
        const match = PIN_VERSION_LINE_PATTERN.exec(body);
        if (!match) {
            return fallbackLatest();
        }
        const version = [Number(match[1]), Number(match[2]), Number(match[3])];
        if (!version.every(isSaneVersionComponent)) {
            return fallbackLatest();
        }
        return { version, isLatest: true };
    }
    catch {
        return fallbackLatest();
    }
};
exports.fetchLatestBaileysVersion = fetchLatestBaileysVersion;
/**
 * Read the latest wire version with cross-validation: BOTH public
 * sources are read, and the answer is the maximum of the values that
 * were successfully read — a source reporting a stale value with
 * isLatest true (the exact Hermes defect: the stale master pin
 * labeled itself latest) cannot win over a fresher live value, above
 * all the sw.js client_revision, which is the server-acceptance
 * proxy. When neither source can be read, the bundled floor is
 * returned with isLatest false. Never throws.
 */
const fetchLatestWaVersion = async (options = {}) => {
    try {
        const [fromWeb, fromPin] = await Promise.all([(0, exports.fetchLatestWaWebVersion)(options), (0, exports.fetchLatestBaileysVersion)(options)]);
        // A candidate whose components fail the sanity gate is not a
        // version at all: it is discarded here instead of reaching
        // compareVersions, which would reject it with a structured
        // error and break this fetcher's never-throws contract.
        const fresh = [fromWeb, fromPin].filter((candidate) => candidate.isLatest && isSaneVersion(candidate.version));
        if (fresh.length === 0) {
            return fallbackLatest();
        }
        return fresh.reduce((best, candidate) => ((0, version_store_js_1.compareVersions)(candidate.version, best.version) > 0 ? candidate : best));
    }
    catch {
        return fallbackLatest();
    }
};
exports.fetchLatestWaVersion = fetchLatestWaVersion;
/**
 * The resolver the client consults at connect time. Wraps a
 * VersionStore whose memory starts at the bundled floor, which is
 * what makes the connect path total: resolution always yields at
 * least the bundled version, even fully offline on first run.
 */
const createConnectVersionResolver = (options = {}) => {
    const opts = options ?? {};
    const storageOption = opts.storage;
    const fetchLatestOption = opts.fetchLatest;
    let memory = JSON.stringify({ version: [...exports.BUNDLED_WA_VERSION] });
    const storage = storageOption ?? {
        read: async () => memory,
        write: async (text) => {
            memory = text;
        }
    };
    const fetchLatest = fetchLatestOption ??
        (async () => {
            const latest = await (0, exports.fetchLatestWaVersion)();
            return latest.version;
        });
    const store = (0, version_store_js_1.createVersionStore)({ storage, fetchLatest });
    return {
        resolve: async () => {
            try {
                return await store.resolve();
            }
            catch {
                // The connect path must not die on version bookkeeping:
                // any store failure degrades to the bundled floor.
                return [...exports.BUNDLED_WA_VERSION];
            }
        }
    };
};
exports.createConnectVersionResolver = createConnectVersionResolver;
//# sourceMappingURL=wa-version.js.map