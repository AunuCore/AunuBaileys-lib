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

import { SessionError } from '../kernel/errors.js'
import { compareVersions, createVersionStore, type FetchLatestVersion, type VersionStorage } from '../services/version-store.js'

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
export const BUNDLED_WA_VERSION: readonly number[] = Object.freeze([2, 3000, 1056665813])

/** The service worker WhatsApp Web itself serves; its `client_revision` is the primary version authority. */
export const WA_WEB_SW_URL = 'https://web.whatsapp.com/sw.js'

/** The public source of the pinned reference version (secondary source; see spec/protocol-strings-audit.md). */
export const WA_VERSION_SOURCE_URL = 'https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts'

/** Default bound for one version fetch, matching the reference client's 10 s. */
const DEFAULT_FETCH_TIMEOUT_MS = 10_000

/** Minimal headers the reference client sends when reading the service worker (anti-bot bypass). */
const WA_WEB_SW_HEADERS: Record<string, string> = {
	'sec-fetch-site': 'none',
	'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
}

export interface LatestWaVersion {
	version: number[]
	/** True when the version was freshly read from a live source; false when it is the bundled fallback. */
	isLatest: boolean
}

/** The slice of a fetch response the version reader consumes — injectable so tests stay offline. */
export interface WaVersionFetchReader {
	read(): Promise<{ done: boolean; value?: Uint8Array }>
	cancel?: () => Promise<void> | void
	releaseLock?: () => void
}

export interface WaVersionFetchResponse {
	ok: boolean
	status: number
	text(): Promise<string>
	/** HB-1012: the body stream, when the fetch implementation exposes one — discarded/cancelled instead of leaking the connection, and read under a byte cap. */
	body?: {
		cancel?: () => Promise<void> | void
		getReader?: () => WaVersionFetchReader
	} | null
}

/** HB-1012: largest version-source body read into memory; anything bigger is a compromised or wrong endpoint, not a version line. */
const MAX_VERSION_BODY_BYTES = 4 * 1024 * 1024

/**
 * HB-1012 addendum 1: race one body-phase promise against the fetch
 * timeout. The AbortSignal only reaches fetchImpl; a body that stalls
 * after the headers (or a fetchImpl ignoring the signal) used to park
 * the version fetch forever, one stuck reader per reconnect. The
 * losing promise keeps the race's handlers, so a late settlement can
 * never surface as an orphan rejection; the timer is always cleared.
 * Resolves undefined when the bound elapses first.
 */
const raceBodyBound = async <T>(pending: Promise<T>, timeoutMs: number): Promise<T | undefined> => {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			pending,
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), timeoutMs)
			})
		])
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer)
		}
	}
}

const discardBody = async (response: WaVersionFetchResponse, timeoutMs: number): Promise<void> => {
	try {
		await raceBodyBound(Promise.resolve(response.body?.cancel?.()), timeoutMs)
	} catch {
		// Best-effort: the fallback answer stands either way.
	}
}

const readBodyCapped = async (response: WaVersionFetchResponse, timeoutMs: number): Promise<string | undefined> => {
	const body = response.body
	if (body && typeof body.getReader === 'function') {
		const reader = body.getReader()
		// HB-1012 addendum 1: the whole read phase rides the same
		// bound; on timeout the reader is cancelled best-effort
		// (never awaited — a cancel that itself stalls must not
		// re-park the caller) and the body counts as unreadable.
		const readAll = async (): Promise<string | undefined> => {
			const decoder = new TextDecoder()
			let total = 0
			let text = ''
			try {
				for (;;) {
					const chunk = await reader.read()
					if (chunk.done) {
						break
					}

					const value = chunk.value
					if (!(value instanceof Uint8Array)) {
						return undefined
					}

					total += value.length
					if (total > MAX_VERSION_BODY_BYTES) {
						try {
							await reader.cancel?.()
						} catch {
							// Best-effort cancel; the cap verdict stands.
						}

						return undefined
					}

					text += decoder.decode(value, { stream: true })
				}
			} finally {
				try {
					reader.releaseLock?.()
				} catch {
					// Already released/cancelled.
				}
			}

			return text + decoder.decode()
		}

		const bodyText = await raceBodyBound(readAll(), timeoutMs)
		if (bodyText === undefined) {
			try {
				void Promise.resolve(reader.cancel?.()).catch(() => {
					// Best-effort cancel of a stalled reader.
				})
			} catch {
				// A throwing cancel must not break the fallback.
			}
		}

		return bodyText
	}

	const text = await raceBodyBound(response.text(), timeoutMs)
	return typeof text === 'string' && text.length <= MAX_VERSION_BODY_BYTES ? text : undefined
}

export interface WaVersionFetchInit {
	signal: AbortSignal
	headers?: Record<string, string>
}

export type WaVersionFetchImpl = (url: string, init: WaVersionFetchInit) => Promise<WaVersionFetchResponse>

export interface FetchLatestWaVersionOptions {
	/** Fetch implementation override (tests inject a stub; production uses the global fetch). */
	fetchImpl?: WaVersionFetchImpl
	/** Per-fetch timeout in milliseconds; sanitized into [1, 60000]. Default 10000. */
	timeoutMs?: number
}

const WA_WEB_REVISION_PATTERN = /\\?"client_revision\\?":\s*(\d+)/
const PIN_VERSION_LINE_PATTERN = /const version = \[(\d+),\s*(\d+),\s*(\d+)\]/

const fallbackLatest = (): LatestWaVersion => ({ version: [...BUNDLED_WA_VERSION], isLatest: false })

/**
 * Sanity gate for one wire version component, matching the sw.js
 * path below: a component is only usable when it is a non-negative
 * safe integer. A digit run too long for a safe integer (a poisoned
 * pin) parses to an imprecise float and must be rejected, never
 * trusted as a version.
 */
const isSaneVersionComponent = (value: number): boolean => Number.isSafeInteger(value) && value >= 0

/** True when a candidate version is an array whose every component passes the sanity gate. */
const isSaneVersion = (value: unknown): value is number[] =>
	Array.isArray(value) &&
	value.length >= 1 &&
	value.length <= 8 &&
	value.every((part) => typeof part === 'number' && isSaneVersionComponent(part))

const resolveFetchOptions = (options: FetchLatestWaVersionOptions): { fetchImpl: WaVersionFetchImpl; timeoutMs: number } => {
	const opts: FetchLatestWaVersionOptions = options ?? {}
	const fetchImplOption = opts.fetchImpl
	const timeoutMsOption = opts.timeoutMs
	if (fetchImplOption !== undefined && typeof fetchImplOption !== 'function') {
		throw new SessionError('bad-version-options', `fetchImpl must be a function, got ${typeof fetchImplOption}`)
	}

	if (timeoutMsOption !== undefined && (!Number.isInteger(timeoutMsOption) || timeoutMsOption < 1 || timeoutMsOption > 60_000)) {
		throw new SessionError('bad-version-options', `timeoutMs must be an integer in [1, 60000], got ${String(timeoutMsOption)}`)
	}

	return {
		fetchImpl: fetchImplOption ?? ((url, init) => fetch(url, init) as Promise<WaVersionFetchResponse>),
		timeoutMs: timeoutMsOption ?? DEFAULT_FETCH_TIMEOUT_MS
	}
}

/**
 * Read the latest wire version from the WhatsApp Web service worker
 * (primary authority): GET sw.js, parse `client_revision`, return
 * [2, 3000, revision]. Any failure yields the bundled floor with
 * isLatest false — the caller (the combined fetcher) then falls back
 * to the secondary source instead of failing the connect.
 */
export const fetchLatestWaWebVersion = async (options: FetchLatestWaVersionOptions = {}): Promise<LatestWaVersion> => {
	const { fetchImpl, timeoutMs } = resolveFetchOptions(options)
	try {
		// HB-1004 add. 53: a fresh headers object per fetch — the
		// module-level record handed live to fetchImpl let one
		// fetch mutate/delete entries for every later fetch in the
		// process.
		const response = await raceBodyBound(fetchImpl(WA_WEB_SW_URL, { signal: AbortSignal.timeout(timeoutMs), headers: { ...WA_WEB_SW_HEADERS } }), timeoutMs)
		if (!response || !response.ok) {
			if (response) {
				await discardBody(response, timeoutMs)
			}

			return fallbackLatest()
		}

		const body = await readBodyCapped(response, timeoutMs)
		if (body === undefined) {
			return fallbackLatest()
		}
		const match = WA_WEB_REVISION_PATTERN.exec(body)
		if (!match?.[1]) {
			return fallbackLatest()
		}

		const revision = Number(match[1])
		if (!Number.isSafeInteger(revision) || revision < 0) {
			return fallbackLatest()
		}

		return { version: [2, 3000, revision], isLatest: true }
	} catch {
		return fallbackLatest()
	}
}

/**
 * Read the pinned version from the reference repo's Defaults file
 * (secondary source): GET the file, parse the
 * `const version = [x, y, z]` line. Any failure yields the bundled
 * floor with isLatest false.
 */
export const fetchLatestBaileysVersion = async (options: FetchLatestWaVersionOptions = {}): Promise<LatestWaVersion> => {
	const { fetchImpl, timeoutMs } = resolveFetchOptions(options)
	try {
		const response = await raceBodyBound(fetchImpl(WA_VERSION_SOURCE_URL, { signal: AbortSignal.timeout(timeoutMs) }), timeoutMs)
		if (!response || !response.ok) {
			if (response) {
				await discardBody(response, timeoutMs)
			}

			return fallbackLatest()
		}

		const body = await readBodyCapped(response, timeoutMs)
		if (body === undefined) {
			return fallbackLatest()
		}
		const match = PIN_VERSION_LINE_PATTERN.exec(body)
		if (!match) {
			return fallbackLatest()
		}

		const version = [Number(match[1]), Number(match[2]), Number(match[3])]
		if (!version.every(isSaneVersionComponent)) {
			return fallbackLatest()
		}

		return { version, isLatest: true }
	} catch {
		return fallbackLatest()
	}
}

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
export const fetchLatestWaVersion = async (options: FetchLatestWaVersionOptions = {}): Promise<LatestWaVersion> => {
	try {
		const [fromWeb, fromPin] = await Promise.all([fetchLatestWaWebVersion(options), fetchLatestBaileysVersion(options)])
		// A candidate whose components fail the sanity gate is not a
		// version at all: it is discarded here instead of reaching
		// compareVersions, which would reject it with a structured
		// error and break this fetcher's never-throws contract.
		const fresh = [fromWeb, fromPin].filter((candidate) => candidate.isLatest && isSaneVersion(candidate.version))
		if (fresh.length === 0) {
			return fallbackLatest()
		}

		return fresh.reduce((best, candidate) => (compareVersions(candidate.version, best.version) > 0 ? candidate : best))
	} catch {
		return fallbackLatest()
	}
}

export interface ConnectVersionResolver {
	/** Resolve the version to send on the next connect: newer of fetched and remembered; never below the bundled floor; never throws for fetch failures. */
	resolve(): Promise<number[]>
}

export interface ConnectVersionResolverOptions {
	/** Fetch port override, in the VersionStore port shape (tests inject stubs here). */
	fetchLatest?: FetchLatestVersion
	/** Memory port override; default is per-instance in-memory storage seeded with the bundled floor. */
	storage?: VersionStorage
}

/**
 * The resolver the client consults at connect time. Wraps a
 * VersionStore whose memory starts at the bundled floor, which is
 * what makes the connect path total: resolution always yields at
 * least the bundled version, even fully offline on first run.
 */
export const createConnectVersionResolver = (options: ConnectVersionResolverOptions = {}): ConnectVersionResolver => {
	const opts: ConnectVersionResolverOptions = options ?? {}
	const storageOption = opts.storage
	const fetchLatestOption = opts.fetchLatest
	let memory: string | undefined = JSON.stringify({ version: [...BUNDLED_WA_VERSION] })
	const storage: VersionStorage = storageOption ?? {
		read: async () => memory,
		write: async (text: string) => {
			memory = text
		}
	}
	const fetchLatest: FetchLatestVersion =
		fetchLatestOption ??
		(async () => {
			const latest = await fetchLatestWaVersion()
			return latest.version
		})
	const store = createVersionStore({ storage, fetchLatest })
	return {
		resolve: async () => {
			try {
				return await store.resolve()
			} catch {
				// The connect path must not die on version bookkeeping:
				// any store failure degrades to the bundled floor.
				return [...BUNDLED_WA_VERSION]
			}
		}
	}
}
