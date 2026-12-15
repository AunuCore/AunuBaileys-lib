import { type FetchLatestVersion, type VersionStorage } from '../services/version-store.js';
/**
 * The bundled floor version: the newest wire version verified when
 * this build was cut — [2,3000,1056665813], the version the Tenka V2
 * bot proved good for pairing on 1 Dec 2026. Used when no fetch has
 * ever succeeded and nothing newer is remembered. The previous floor
 * [2,3000,1043857760] is retired: the server had already started
 * rejecting it as too old (405).
 */
export declare const BUNDLED_WA_VERSION: readonly number[];
/** The service worker WhatsApp Web itself serves; its `client_revision` is the primary version authority. */
export declare const WA_WEB_SW_URL = "https://web.whatsapp.com/sw.js";
/** The public source of the pinned reference version (secondary source; see spec/protocol-strings-audit.md). */
export declare const WA_VERSION_SOURCE_URL = "https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts";
export interface LatestWaVersion {
    version: number[];
    /** True when the version was freshly read from a live source; false when it is the bundled fallback. */
    isLatest: boolean;
}
/** The slice of a fetch response the version reader consumes — injectable so tests stay offline. */
export interface WaVersionFetchReader {
    read(): Promise<{
        done: boolean;
        value?: Uint8Array;
    }>;
    cancel?: () => Promise<void> | void;
    releaseLock?: () => void;
}
export interface WaVersionFetchResponse {
    ok: boolean;
    status: number;
    text(): Promise<string>;
    /** HB-1012: the body stream, when the fetch implementation exposes one — discarded/cancelled instead of leaking the connection, and read under a byte cap. */
    body?: {
        cancel?: () => Promise<void> | void;
        getReader?: () => WaVersionFetchReader;
    } | null;
}
export interface WaVersionFetchInit {
    signal: AbortSignal;
    headers?: Record<string, string>;
}
export type WaVersionFetchImpl = (url: string, init: WaVersionFetchInit) => Promise<WaVersionFetchResponse>;
export interface FetchLatestWaVersionOptions {
    /** Fetch implementation override (tests inject a stub; production uses the global fetch). */
    fetchImpl?: WaVersionFetchImpl;
    /** Per-fetch timeout in milliseconds; sanitized into [1, 60000]. Default 10000. */
    timeoutMs?: number;
}
/**
 * Read the latest wire version from the WhatsApp Web service worker
 * (primary authority): GET sw.js, parse `client_revision`, return
 * [2, 3000, revision]. Any failure yields the bundled floor with
 * isLatest false — the caller (the combined fetcher) then falls back
 * to the secondary source instead of failing the connect.
 */
export declare const fetchLatestWaWebVersion: (options?: FetchLatestWaVersionOptions) => Promise<LatestWaVersion>;
/**
 * Read the pinned version from the reference repo's Defaults file
 * (secondary source): GET the file, parse the
 * `const version = [x, y, z]` line. Any failure yields the bundled
 * floor with isLatest false.
 */
export declare const fetchLatestBaileysVersion: (options?: FetchLatestWaVersionOptions) => Promise<LatestWaVersion>;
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
export declare const fetchLatestWaVersion: (options?: FetchLatestWaVersionOptions) => Promise<LatestWaVersion>;
export interface ConnectVersionResolver {
    /** Resolve the version to send on the next connect: newer of fetched and remembered; never below the bundled floor; never throws for fetch failures. */
    resolve(): Promise<number[]>;
    /** HB-872 addendum 1: the newest version this resolver has standing (remembered or resolved) — the floor a timed-out resolution degrades to, never below it. */
    lastKnown(): number[];
}
export interface ConnectVersionResolverOptions {
    /** Fetch port override, in the VersionStore port shape (tests inject stubs here). */
    fetchLatest?: FetchLatestVersion;
    /** Memory port override; default is per-instance in-memory storage seeded with the bundled floor. */
    storage?: VersionStorage;
}
/**
 * The resolver the client consults at connect time. Wraps a
 * VersionStore whose memory starts at the bundled floor, which is
 * what makes the connect path total: resolution always yields at
 * least the bundled version, even fully offline on first run.
 */
export declare const createConnectVersionResolver: (options?: ConnectVersionResolverOptions) => ConnectVersionResolver;
//# sourceMappingURL=wa-version.d.ts.map