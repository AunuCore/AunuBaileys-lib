// WhatsApp Web version memory (D-1487-J) — LOCAL surface.
//
// Recorded facts this module implements (spec fragment
// spec/catalog-fragments/p2-runtime.md, entry J, written before this
// code; sourced from the recorded surface description):
// - createVersionStore({ file, fetchLatest }) remembers the newest
//   known web version on disk;
// - a restart, or a failed version fetch, never falls back to an
//   older revision than the newest one remembered.
//
// NOT recorded, and therefore NOT invented here: the endpoint or
// response shape of the latest-version fetch. Fetching runs through
// a caller-injected `fetchLatest` port returning a version array.
// Storage likewise has a port; the file-backed default writes the
// recorded JSON shape atomically (temp file + rename).
//
// Versions are arrays of 1..8 non-negative safe integers, sanitised
// at every boundary (file contents, port answers, arguments).
// Comparison is lexicographic per component; missing components
// count as 0. A corrupt stored file reads as "nothing stored",
// never as a crash; a malformed port answer is a structured error.

import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { constants } from 'node:fs'
import { open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

import { KernelError, safeErrorMessage } from '../kernel/errors.js'
import { storedJsonHasDuplicateKeys } from '../kernel/stored-json.js'
import { adoptThenable } from '../kernel/thenable.js'

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`runtime/${code}`, message, context)
}

// HB-1004 addendum 272: shape probes and error classification
// on host-supplied values must survive a revoked Proxy —
// `Array.isArray` and `instanceof` run the proxy's
// getPrototypeOf trap, which throws a raw TypeError once
// revoked, replacing the structured verdict the probe exists
// to produce.
const probeIsArray = (value: unknown): boolean | undefined => {
	try {
		return Array.isArray(value)
	} catch {
		return undefined
	}
}

const isKernelError = (error: unknown): error is KernelError => {
	try {
		return error instanceof KernelError
	} catch {
		return false
	}
}

// HB-1004 addenda 134/141: read one host-supplied option, converting
// a throwing getter into the structured invalid-options refusal.
const hostRead = <T>(read: () => T): T => {
	try {
		return read()
	} catch (error) {
		if (isKernelError(error)) {
			throw error
		}

		return fail('version-invalid-options', 'version store options could not be read (an accessor threw)')
	}
}

const MAX_VERSION_COMPONENTS = 8

/** Storage port (this tree's own contract): read/write the whole stored text. */
export interface VersionStorage {
	read(): Promise<string | undefined>
	write(text: string): Promise<void>
}

/** Fetch port: answer the newest version the host can learn about. */
export type FetchLatestVersion = () => Promise<number[]>

export interface VersionStoreOptions {
	/** Path of the on-disk memory file (recorded surface). Ignored when `storage` is injected. */
	file?: string
	/** Fetch port for the latest version; without it, resolve() can only return the remembered version. */
	fetchLatest?: FetchLatestVersion
	/** Storage port override (tests, non-file hosts). */
	storage?: VersionStorage
	/** Bound on one port call (storage read/write, fetchLatest) in ms (sanitised). A port that never settles times out at the bound — a read counts as nothing stored, a write as a best-effort failure, a fetch as a failed fetch — so no commit-chain link can park every later resolve forever (HB-1000 addendum 3). Default 10000. */
	portTimeoutMs?: number
}

/** Default bound on one VersionStore port call (HB-1000 addendum 3): mirrors the version fetch's own 10 s budget. */
export const VERSION_PORT_TIMEOUT_MS = 10_000

const MAX_PORT_TIMER_MS = 2_147_483_647

const sanitizePortTimeoutMs = (value: unknown): number => {
	if (value === undefined) {
		return VERSION_PORT_TIMEOUT_MS
	}

	// HB-974 addendum 33: the port deadline is a written
	// domain, not a rounding — a fractional timeout (1.5, 0.4)
	// used to be rounded and clamped silently, so the
	// deadline in force was never the one the host configured.
	// The other timeout domains in this tree refuse fractions
	// the same way.
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_PORT_TIMER_MS) {
		fail('version-invalid-options', `portTimeoutMs must be an integer in 1..${MAX_PORT_TIMER_MS} when present`)
	}

	return value as number
}

export interface VersionStore {
	/** The newest version known: the newer of the remembered and the freshly fetched, persisted when the fetch wins. */
	resolve(): Promise<number[]>
	/** The remembered version only, without fetching. */
	remembered(): Promise<number[] | undefined>
}

const sanitizeVersion = (value: unknown, what: string): number[] => {
	// HB-1004 addendum 153: the shape reads are guarded —
	// a throwing length getter or a Proxy iterator
	// throwing mid-walk escaped raw instead of the
	// version-invalid verdict.
	let shapeLength = -1
	try {
		shapeLength = Array.isArray(value) ? value.length : -1
	} catch {
		fail('version-invalid', `${what} must be an array of 1..${MAX_VERSION_COMPONENTS} version components`, { what })
	}

	// HB-1004 addendum 272: the second Array.isArray sat
	// outside the guarded read above — a revoked version
	// array threw raw here instead of taking version-invalid.
	// The guarded shapeLength already carries the verdict.
	if (shapeLength < 0 || shapeLength === 0 || shapeLength > MAX_VERSION_COMPONENTS) {
		fail('version-invalid', `${what} must be an array of 1..${MAX_VERSION_COMPONENTS} version components`, { what })
	}

	const out: number[] = []
	try {
		for (const part of value as unknown[]) {
			// HB-1004 addendum 95: cap during iteration — a Proxy
			// answering a small length with a long iterator passed
			// the length check and materialised whole.
			if (out.length >= MAX_VERSION_COMPONENTS) {
				fail('version-invalid', `${what} must be an array of 1..${MAX_VERSION_COMPONENTS} version components`, { what })
			}

			// HB-1012 addendum 3: components are capped at uint32,
			// the handshake payload's own bound — a larger component
			// persisted here won the monotonic memory forever while
			// every payload built from it was refused.
			if (typeof part !== 'number' || !Number.isSafeInteger(part) || part < 0 || part > 0xffffffff) {
				fail('version-invalid', `${what} components must be integers in [0, 4294967295]`, { what })
			}

			out.push(part as number)
		}
	} catch (error) {
		if (isKernelError(error)) {
			throw error
		}

		fail('version-invalid', `${what} could not be read (an accessor threw)`, { what })
	}

	return out
}

const trySanitizeVersion = (value: unknown): number[] | undefined => {
	try {
		return sanitizeVersion(value, 'version')
	} catch {
		return undefined
	}
}

/** Lexicographic per-component comparison; missing components count as 0. Returns a negative, zero, or positive number. */
export const compareVersions = (a: number[], b: number[]): number => {
	const left = sanitizeVersion(a, 'left version')
	const right = sanitizeVersion(b, 'right version')
	const length = Math.max(left.length, right.length)
	for (let index = 0; index < length; index += 1) {
		const diff = (left[index] ?? 0) - (right[index] ?? 0)
		if (diff !== 0) {
			return diff
		}
	}

	return 0
}

/** The newer of two versions (the first wins ties). */
export const newerVersion = (a: number[], b: number[]): number[] => {
	// HB-1004 add. 32: return the SANITIZED snapshot, never a spread
	// of the caller's array — a getter element that changed between
	// compareVersions' validation read and the spread used to smuggle
	// an unsanitized component (e.g. -9) into the winner.
	const left = sanitizeVersion(a, 'left version')
	const right = sanitizeVersion(b, 'right version')
	return compareVersions(left, right) >= 0 ? left : right
}

/** HB-982 addendum 51: largest stored version text read or parsed — a genuine record is a tiny JSON object; the file-backed read is size-checked before the whole file is pulled into memory, not only after. */
const MAX_STORED_VERSION_TEXT_LENGTH = 4096

const fileStorage = (file: string): VersionStorage => ({
	read: async () => {
		let handle
		try {
			// HB-982 addendum 51: only a regular file within the
			// stored-text cap is read — an oversize (or non-file)
			// memory file reads as "nothing stored" without
			// being pulled whole into memory first.
			// HB-982 addendum 119: the cap binds the READ, not
			// only the stat before it — a file swapped or grown
			// between stat and readFile was pulled whole
			// regardless of size. Open once, stat the handle,
			// and pull at most cap+1 bytes: an over-cap answer
			// reads as "nothing stored" having cost cap+1
			// bytes of memory, never the whole file.
			// HB-982 addendum 51: O_NONBLOCK so opening a FIFO (or
			// other non-regular node) answers immediately and the
			// handle stat below refuses it, instead of the open
			// itself hanging until a writer appears.
			handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK)
			const info = await handle.stat()
			if (!info.isFile() || info.size > MAX_STORED_VERSION_TEXT_LENGTH) {
				return undefined
			}

			const buffer = Buffer.alloc(MAX_STORED_VERSION_TEXT_LENGTH + 1)
			let offset = 0
			while (offset <= MAX_STORED_VERSION_TEXT_LENGTH) {
				const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
				if (bytesRead === 0) {
					break
				}

				offset += bytesRead
			}

			if (offset > MAX_STORED_VERSION_TEXT_LENGTH) {
				return undefined
			}

			return buffer.toString('utf8', 0, offset)
		} catch {
			return undefined
		} finally {
			await handle?.close().catch(() => undefined)
		}
	},
	write: async (text: string) => {
		// Atomic publish: write a sibling temp file, then rename over
		// the target, so a crash mid-write never leaves a torn memory.
		// HB-1036: the temp name is unpredictable and opened with
		// 'wx' (O_EXCL) at 0o600 — the old pid-derived name let a
		// pre-planted symlink at that path redirect the write into
		// a victim file and then be renamed into place as the
		// version file itself. An existing path is never written
		// through; a collision retries under a fresh name.
		for (let attempt = 0; attempt < 8; attempt += 1) {
			const temp = `${file}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`
			let handle
			try {
				handle = await open(temp, 'wx', 0o600)
			} catch (error) {
				if ((error as { code?: unknown }).code === 'EEXIST') {
					continue
				}

				throw error
			}

			try {
				await handle.writeFile(text, 'utf8')
				// HB-365 addendum (version-store facet):
				// tmp+rename is atomic against a process crash
				// but not against an OS crash or power loss —
				// without fsync the rename can land while the
				// payload never reached the disk, rolling the
				// remembered version back. Sync the temp
				// file's fd before the rename (a sync failure
				// fails the write), then sync the containing
				// directory best-effort after it so the rename
				// itself is durable, mirroring the single-file
				// auth store.
				await handle.sync()
				await handle.close()
				handle = undefined
				await rename(temp, file)
				try {
					const dirHandle = await open(dirname(file), 'r')
					try {
						await dirHandle.sync()
					} finally {
						await dirHandle.close()
					}
				} catch {
					// Directory handles / directory fsync are
					// not supported on every platform; the file
					// fsync above already ran.
				}

				return
			} catch (error) {
				if (handle !== undefined) {
					await handle.close().catch(() => {})
				}

				await unlink(temp).catch(() => {})
				throw error
			}
		}

		fail('version-write-failed', 'could not allocate a unique temp file for the version memory')
	}
})

// HB-1000 addendum 1: the commit chain is shared by every instance
// over the same storage (the same injected port object, or the same
// file path). Two instances each held a private chain, so an older
// fetch answer whose write landed last regressed the remembered
// version below a newer one a sibling had already persisted,
// breaking the monotonic contract. Injected ports key weakly; file
// paths key a small map whose entry is dropped once no resolve is
// in flight on its chain (addendum 2). Per-module-copy
// coordination only — separate processes over one file still need
// a single writer.
interface SharedCommitChain {
	chain: Promise<void>
	// HB-1000 addendum 4: the highest version a commit has
	// durably persisted (in bound, or by a late landing the
	// repair below has accounted for). remembered() never
	// answers below it, and a late write that lands under it
	// is repaired back up to it.
	highestCommitted: number[] | undefined
	// HB-1000 addendum 6: highestCommitted is not yet confirmed
	// on disk — a repair write that would restore it failed or
	// timed out. While pending, the file chain entry is never
	// released (releasing dropped the floor, and the next
	// instance over the regressed file remembered the older
	// version), and remembered() retries the repair
	// opportunistically. Cleared when a write of the highest
	// version lands in bound or storage is seen at/above it.
	floorPending: boolean
	// HB-1000 addendum 6: one opportunistic floor-repair
	// attempt at a time (remembered() can run concurrently).
	floorRepairInFlight: boolean
	// HB-1000 addendum 5: the canonical file key this chain is
	// filed under (file-backed chains only), so the entry can
	// be dropped once nothing is in flight on it.
	fileKey: string | undefined
	// HB-795 add. 17/24: in-flight resolve() flights keyed
	// by fetch port — concurrent resolves (one instance or
	// siblings over one storage) share one fetch and one
	// persist instead of fetching and writing per caller.
	flights: Map<unknown, Promise<number[]>>
	// HB-1000 addendum 2: resolve() executions currently in
	// flight on this chain. The file map entry may only be
	// dropped once this reaches zero — dropping it while a
	// sibling resolve was still fetching orphaned that
	// sibling on the old chain, and the next instance built
	// a fresh chain, so two commits raced unserialized and
	// the older fetch answer landing last regressed the
	// remembered version.
	inFlight: number
}

const sharedChainByStorage = new WeakMap<object, SharedCommitChain>()
const sharedChainByFile = new Map<string, SharedCommitChain>()

const sharedChainForStorage = (storage: object): SharedCommitChain => {
	let shared = sharedChainByStorage.get(storage)
	if (shared === undefined) {
		shared = { chain: Promise.resolve(), flights: new Map(), inFlight: 0, highestCommitted: undefined, floorPending: false, floorRepairInFlight: false, fileKey: undefined }
		sharedChainByStorage.set(storage, shared)
	}

	return shared
}

/**
 * HB-1000 addendum 5: the chain key for a file is its canonical
 * path, never the caller's spelling. `/x/v.json`, `/x/./v.json`,
 * a relative spelling and a symlink to the same file are one
 * memory; keying by the raw string split the commit chain and
 * the single-flight per spelling, and concurrent commits raced
 * unserialized until the older version landed last. The file
 * itself may not exist yet, so realpath falls back to the
 * resolved parent directory plus the basename.
 */
const canonicalFileKey = (file: string): string => {
	const absolute = resolve(file)
	try {
		return realpathSync(absolute)
	} catch {
		try {
			return join(realpathSync(dirname(absolute)), basename(absolute))
		} catch {
			return absolute
		}
	}
}

const sharedChainForFile = (file: string): SharedCommitChain => {
	const fileKey = canonicalFileKey(file)
	let shared = sharedChainByFile.get(fileKey)
	if (shared === undefined) {
		shared = { chain: Promise.resolve(), flights: new Map(), inFlight: 0, highestCommitted: undefined, floorPending: false, floorRepairInFlight: false, fileKey }
		sharedChainByFile.set(fileKey, shared)
	}

	return shared
}

/**
 * Drop a file chain's map entry once nothing is in flight on it
 * (HB-1000 addendum 2). HB-1000 addendum 6: never while a floor
 * repair is pending — the entry carries highestCommitted, and
 * dropping it after a failed repair write lost the monotonic
 * floor: the next instance over the regressed file remembered
 * the older version the late write had landed.
 */
const releaseFileChain = (shared: SharedCommitChain): void => {
	if (shared.fileKey !== undefined && shared.inFlight === 0 && !shared.floorPending && sharedChainByFile.get(shared.fileKey) === shared) {
		sharedChainByFile.delete(shared.fileKey)
	}
}

const resolveStorage = (options: VersionStoreOptions): { storage: VersionStorage; shared: SharedCommitChain; file?: string } => {
	const storageOption = hostRead(() => options.storage)
	if (storageOption !== undefined) {
		// HB-802: an injected storage port is shape-validated at
		// construction, exactly like fetchLatest below — a null or
		// method-less port used to pass construction and throw a
		// raw TypeError on the first remembered()/resolve() call.
		const storage = storageOption
		// HB-1004 addendum 46: read read/write exactly once,
		// validate the locals, and bind those locals. Validating
		// one read and snapshotting a second let a getter answer a
		// function for the HB-802 shape check and a non-function
		// for the snapshot, so remembered() swallowed the raw
		// TypeError as "nothing stored" and resolve() silently
		// lost the remembered floor.
		const read: unknown = hostRead(() => (storage && typeof storage === 'object' && probeIsArray(storage) === false ? storage.read : undefined))
		const write: unknown = hostRead(() => (storage && typeof storage === 'object' && probeIsArray(storage) === false ? storage.write : undefined))
		if (typeof read !== 'function' || typeof write !== 'function') {
			fail('version-invalid-options', 'storage must be a port with read/write functions when present')
		}

		const readFn = read as VersionStorage['read']
		const writeFn = write as VersionStorage['write']
		return {
			storage: { read: () => readFn.call(storage), write: (text: string) => writeFn.call(storage, text) },
			shared: sharedChainForStorage(storage as object)
		}
	}

	const file = hostRead(() => options.file)
	if (typeof file === 'string' && file.length > 0) {
		// HB-1000 addendum 5: storage and chain both take the
		// canonical spelling, so every alias of one file reads,
		// writes and serializes as the same memory.
		const canonical = canonicalFileKey(file)
		return { storage: fileStorage(canonical), shared: sharedChainForFile(canonical), file: canonical }
	}

	return fail('version-invalid-options', 'createVersionStore requires a file path or a storage port')
}

class VersionStoreImpl implements VersionStore {
	private readonly storage: VersionStorage
	private readonly fetchLatest: FetchLatestVersion | undefined
	private readonly portTimeoutMs: number
	/** Serializes the compare-and-persist commit of resolve() (HB-1000), shared across instances over one storage (addendum 1); never rejects. Refreshed from the file map at resolve time (addendum 2), so it is not readonly. */
	private shared: SharedCommitChain
	private readonly file: string | undefined

	constructor(options: VersionStoreOptions) {
		if (!options || typeof options !== 'object' || probeIsArray(options) !== false) {
			fail('version-invalid-options', 'createVersionStore requires an options object')
		}

		const resolved = resolveStorage(options)
		this.storage = resolved.storage
		this.shared = resolved.shared
		this.file = resolved.file

		const fetchLatest = hostRead(() => options.fetchLatest)
		if (fetchLatest !== undefined && typeof fetchLatest !== 'function') {
			fail('version-invalid-options', 'fetchLatest must be a function when present')
		}

		this.fetchLatest = fetchLatest
		this.portTimeoutMs = sanitizePortTimeoutMs(hostRead(() => options.portTimeoutMs))
	}

	/**
	 * HB-1000 addendum 3: settle one port call against the port
	 * bound. A port promise that never settles used to park its
	 * commit-chain link forever — the chain tail never settled,
	 * every later resolve queued behind it, and the single-flight
	 * entry was never cleaned up, even after the port recovered.
	 * Resolves { ok: false } when the bound elapses first; a
	 * settlement inside the bound passes its value through and a
	 * rejection inside the bound propagates to the caller's
	 * existing verdict (read → nothing stored, write →
	 * best-effort, fetch → failed fetch). The timer is owned by
	 * the race and always cleared; the losing port promise keeps
	 * the race's handlers, so a late settlement can never surface
	 * as an orphan rejection.
	 */
	private async settlePort<T>(pending: Promise<T> | T): Promise<{ ok: true; value: T } | { ok: false }> {
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			return await Promise.race([
				adoptThenable(pending).then((value) => ({ ok: true as const, value })),
				new Promise<{ ok: false }>((resolve) => {
					timer = setTimeout(() => resolve({ ok: false }), this.portTimeoutMs)
				})
			])
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer)
			}
		}
	}

	/** HB-1000 addendum 4: record a durably persisted version on the shared chain. */
	private noteCommitted(shared: SharedCommitChain, version: number[]): void {
		if (shared.highestCommitted === undefined || compareVersions(version, shared.highestCommitted) > 0) {
			shared.highestCommitted = [...version]
		}
	}

	/**
	 * HB-1000 addendum 4: an abandoned write has finally
	 * settled. If it landed, it may have overwritten a newer
	 * commit; enqueue a repair on the shared chain that re-reads
	 * storage and rewrites the highest committed version when
	 * storage sits below it. The repair counts as in-flight so
	 * the file chain entry survives until it settles, and a
	 * repair write that itself times out registers its own
	 * late-write repair. The abandoned promise keeps handlers
	 * throughout, so a late rejection is never an orphan.
	 */
	private repairAfterLateWrite(shared: SharedCommitChain, pendingWrite: Promise<void>, written: number[]): void {
		shared.inFlight += 1
		const repair = async (landed: boolean): Promise<void> => {
			try {
				if (landed) {
					this.noteCommitted(shared, written)
				}

				const highest = shared.highestCommitted
				if (highest === undefined) {
					return
				}

				const stored = await this.readStored()
				if (stored !== undefined && compareVersions(stored, highest) >= 0) {
					shared.floorPending = false
					return
				}

				// HB-1000 addendum 6: storage sits below the
				// floor and the repair has not landed yet —
				// the floor is pending from here until a write
				// of `highest` settles in bound. A repair write
				// that rejects (the catch below) or times out
				// leaves it pending, so the chain entry (and
				// the floor it carries) survives the release in
				// the finally, and remembered() retries.
				shared.floorPending = true
				try {
					const pendingRepair = this.storage.write(JSON.stringify({ version: highest }))
					const settled = await this.settlePort(pendingRepair)
					if (settled.ok) {
						shared.floorPending = false
					} else {
						this.repairAfterLateWrite(shared, pendingRepair, highest)
					}
				} catch {
					// Best-effort, like every write here: the
					// remembered() floor still answers the
					// highest committed version.
				}
			} finally {
				shared.inFlight -= 1
				releaseFileChain(shared)
			}
		}

		void adoptThenable(pendingWrite).then(
			() => {
				shared.chain = shared.chain.then(() => repair(true))
			},
			() => {
				shared.chain = shared.chain.then(() => repair(false))
			}
		)
	}

	async remembered(): Promise<number[] | undefined> {
		const stored = await this.readStored()
		// HB-1000 addendum 4: never answer below the highest
		// version a commit durably persisted on this chain. A
		// timed-out write can land late UNDER that version; the
		// repair rewrites storage, and until it lands this floor
		// keeps the answer monotonic.
		const shared = this.peekShared()
		const highest = shared.highestCommitted
		if (highest !== undefined && (stored === undefined || compareVersions(highest, stored) > 0)) {
			// HB-1000 addendum 6: a pending floor (the repair
			// write failed or timed out) is retried here,
			// opportunistically — storage may have recovered
			// since the failure. One attempt at a time; the
			// answer is the floor either way. A timed-out
			// attempt registers its own late-write repair; a
			// rejected one simply stays pending for the next
			// remembered().
			if (shared.floorPending && !shared.floorRepairInFlight) {
				shared.floorRepairInFlight = true
				shared.inFlight += 1
				try {
					const pendingRepair = this.storage.write(JSON.stringify({ version: highest }))
					const settled = await this.settlePort(pendingRepair)
					if (settled.ok) {
						shared.floorPending = false
					} else {
						this.repairAfterLateWrite(shared, pendingRepair, highest)
					}
				} catch {
					// Stays pending; the floor still answers.
				} finally {
					shared.floorRepairInFlight = false
					shared.inFlight -= 1
					releaseFileChain(shared)
				}
			}

			return [...highest]
		}

		return stored
	}

	/** The chain this instance currently shares, without creating a file entry for a bare read. */
	private peekShared(): SharedCommitChain {
		if (this.file === undefined) {
			return this.shared
		}

		return sharedChainByFile.get(this.file) ?? this.shared
	}

	private async readStored(): Promise<number[] | undefined> {
		// HB-872: a storage READ failure reads as "nothing stored",
		// exactly like a corrupt file — it must not reject resolve()
		// before the fetch is even tried, or a transient storage
		// fault would mask a perfectly learnable newer version.
		let text: string | undefined
		try {
			// HB-1000 addendum 3: a read that never settles is
			// bounded like a failed one — nothing stored.
			const read = await this.settlePort(this.storage.read())
			if (!read.ok) {
				return undefined
			}

			text = read.value
		} catch {
			return undefined
		}
		if (text === undefined) {
			return undefined
		}

		// HB-982 addendum 31: cap the stored text before the parse
		// — a 5.000.031-char storage value was parsed whole to
		// answer a three-number version. A genuine record is a
		// tiny JSON object.
		if (typeof text !== 'string' || text.length > MAX_STORED_VERSION_TEXT_LENGTH) {
			return undefined
		}

		// HB-1015 addendum 26: a duplicate JSON key resolved
		// last-wins through the plain parse — a file carrying
		// two "version" members read as the second one. This
		// store's writer emits each key once, so a duplicate
		// (escaped spellings included) is a corrupt record,
		// never a stored version: the same duplicate-key
		// scanner the auth-state stores apply.
		if (storedJsonHasDuplicateKeys(text)) {
			return undefined
		}

		let parsed: unknown
		try {
			parsed = JSON.parse(text)
		} catch {
			return undefined
		}

		if (!parsed || typeof parsed !== 'object' || probeIsArray(parsed) !== false) {
			return undefined
		}

		return trySanitizeVersion((parsed as Record<string, unknown>)['version'])
	}

	// HB-1000 addendum 2: the chain an instance resolves on
	// is looked up when the resolve STARTS, not captured at
	// construction. A file entry dropped after an idle
	// instance was constructed left that instance holding
	// the orphaned chain while later instances built a
	// fresh one; looking the chain up per resolve means
	// every instance resolving at the same time joins the
	// one chain the map currently holds. Storage-port
	// chains live in a WeakMap and are never dropped, so
	// the captured chain stays authoritative there.
	private currentShared(): SharedCommitChain {
		if (this.file === undefined) {
			return this.shared
		}

		this.shared = sharedChainForFile(this.file)
		return this.shared
	}

	async resolve(): Promise<number[]> {
		const shared = this.currentShared()
		// HB-795 add. 17/24: single-flight — concurrent
		// resolves sharing one fetch port (this instance, or
		// siblings over one storage) join the in-flight
		// resolve instead of each fetching and persisting.
		// Each caller still receives its own copy of the
		// version array.
		if (this.fetchLatest !== undefined) {
			const key: unknown = this.fetchLatest
			let flight = shared.flights.get(key)
			if (flight === undefined) {
				flight = this.resolveOnce(shared)
				shared.flights.set(key, flight)
				const clearFlight = (): void => {
					if (shared.flights.get(key) === flight) {
						shared.flights.delete(key)
					}
				}

				void flight.then(clearFlight, clearFlight)
			}

			const version = await flight
			return [...version]
		}

		return this.resolveOnce(shared)
	}

	private async resolveOnce(shared: SharedCommitChain): Promise<number[]> {
		// HB-1000 addendum 2: count this execution as
		// in-flight on the chain from the synchronous start
		// (an async body runs to its first await before the
		// caller regains control, so a sibling starting
		// later in the same tick already sees the count).
		// The file map entry is dropped only when the count
		// returns to zero, so no in-flight sibling is ever
		// orphaned onto a chain the map no longer holds.
		shared.inFlight += 1
		try {
			return await this.resolveOnceInner(shared)
		} finally {
			shared.inFlight -= 1
			// Nothing is in flight on this chain, so dropping
			// the path entry cannot split a later commit from a
			// concurrent one — the next resolve builds or joins
			// a chain through currentShared(). The drop keeps
			// the map from growing with every path a host ever
			// named. A pending late-write repair counts as
			// in-flight (HB-1000 addendum 4), so the entry
			// survives until the repair settles.
			releaseFileChain(shared)
		}
	}

	private async resolveOnceInner(shared: SharedCommitChain): Promise<number[]> {
		const stored = await this.remembered()
		if (this.fetchLatest === undefined) {
			if (stored !== undefined) {
				return stored
			}

			return fail('version-unavailable', 'no version is remembered and no fetchLatest port is configured')
		}

		let fetched: number[]
		try {
			// HB-1000 addendum 3: a fetch that never settles is a
			// failed fetch at the bound, judged by the same
			// remembered-floor fallback below.
			const fetchedPort = await this.settlePort(this.fetchLatest())
			if (!fetchedPort.ok) {
				throw new KernelError('runtime/version-fetch-timeout', `the version fetch did not answer within ${this.portTimeoutMs}ms`, { timeoutMs: this.portTimeoutMs })
			}

			fetched = sanitizeVersion(fetchedPort.value, 'fetched version')
		} catch (error) {
			if (isKernelError(error) && error.code === 'runtime/version-invalid') {
				// A malformed port answer is a contract breach, not a
				// fetch failure: surface it instead of masking it with
				// the remembered version.
				throw error
			}

			// A failed fetch never falls back to an older revision:
			// the remembered version is the floor. Re-read it: a
			// concurrent resolve may have remembered a newer one
			// while this fetch was in flight (HB-1000).
			const current = await this.remembered()
			const floor = current !== undefined && (stored === undefined || compareVersions(current, stored) > 0) ? current : stored
			if (floor !== undefined) {
				return floor
			}

			return fail('version-unavailable', 'the version fetch failed and no version is remembered', {
				reason: safeErrorMessage(error)
			})
		}

		// HB-1000: the compare-and-persist commit is serialized and
		// re-reads the remembered version inside the lock. Two
		// concurrent resolves used to compare against their stale
		// pre-fetch snapshot, so the older fetch answer landing last
		// overwrote (and returned) a downgrade of the newer one.
		const commit = shared.chain.then(async (): Promise<number[]> => {
			const current = await this.remembered()
			const floor = current !== undefined && (stored === undefined || compareVersions(current, stored) > 0) ? current : stored
			if (floor === undefined || compareVersions(fetched, floor) > 0) {
				// HB-872: persistence is best-effort — a failed write
				// must not discard the newer version just learned.
				// HB-1000 addendum 3: a write that never settles is
				// a failed write at the bound — the commit link
				// settles, so the next resolve is never parked
				// behind it.
				// HB-1000 addendum 4: the bound limits the WAIT,
				// not the landing. A write abandoned at the bound
				// can still land after a newer commit persisted,
				// overwriting it with the older version. Track
				// the highest durably persisted version, and when
				// an abandoned write finally settles, repair
				// storage back up to it.
				try {
					const pendingWrite = this.storage.write(JSON.stringify({ version: fetched }))
					const settled = await this.settlePort(pendingWrite)
					if (settled.ok) {
						this.noteCommitted(shared, fetched)
						// HB-1000 addendum 6: this write landed
						// the floor version in bound — storage
						// is confirmed at the floor.
						shared.floorPending = false
					} else {
						this.repairAfterLateWrite(shared, pendingWrite, fetched)
					}
				} catch {
					// The fetched version is returned regardless.
				}

				return fetched
			}

			return floor
		})
		const tail = commit.then(
			() => undefined,
			() => undefined
		)
		shared.chain = tail
		// HB-1000 addendum 2: the path entry is no longer
		// dropped here — this tail settling says nothing
		// about a sibling resolve still fetching on the same
		// chain, and dropping then orphaned that sibling.
		// resolveOnce drops the entry when the chain's
		// in-flight count returns to zero.

		return commit
	}

}

/** Create a version memory store (recorded surface, entry J). */
export const createVersionStore = (options: VersionStoreOptions): VersionStore => new VersionStoreImpl(options)
