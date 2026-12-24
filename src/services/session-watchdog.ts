// Session watchdog service.
//
// A session can look alive while being deaf: the transport is still
// connected (and, when the host supplies a health probe, still
// healthy) yet no inbound traffic has arrived for a long time. That
// state is indistinguishable from a genuinely quiet conversation at
// the transport layer, so this service only REPORTS it — it emits a
// 'session.watchdog' event on the service bus and leaves every
// recovery decision (reconnect, resync, nothing) to the host. It
// never reconnects, never sends, and never ends anything itself:
// acting on a false deaf report would tear down a healthy session,
// which is strictly worse than reporting a real one late.
//
// False-deaf avoidance drives the guards below:
//   - a disconnected or unhealthy session is never reported deaf —
//     its silence already has an owner (the reconnect path);
//   - a probe that throws is treated as "not usable", never as
//     evidence either way, so a broken probe cannot manufacture a
//     report;
//   - numeric options are sanitised at the boundary — a NaN quiet
//     threshold must never fire a false report and a NaN interval
//     must never spin a timer;
//   - one episode reports once. The episode re-arms only when real
//     inbound traffic arrives (markInbound), which also closes a
//     fired episode with a single 'recovered' report; a reconnect
//     after an outage closes a fired episode the same way
//     (HB-1004 addendum 328) — the host that acted on the deaf
//     report is told the episode ended.

import type { TypedBus } from '../bus/bus.js'
import { KernelError } from '../kernel/errors.js'
import { sliceWellFormed } from '../kernel/safe-render.js'
import { adoptThenable } from '../kernel/thenable.js'
import type { ServiceEventMap } from './events-config.js'
import type { DomainService } from './host.js'

export interface SessionWatchdogOptions {
	bus: TypedBus<ServiceEventMap>
	/** Silence after which a connected, healthy session is reported deaf. Default: 10 minutes. */
	quietAfterMs?: number
	/** Interval between automatic checks while started. Default: 30 seconds. */
	checkIntervalMs?: number
	/** Host probe: is the transport currently connected? Default: always true. */
	isConnected?: () => boolean
	/** Host probe: is the session currently healthy? Default: always true. */
	isHealthy?: () => boolean
	/** Clock, injectable for tests. Default: Date.now. */
	now?: () => number
}

export interface SessionWatchdogState {
	lastInboundAt: number
	quietForMs: number
	running: boolean
	firedForEpisode: boolean
}

export const DEFAULT_SESSION_WATCHDOG_QUIET_AFTER_MS = 10 * 60 * 1000
export const DEFAULT_SESSION_WATCHDOG_CHECK_INTERVAL_MS = 30 * 1000

/** Node's timer ceiling: a delay above this overflows setInterval to ~1 ms (HB-963). */
const MAX_TIMER_MS = 2_147_483_647

/**
 * HB-974 addendum 35: the epoch-millisecond domain a clock
 * reading must sit in (the PairingMachine boundary of HB-974
 * addendum 21) — year 2100 in epoch ms.
 */
const MAX_EPOCH_MS = 4_102_444_800_000

/**
 * A usable duration is a finite positive number; anything else falls back,
 * per the header. The result is clamped to the timer ceiling: a host
 * interval above it (a 30-day check interval is plausible) would
 * otherwise overflow Node's timer to ~1 ms and hot-spin checkNow().
 */
const sanitisePositiveMs = (value: number | undefined, fallback: number): number =>
	// Floor at 1 ms: a positive fraction below 0.5 handed raw to
	// setInterval spins checkNow() at ~1 ms forever (HB-547 add. 4 /
	// HB-963 add. 2 — checkIntervalMs shares this sanitizer).
	typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(Math.max(1, Math.round(value)), MAX_TIMER_MS) : fallback

// HB-1004 addenda 247-250 (batch 3.0.24): shape and error probes
// must survive a revoked Proxy — `Array.isArray` and `instanceof`
// run the proxy's getPrototypeOf trap, which throws a raw
// TypeError once the proxy is revoked, replacing the structured
// verdict the probe exists to produce. A value that cannot answer
// its own shape is simply not that shape.
const isArrayValue = (value: unknown): value is unknown[] => {
	try {
		return Array.isArray(value)
	} catch {
		return false
	}
}

// fix2104 (HB-676 addendum 245): a result record carrying
// acknowledged:false or a non-empty error field is the same
// definitive refusal in record form — an undelivered
// deaf/recovered emit read as delivered and burned the
// episode's report with no retry. Only those definitive
// fields judge; no per-dialect count is guessed. A throwing
// field getter proves nothing and is guarded.
const isDefinitiveRefusalRecord = (ack: object): boolean => {
	try {
		const record = ack as Record<string, unknown>
		if (record['acknowledged'] === false) {
			return true
		}

		const error = record['error']
		if (error === undefined || error === null || error === false || error === '') {
			return false
		}

		if (typeof error === 'object') {
			return !(Array.isArray(error) && error.length === 0)
		}

		return error !== 0
	} catch {
		return false
	}
}

// A primitive or array ack is the same definitive refusal
// false/null already were; only a void or plain-object ack
// is lawful at the judged sites below.
const isRefusedAck = (ack: unknown): boolean => {
	if (ack === undefined) {
		return false
	}

	if (ack === null || typeof ack !== 'object') {
		return true
	}

	try {
		return Array.isArray(ack) || isDefinitiveRefusalRecord(ack)
	} catch {
		return true
	}
}

// fix2324 (HB-795 addendum 156): the same definitive fields
// riding on otherwise lawful material — the bus object, its
// emit function, the isConnected/isHealthy/now probes —
// state that material failed, so the watchdog must never
// report over it. This is the isDefinitiveRefusalRecord
// field judgement above (acknowledged false, or a non-empty
// error/errors; this file's legacy error: 0 / [] no-data
// reading stays lawful) applied to the bus and callables. A
// throwing field getter proves nothing and is guarded.
const hasDefinitiveFields = (value: unknown): boolean => {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
		return false
	}

	try {
		const record = value as { acknowledged?: unknown; error?: unknown; errors?: unknown }
		if (record.acknowledged === false) {
			return true
		}

		const error = record.error
		if (
			error !== undefined &&
			error !== null &&
			error !== false &&
			error !== '' &&
			error !== 0 &&
			!(isArrayValue(error) && error.length === 0)
		) {
			return true
		}

		const errors = record.errors
		return (
			errors !== undefined &&
			errors !== null &&
			errors !== false &&
			errors !== '' &&
			errors !== 0 &&
			!(isArrayValue(errors) && errors.length === 0)
		)
	} catch {
		return false
	}
}

const isKernelErrorValue = (value: unknown): value is KernelError => {
	try {
		return value instanceof KernelError
	} catch {
		return false
	}
}

const isWeakMapValue = (value: unknown): value is WeakMap<object, SharedWatchdogEpisode> => {
	try {
		return value instanceof WeakMap
	} catch {
		return false
	}
}

// HB-1004 addendum 250: `typeof` alone answers 'function' for a
// revoked callable Proxy, yet every call on it throws — the
// verdict accepted a dead probe/clock/emit as live, so the
// watchdog either never reported or died at its first emit. A
// function that cannot answer its own prototype is not
// callable in any usable sense.
const isLiveFunction = (value: unknown): value is (...args: never[]) => unknown => {
	if (typeof value !== 'function') {
		return false
	}

	try {
		Object.getPrototypeOf(value)
		return true
	} catch {
		return false
	}
}

// HB-795 addendum 101 (fix1477): the probe verdict is
// three-valued. Only the boolean false is evidence of a
// disconnect; a throw (or a non-boolean answer) proves
// nothing either way, per the module header. The old
// two-valued fold recorded a throw exactly like a real
// disconnect, so the next healthy check read it as a
// reconnect — closing a fired deaf episode with a false
// 'recovered' report and re-anchoring the quiet clock
// over a session that had never disconnected.
type ProbeVerdict = 'usable' | 'disconnected' | 'unknown'

const probeVerdictOf = (probe: () => boolean): ProbeVerdict => {
	try {
		// HB-729 addendum 7: only the boolean true proves the
		// session usable — a truthy non-boolean probe result
		// ('false' from an untyped host) read as "connected"
		// and fired the deaf-session report on no evidence.
		// A non-boolean answer is not the boolean false
		// either: it is no evidence, so it takes the
		// unknown verdict beside a throw.
		const answer: unknown = probe()
		return answer === true ? 'usable' : answer === false ? 'disconnected' : 'unknown'
	} catch {
		// A throwing probe proves nothing about the session;
		// treating it as "not usable" suppresses the report
		// instead of firing one on no evidence — and it must
		// not be recorded as a disconnect observation.
		return 'unknown'
	}
}

// HB-795 add. 24: the quiet episode is a property of the
// bus's session, not of one watchdog instance — two
// watchdogs over one bus each reported the same deaf
// episode. Instances over one bus share the episode
// clock and the fired flag; the first report wins and
// one recovered report closes it.
// HB-795 addendum 52: the shared episode lived in a
// per-module-copy WeakMap, so the dual ESM+CJS copies of
// this module each kept their own episode over one bus
// and the same deaf episode reported twice. The episode
// now rides the bus instance itself under a global-
// registry symbol (the creds-store shape), with a
// globalThis fallback map for a bus that refuses the
// property — both copies resolve the one episode.
interface SharedWatchdogEpisode {
	lastInboundAt: number
	firedForEpisode: boolean
	/**
	 * HB-795 addendum 61: a check observed the session
	 * disconnected (or unhealthy) since the stamp last
	 * moved. The quiet clock must not charge offline time
	 * against the session: the first connected check after
	 * the outage re-anchors the stamp to its own now, so a
	 * session that has only just reconnected is given a
	 * full quiet window to receive traffic before any deaf
	 * report can fire.
	 */
	disconnectedObserved: boolean
	/**
	 * HB-795 addendum 55: live watchdogs joined to this
	 * episode. The episode outlived its last owner — a
	 * watchdog created later over the same long-lived bus
	 * inherited the stale clock and reported deaf instantly
	 * for a session it had only just begun watching. The
	 * count rises at construction and falls at dispose;
	 * at zero the episode is retired so the next watchdog
	 * starts a fresh one, while live siblings keep sharing
	 * (addendum 24).
	 */
	owners: number
	/**
	 * HB-1004 addendum 329: the highest clock reading the
	 * episode has ever observed. Stamps never move
	 * backwards: traffic stamped during a wall-clock
	 * rollback used to sit a rollback-delta in the past,
	 * and the clock correcting forward then credited that
	 * whole delta as quiet time — a false deaf report on
	 * a healthy session. While the clock reads below the
	 * high-water mark, the episode clock freezes at the
	 * mark and advances with new-domain elapsed time
	 * (rollbackFloor is the lowest reading of the current
	 * rollback), so a sustained rollback still measures
	 * real quiet time and a correction credits only the
	 * real elapsed span.
	 */
	clockHighWater: number
	rollbackFloor: number | undefined
	/**
	 * HB-1004 addendum 341 (fix1340): the episode clock is
	 * raw + episodeOffsetMs. The offset grows by a
	 * rollback's depth so the episode clock never moves
	 * backwards, and shrinks by the un-credited part of a
	 * forward correction so the correction credits only
	 * real elapsed time (the monotonic companion reading
	 * at the last episode-clock read measures it). The
	 * last raw reading is what a step is measured from.
	 */
	episodeOffsetMs: number
	lastRawReading: number | undefined
	lastMonoReading: number | undefined
}

const SHARED_EPISODE_KEY = Symbol.for('aunucore.watchdog-episode.v1')

const globalEpisodeFallback = (): WeakMap<object, SharedWatchdogEpisode> => {
	const key = Symbol.for('aunucore.watchdog-episode-fallback.v1')
	const holder = globalThis as Record<symbol, unknown>
	const existing = holder[key]
	if (isWeakMapValue(existing)) {
		return existing
	}

	const created = new WeakMap<object, SharedWatchdogEpisode>()
	holder[key] = created
	return created
}

// HB-795 addendum 57: the shared stamp takes the epoch
// domain safeNow() already enforces on its own readings —
// a foreign episode carrying NaN/Infinity (or a stamp past
// the ceiling) used to be adopted as-is, and its quiet
// arithmetic silenced the watchdog permanently.
const isValidEpisodeStamp = (value: unknown): value is number =>
	typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_EPOCH_MS

const sharedEpisodeFor = (bus: object, create: () => SharedWatchdogEpisode): SharedWatchdogEpisode => {
	try {
		const existing: unknown = (bus as Record<symbol, unknown>)[SHARED_EPISODE_KEY]
		if (
			typeof existing === 'object' &&
			existing !== null &&
			isValidEpisodeStamp((existing as SharedWatchdogEpisode).lastInboundAt) &&
			typeof (existing as SharedWatchdogEpisode).firedForEpisode === 'boolean'
		) {
			// HB-795 addendum 55: an episode minted by the
			// other module copy (or an older build) may carry
			// no owner count — normalise it to zero live
			// owners so this construction's increment and the
			// last dispose's retirement stay exact.
			const episode = existing as SharedWatchdogEpisode
			if (typeof episode.owners !== 'number' || !Number.isSafeInteger(episode.owners) || episode.owners < 0) {
				episode.owners = 0
			}

			// HB-795 addendum 61: an episode minted by an
			// older build carries no disconnect observation
			// — normalise it to none observed, like the
			// owner count above.
			if (typeof episode.disconnectedObserved !== 'boolean') {
				episode.disconnectedObserved = false
			}

			// HB-1004 addendum 329: an episode minted by an
			// older build carries no clock high-water mark
			// — normalise it to the stamp itself, the
			// highest reading that episode can prove.
			if (!isValidEpisodeStamp(episode.clockHighWater)) {
				episode.clockHighWater = episode.lastInboundAt
			}

			if (episode.rollbackFloor !== undefined && !isValidEpisodeStamp(episode.rollbackFloor)) {
				episode.rollbackFloor = undefined
			}

			// HB-1004 addendum 341 (fix1340): an episode
			// minted by an older build carries no offset
			// bookkeeping — normalise it to none, and the
			// first episode-clock read re-derives the
			// offset from the high-water/floor pair.
			if (typeof episode.episodeOffsetMs !== 'number' || !Number.isFinite(episode.episodeOffsetMs)) {
				episode.episodeOffsetMs = 0
			}

			if (episode.lastRawReading !== undefined && !isValidEpisodeStamp(episode.lastRawReading)) {
				episode.lastRawReading = undefined
			}

			if (episode.lastMonoReading !== undefined && (typeof episode.lastMonoReading !== 'number' || !Number.isFinite(episode.lastMonoReading))) {
				episode.lastMonoReading = undefined
			}

			return episode
		}

		const episode = create()
		Object.defineProperty(bus, SHARED_EPISODE_KEY, { value: episode, writable: true, configurable: true })
		return episode
	} catch {
		const fallback = globalEpisodeFallback()
		const existing = fallback.get(bus)
		if (existing !== undefined && isValidEpisodeStamp(existing.lastInboundAt)) {
			return existing
		}

		const episode = create()
		fallback.set(bus, episode)
		return episode
	}
}

/**
 * HB-795 addendum 55: retire an episode whose last owner
 * disposed — remove it from the bus (and the fallback map)
 * so the next watchdog over this bus mints a fresh episode
 * whose clock starts at its own construction. Removal is
 * identity-checked: an episode another owner already
 * replaced is never deleted under it.
 */
const retireSharedEpisode = (bus: object, episode: SharedWatchdogEpisode): void => {
	try {
		if ((bus as Record<symbol, unknown>)[SHARED_EPISODE_KEY] === episode) {
			Reflect.deleteProperty(bus, SHARED_EPISODE_KEY)
		}
	} catch {
		// A bus that refuses the delete keeps the episode;
		// the fallback removal below still runs.
	}

	try {
		const fallback = globalEpisodeFallback()
		if (fallback.get(bus) === episode) {
			fallback.delete(bus)
		}
	} catch {
		// The fallback map is best-effort storage; a refusal
		// here must not break dispose.
	}
}

export class SessionWatchdogService implements DomainService {
	readonly name = 'session-watchdog'

	private readonly emit: TypedBus<ServiceEventMap>['emit']
	private readonly quietAfterMs: number
	private readonly checkIntervalMs: number
	private readonly isConnected: () => boolean
	private readonly isHealthy: () => boolean
	private readonly nowFn: () => number
	private readonly shared: SharedWatchdogEpisode
	/** The bus this watchdog's episode rides, kept so the last dispose can retire it (HB-795 addendum 55). */
	private readonly episodeBus: object

	private timer: ReturnType<typeof setInterval> | undefined
	/** HB-676 addendum 140: sequence of recovered reports this instance emitted; an async rejection re-arms only while its own report is still the latest. */
	private recoveredEmitSeq = 0
	// HB-631 addendum 5: dispose() is terminal. Without the
	// latch, markInbound/checkNow after dispose still emitted
	// recovered/deaf reports on a bus whose owner had torn the
	// service down, and start() quietly resurrected it
	// (running=true) — a disposed watchdog reporting deaf
	// sessions nobody owns anymore.
	private disposed = false

	constructor(options: SessionWatchdogOptions) {
		// HB-975 addendum 29: an array is not an options record.
		if (!options || typeof options !== 'object' || isArrayValue(options)) {
			throw new KernelError('service/invalid-request', 'SessionWatchdogService requires an options object with a bus', {})
		}

		// HB-729 addendum 19: an unknown option key is a typo
		// that silently dropped the wiring it named — an
		// `isConncted` probe fell back to the permissive
		// default and the watchdog reported deaf on no
		// evidence. Refuse keys outside the written set.
		// The enumeration itself is guarded: an options
		// object whose keys cannot be read takes the same
		// structured refusal as every other options read.
		let optionKeys: string[]
		try {
			optionKeys = Object.keys(options)
		} catch {
			throw new KernelError('service/invalid-request', 'SessionWatchdogService options could not be read (an accessor threw)', {})
		}

		for (const optionKey of optionKeys) {
			if (
				optionKey !== 'bus' &&
				optionKey !== 'quietAfterMs' &&
				optionKey !== 'checkIntervalMs' &&
				optionKey !== 'isConnected' &&
				optionKey !== 'isHealthy' &&
				optionKey !== 'now'
			) {
				// HB-1018 addendum 122: the 64-unit cap drops a dangling
				// surrogate half instead of manufacturing U+FFFD.
				throw new KernelError('service/invalid-request', `SessionWatchdogService options carry an unknown key "${sliceWellFormed(optionKey, 64)}"`, {
					key: sliceWellFormed(optionKey, 64)
				})
			}
		}

		// HB-1004 addenda 134/141: a throwing bus/emit/option
		// getter takes the same structured refusal as a missing
		// emit function.
		const hostRead = <T>(read: () => T): T => {
			try {
				return read()
			} catch (error) {
				// HB-1004 addendum 249: the classification probe
				// runs guarded — a getter that throws a revoked
				// Proxy made the catch's own `instanceof` throw
				// raw out of the error path, replacing the
				// structured refusal.
				if (isKernelErrorValue(error)) {
					throw error
				}

				throw new KernelError('service/invalid-request', 'SessionWatchdogService options could not be read (an accessor threw)', {})
			}
		}
		const bus = hostRead(() => (options as SessionWatchdogOptions | null | undefined)?.bus)
		// HB-1004 add. 47: snapshot emit once, bound — storing the live
		// bus and re-reading emit at report time let a getter swap in a
		// non-function after validation, so checkNow threw a raw
		// TypeError with the episode already marked fired and the deaf
		// report burned.
		const emit = hostRead(() =>
			typeof bus === 'object' && bus !== null && !isArrayValue(bus) ? (bus as TypedBus<ServiceEventMap>).emit : undefined
		)
		// fix2324: a bus or emit function carrying a definitive
		// failure field is a bus stated failed.
		if (!isLiveFunction(emit) || hasDefinitiveFields(bus) || hasDefinitiveFields(emit)) {
			throw new KernelError('service/invalid-request', 'SessionWatchdogService requires a bus with an emit function', {})
		}

		// HB-1004 addendum 250: binding reads the function's own
		// `bind` member — a hostile shadow on an otherwise live
		// emit threw raw here; the bind takes the same
		// structured refusal as every other options read.
		this.emit = hostRead(() => emit.bind(bus))
		// HB-1004 addendum 59: pin every option exactly once —
		// typeof-checking a probe and then re-reading it for the
		// assignment let a getter answer a function first and a
		// non-function (or a throw) second, so construction
		// passed and the first check died raw.
		const quietAfterMs = hostRead(() => options.quietAfterMs)
		const checkIntervalMs = hostRead(() => options.checkIntervalMs)
		const isConnected = hostRead(() => options.isConnected)
		const isHealthy = hostRead(() => options.isHealthy)
		const now = hostRead(() => options.now)
		this.quietAfterMs = sanitisePositiveMs(quietAfterMs, DEFAULT_SESSION_WATCHDOG_QUIET_AFTER_MS)
		this.checkIntervalMs = sanitisePositiveMs(checkIntervalMs, DEFAULT_SESSION_WATCHDOG_CHECK_INTERVAL_MS)
		// HB-975 addendum 17: a present-but-non-function probe or
		// clock used to be silently replaced by the permissive
		// default — a host that wired isConnected to a config
		// string got deaf reports on no evidence. Only an absent
		// probe defaults.
		if (isConnected !== undefined && (!isLiveFunction(isConnected) || hasDefinitiveFields(isConnected))) {
			throw new KernelError('service/invalid-request', 'SessionWatchdogService isConnected must be a function when supplied', {
				received: typeof isConnected
			})
		}

		if (isHealthy !== undefined && (!isLiveFunction(isHealthy) || hasDefinitiveFields(isHealthy))) {
			throw new KernelError('service/invalid-request', 'SessionWatchdogService isHealthy must be a function when supplied', {
				received: typeof isHealthy
			})
		}

		if (now !== undefined && (!isLiveFunction(now) || hasDefinitiveFields(now))) {
			throw new KernelError('service/invalid-request', 'SessionWatchdogService now must be a function when supplied', {
				received: typeof now
			})
		}

		// fix1813 (HB-775 addendum 13): method probes/clock run with
		// the host options as `this` — unbound, they threw or counted
		// on the watchdog and every check degraded to 'unknown'.
		this.isConnected = isLiveFunction(isConnected) ? () => isConnected.call(options) : () => true
		this.isHealthy = isLiveFunction(isHealthy) ? () => isHealthy.call(options) : () => true
		this.nowFn = isLiveFunction(now) ? () => now.call(options) : Date.now
		// The episode clock starts at construction: a session that has
		// never carried traffic is quiet from the moment the watchdog
		// begins watching it, not from some earlier epoch. A
		// sibling watchdog over the same bus joins the
		// episode already running (HB-795 add. 24).
		this.episodeBus = bus as object
		this.shared = sharedEpisodeFor(bus as object, () => {
			const stamp = this.safeNow()
			return { lastInboundAt: stamp, firedForEpisode: false, disconnectedObserved: false, owners: 0, clockHighWater: stamp, rollbackFloor: undefined, episodeOffsetMs: 0, lastRawReading: undefined, lastMonoReading: undefined }
		})
		// HB-795 addendum 55: join the episode as a counted
		// owner (see SharedWatchdogEpisode.owners).
		this.shared.owners += 1
	}

	start(): void {
		if (this.disposed || this.timer !== undefined) {
			return
		}

		this.timer = setInterval(() => {
			// HB-676 add. 30: nothing may escape the interval — a
			// throwing host bus.emit used to surface as an uncaught
			// exception from the timer callback.
			try {
				this.checkNow()
			} catch {
				// The next interval retries the check.
			}
		}, this.checkIntervalMs)
		// The watchdog must never keep a host process alive by itself.
		const timer = this.timer as { unref?: unknown }
		if (typeof timer.unref === 'function') {
			;(timer.unref as () => void).call(this.timer)
		}
	}

	dispose(): void {
		// HB-795 addendum 55: the owner count falls exactly
		// once — a repeated dispose must not retire an
		// episode a live sibling still owns.
		if (this.disposed) {
			return
		}

		this.disposed = true
		if (this.timer !== undefined) {
			clearInterval(this.timer)
			this.timer = undefined
		}

		this.shared.owners -= 1
		if (this.shared.owners <= 0) {
			retireSharedEpisode(this.episodeBus, this.shared)
		}
	}

	/** Record inbound activity: re-arms the episode and closes a fired one with one 'recovered' report. */
	markInbound(): void {
		if (this.disposed) {
			return
		}

		this.shared.lastInboundAt = this.effectiveNow()
		// HB-795 addendum 61: inbound traffic is itself proof
		// of connection — any disconnect observation is spent.
		this.shared.disconnectedObserved = false
		if (this.shared.firedForEpisode) {
			// HB-698 addendum 29: close the episode BEFORE the
			// emit — a handler calling markInbound (or
			// checkNow) from inside the recovered report used
			// to re-enter with the episode still fired and
			// emit a second report for the same episode. A
			// throwing emit re-arms the episode so the next
			// markInbound retries the report (HB-676 add. 30).
			this.shared.firedForEpisode = false
			this.emitRecovered()
		}
	}

	/**
	 * Publish the 'recovered' report closing a fired
	 * episode. The caller clears firedForEpisode first
	 * (HB-698 addendum 29); a failed emit re-arms it so
	 * the report is retried, never burned.
	 */
	private emitRecovered(): void {
		// HB-676 addendum 140: the emit sequence stamps
		// this report — an async rejection arriving after
		// a newer episode already fired (or a newer
		// recovered report already left) must not re-arm
		// over that newer state.
		this.recoveredEmitSeq += 1
		const emitSeq = this.recoveredEmitSeq
		try {
			// HB-676 addendum 79: settle the emit result —
			// a host bus whose emit is async (assignable
			// to void) and rejects orphaned that
			// rejection with no owner. A synchronous
			// throw still lands in the catch below.
			// HB-676 addendum 140: adoption also gives the
			// rejection a handler — settling alone left
			// the episode closed over a report that never
			// arrived, so it was never retried. A rejected
			// emit re-arms the episode exactly like the
			// synchronous throw, while this report is
			// still the latest word on the episode.
			void adoptThenable(this.emit('session.watchdog', { state: 'recovered' })).then(
				(ack: unknown) => {
					// HB-676 addendum 182 (fix1891): a false/null
					// ack is the bus's definitive "not delivered"
					// verdict — the recovered report used to burn
					// permanently. It re-arms exactly like a
					// rejection; a void ack stays delivered.
					// fix2012 (HB-676 addendum 220): primitive/array acks re-arm like false/null.
					if (isRefusedAck(ack) && this.recoveredEmitSeq === emitSeq && !this.shared.firedForEpisode) {
						this.shared.firedForEpisode = true
					}
				},
				() => {
					if (this.recoveredEmitSeq === emitSeq && !this.shared.firedForEpisode) {
						this.shared.firedForEpisode = true
					}
				}
			)
		} catch {
			this.shared.firedForEpisode = true
		}
	}

	/** One synchronous check; returns true exactly when it emitted a deaf report. */
	checkNow(): boolean {
		if (this.disposed) {
			return false
		}

		const connectedVerdict = probeVerdictOf(this.isConnected)
		const healthyVerdict = probeVerdictOf(this.isHealthy)
		if (connectedVerdict === 'disconnected' || healthyVerdict === 'disconnected') {
			// HB-795 addendum 61: record the outage instead
			// of merely returning — the stamp keeps ageing
			// while offline, and without this observation
			// the first check after reconnect charged the
			// whole outage as quiet time and reported a
			// just-reconnected healthy session deaf.
			this.shared.disconnectedObserved = true
			return false
		}

		if (connectedVerdict === 'unknown' || healthyVerdict === 'unknown') {
			// HB-795 addendum 101 (fix1477): an unusable
			// probe suppresses this check without recording
			// a disconnect — the episode state (the quiet
			// stamp, the fired flag, any standing disconnect
			// observation) is left exactly as it was, so
			// the next usable check judges the session on
			// evidence, not on a manufactured reconnect.
			return false
		}

		// HB-795 addendum 61: the disconnected→connected
		// transition re-anchors the episode at this check's
		// now. The session gets a full quiet window from the
		// reconnect; a deaf report can only fire for quiet
		// time actually spent connected. The fired flag
		// clears with the anchor — the reconnect opens a new
		// episode, exactly as the invalid-stamp restart
		// below does.
		if (this.shared.disconnectedObserved) {
			this.shared.disconnectedObserved = false
			this.shared.lastInboundAt = this.effectiveNow()
			// HB-1004 addendum 328: clearing the fired flag
			// silently swallowed the episode's end — a deaf
			// episode closed by a reconnect never published
			// 'recovered', so the host that acted on the
			// deaf report was never told it ended (the
			// no-outage control published it from
			// markInbound). The reconnect closes a fired
			// episode with the same recovered report; a
			// failed emit re-arms the flag and the next
			// markInbound retries it.
			const wasFired = this.shared.firedForEpisode
			this.shared.firedForEpisode = false
			if (wasFired) {
				this.emitRecovered()
			}
		}

		// HB-795 addendum 57: a stamp a sibling wrote from a
		// different injected clock can sit years in this
		// reader's future (an epoch-ceiling clock is in-domain
		// for its own safeNow), and the raw subtraction then
		// kept quietForMs negative for years — deaf never
		// reported. A stamp outside the domain, or further
		// ahead of this reader's clock than one check cadence
		// of skew, is not this session's episode: restart the
		// episode at this reader's now. The comparison runs
		// on the monotonicized episode clock (HB-1004
		// addendum 329): a stamp at the high-water mark is
		// this episode's own, however far the wall clock
		// rolled back underneath it.
		const now = this.effectiveNow()
		if (!isValidEpisodeStamp(this.shared.lastInboundAt) || this.shared.lastInboundAt > now + this.checkIntervalMs) {
			this.shared.lastInboundAt = now
			// HB-795 addendum 115: the restart cleared the
			// fired flag silently — a deaf episode this
			// restart replaces never published 'recovered',
			// so the host that acted on the deaf report was
			// never told it ended (the reconnect branch
			// above already closes its episode with the
			// report, HB-1004 addendum 328). The restarted
			// episode closes a fired predecessor the same
			// way; a failed emit re-arms the flag and the
			// next markInbound retries it.
			const wasFired = this.shared.firedForEpisode
			this.shared.firedForEpisode = false
			this.shared.clockHighWater = now
			this.shared.rollbackFloor = undefined
			// fix1340: the restarted episode re-derives
			// its offset from the reset pair above.
			this.shared.episodeOffsetMs = 0
			this.shared.lastRawReading = undefined
			this.shared.lastMonoReading = undefined
			if (wasFired) {
				this.emitRecovered()
			}
		}

		const quietForMs = now - this.shared.lastInboundAt
		if (!Number.isFinite(quietForMs) || quietForMs < this.quietAfterMs || this.shared.firedForEpisode) {
			return false
		}

		// HB-698 addendum 29: mark the episode fired BEFORE
		// the emit — a handler calling checkNow from inside
		// the deaf report used to emit a second deaf report
		// for the same episode, and a handler calling
		// markInbound left the episode fired over fresh
		// traffic, arming a phantom recovered. A throwing
		// emit un-marks the episode (HB-676 add. 30: the
		// report is retried, never burned) unless inbound
		// traffic already closed it during the emit.
		const episodeStamp = this.shared.lastInboundAt
		this.shared.firedForEpisode = true
		try {
			// HB-676 addendum 79: settle the emit result (see
			// markInbound) — the episode stays marked fired
			// before the emit, and only a synchronous throw
			// un-marks it below.
			// HB-676 addendum 140: an async rejection un-marks
			// it too, under the same stamp guard as the
			// synchronous catch — settling alone burned the
			// episode: the deaf report never arrived and was
			// never retried. Inbound traffic landing in the
			// meantime moved the stamp and closed the episode
			// with its own recovered report, so the stale
			// rejection changes nothing then.
			void adoptThenable(this.emit('session.watchdog', { state: 'deaf', detail: `no inbound traffic for ${quietForMs}ms` })).then(
				(ack: unknown) => {
					// HB-676 addendum 182 (fix1891): a false/null
					// ack is the bus's definitive "not delivered"
					// verdict — the deaf episode used to burn with
					// no report reaching the host. It un-marks
					// exactly like a rejection, under the same
					// stamp guard; a void ack stays delivered.
					// fix2012 (HB-676 addendum 220): primitive/array acks un-mark like false/null.
					if (isRefusedAck(ack) && this.shared.lastInboundAt === episodeStamp) {
						this.shared.firedForEpisode = false
					}
				},
				() => {
					if (this.shared.lastInboundAt === episodeStamp) {
						this.shared.firedForEpisode = false
					}
				}
			)
		} catch {
			if (this.shared.lastInboundAt === episodeStamp) {
				this.shared.firedForEpisode = false
			}
			return false
		}

		return true
	}

	getState(): SessionWatchdogState {
		// HB-795 addendum 57: report the same validated stamp
		// checkNow judges — a raw future/NaN stamp reported a
		// negative or NaN quiet span to the host.
		const now = this.effectiveNow()
		const stamp = this.shared.lastInboundAt
		const usable = isValidEpisodeStamp(stamp) && stamp <= now + this.checkIntervalMs
		return {
			lastInboundAt: usable ? stamp : now,
			quietForMs: usable ? Math.max(0, now - stamp) : 0,
			running: this.timer !== undefined,
			firedForEpisode: this.shared.firedForEpisode
		}
	}

	/**
	 * The episode clock (HB-1004 addendum 329): safeNow()
	 * monotonicized against the episode's high-water
	 * mark. A reading at or past the mark advances it and
	 * ends any rollback; a reading below it is a rollback
	 * — the clock freezes at the mark and advances with
	 * the new domain's elapsed time (from the rollback's
	 * lowest reading), so stamps never move backwards, a
	 * forward correction credits only real elapsed time,
	 * and a sustained rollback still measures real quiet
	 * time instead of silencing the watchdog.
	 */
	private effectiveNow(): number {
		const raw = this.safeNow()
		const mono = performance.now()
		const shared = this.shared
		if (shared.lastRawReading === undefined || shared.lastMonoReading === undefined) {
			// First read of this bookkeeping (construction,
			// an older build's episode, an episode restart):
			// derive the offset from the addendum-329 pair.
			const derived =
				raw >= shared.clockHighWater ? raw : shared.clockHighWater + (raw - (shared.rollbackFloor ?? raw))
			shared.episodeOffsetMs = derived - raw
			shared.lastRawReading = raw
			shared.lastMonoReading = mono
			if (raw >= shared.clockHighWater) {
				shared.clockHighWater = raw
				shared.rollbackFloor = undefined
			} else if (shared.rollbackFloor === undefined || raw < shared.rollbackFloor) {
				shared.rollbackFloor = raw
			}

			return derived
		}

		const rawDelta = raw - shared.lastRawReading
		const monoDelta = Math.max(0, mono - shared.lastMonoReading)
		const episodeBefore = shared.lastRawReading + shared.episodeOffsetMs
		if (rawDelta < 0) {
			// A rollback (or a deeper one): the episode
			// clock stands still across the drop — the
			// offset absorbs the whole depth.
			shared.episodeOffsetMs = episodeBefore - raw
			if (shared.rollbackFloor === undefined || raw < shared.rollbackFloor) {
				shared.rollbackFloor = raw
			}
		} else {
			// fix1340 (HB-1004 addendum 341): a forward
			// correction landing below the high-water
			// mark was read as the rollback's whole
			// elapsed span — raw 99.999 against a mark
			// of 100.000 returned an episode time of
			// 159.999 and reported a healthy session
			// deaf. Elapsed time accrues through the
			// check cadence; a single step that restores
			// most of the remaining rollback gap while
			// real (monotonic) time barely moved is a
			// domain restoration, not accrual — it
			// credits only the monotonic span, the
			// addendum-329 promise kept at the landing
			// below the mark too. A step restoring only
			// part of the gap keeps its full credit:
			// sustained rollback time still measures.
			const remainingGap = shared.clockHighWater - shared.lastRawReading
			const isCorrection =
				shared.episodeOffsetMs > 0 &&
				remainingGap > this.checkIntervalMs &&
				rawDelta > monoDelta + this.checkIntervalMs &&
				rawDelta * 2 >= remainingGap
			const credit = isCorrection ? Math.min(rawDelta, monoDelta) : rawDelta
			shared.episodeOffsetMs = episodeBefore + credit - raw
			if (raw >= shared.clockHighWater) {
				shared.clockHighWater = raw
				if (shared.episodeOffsetMs <= 0) {
					shared.rollbackFloor = undefined
				}
			}
		}

		shared.lastRawReading = raw
		shared.lastMonoReading = mono
		return raw + shared.episodeOffsetMs
	}

	private safeNow(): number {
		let value: number
		try {
			value = this.nowFn()
		} catch {
			return Date.now()
		}

		// HB-974 addendum 35: a finite reading outside the
		// epoch domain is not a usable clock — a far-past
		// construction stamp made the first check report a
		// deaf session that was never quiet, and a far-future
		// stamp kept quietForMs negative forever, silencing
		// the watchdog. Out-of-domain readings degrade to the
		// wall clock, like a throwing clock. A fractional
		// in-domain reading is a usable clock (HB-963
		// addendum 2 drives the watchdog on fractional test
		// time): it floors to whole milliseconds.
		return Number.isFinite(value) && value >= 0 && value <= MAX_EPOCH_MS ? Math.floor(value) : Date.now()
	}
}
